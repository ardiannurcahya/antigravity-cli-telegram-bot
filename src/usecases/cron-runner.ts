import type { AppContext } from "../context.js";
import { controllerKey } from "../context.js";
import { runAgy } from "../agy-runner.js";
import { isUuid } from "../db.js";
import {
  CRON_SILENT_TOKEN,
  DEFAULT_JOB_TIMEOUT_MS,
  isSilentCronOutput,
  type CronExecutionMode,
  type CronJob,
  type CronTriggerResult,
} from "../cron/index.js";
import { settingsFor } from "../domain/settings.js";
import { resolveWorkspacePath } from "../domain/workspace.js";
import { createMainKeyboard } from "../keyboards.js";
import { sanitizeSecrets } from "./mcp-command.js";
import { button } from "../ui/inline-keyboards.js";
import { reply, replyWithFormattedResponse } from "../ui/reply.js";
import type { ChatId } from "../types.js";

export function extractParentChatTarget(chatId: ChatId): { parentChatId: string; isTopic: boolean } {
  const raw = String(chatId);
  const sepIndex = raw.indexOf(":");
  if (sepIndex === -1) {
    return { parentChatId: raw, isTopic: false };
  }
  return {
    parentChatId: raw.slice(0, sepIndex),
    isTopic: true,
  };
}

/**
 * Re-validates all authorization and workspace boundaries at trigger time
 * so configuration changes (removed users, changed privateOnly/allowlist,
 * or moved directories) take effect immediately on existing jobs.
 */
export function validateCronTriggerAccess(
  context: AppContext,
  job: CronJob
): { allowed: true; workspace: string } | { allowed: false; reason: string } {
  if (!context.config.cron?.enabled) {
    return { allowed: false, reason: "Cron scheduler is disabled (ALLOW_CRON=0)." };
  }

  if (!context.config.telegram.allowedUserIds.includes(String(job.userId))) {
    return { allowed: false, reason: `User ${job.userId} is no longer in TELEGRAM_ALLOWED_USER_IDS.` };
  }

  const { parentChatId, isTopic } = extractParentChatTarget(job.chatId);
  if (context.config.telegram.privateOnly && (isTopic || !/^\d+$/.test(parentChatId) || Number(parentChatId) <= 0)) {
    return { allowed: false, reason: `Chat ${job.chatId} is not allowed under TELEGRAM_PRIVATE_ONLY=1.` };
  }

  const allowedChats = context.config.telegram.allowedChatIds;
  if (allowedChats.length > 0 && !allowedChats.includes(parentChatId)) {
    return { allowed: false, reason: `Chat ${parentChatId} is not in TELEGRAM_ALLOWED_CHAT_IDS.` };
  }

  const targetWorkspace = job.workspace || context.config.agy.workspace;
  const resolved = resolveWorkspacePath(
    targetWorkspace,
    context.config.agy.projectsRoot,
    context.config.agy.workspace
  );
  if (!resolved.valid || !resolved.resolvedPath) {
    return { allowed: false, reason: resolved.error || "Invalid workspace path." };
  }

  return { allowed: true, workspace: resolved.resolvedPath };
}

export interface TriggerCronOptions {
  runAgyFn?: typeof runAgy;
}

export async function triggerCronJob(
  context: AppContext,
  job: CronJob,
  options: TriggerCronOptions = {}
): Promise<CronTriggerResult> {
  const access = validateCronTriggerAccess(context, job);
  if (!access.allowed) {
    console.warn(`[cron] Skipping unauthorized job ${job.id}: ${access.reason}`);
    return { outcome: "skipped_unauthorized", error: access.reason };
  }

  let settled = false;
  let resolvePromise!: (result: CronTriggerResult) => void;
  const promise = new Promise<CronTriggerResult>((resolve) => {
    resolvePromise = resolve;
  });
  const resolveOnce = (result: CronTriggerResult): void => {
    if (settled) return;
    settled = true;
    resolvePromise(result);
  };

  const enqueued = context.queue.enqueue({
    chatId: job.chatId,
    kind: "cron",
    priority: "low",
    queueKey: `cron:${job.id}`,
    cronJobId: job.id,
    onDrop: () => resolveOnce({ outcome: "skipped_busy" }),
    cronExecute: async (isCancelled) => {
      const result = await executeCronRun(
        context,
        job,
        access.workspace,
        isCancelled,
        options.runAgyFn
      );
      resolveOnce(result);
    },
  });

  if (!enqueued.accepted) {
    return { outcome: "skipped_busy" };
  }

  return promise;
}

/** Builds a compact, readable conversation title from the scheduled job prompt. */
export function buildCronConversationTitle(prompt: string, maxLength = 80): string {
  const compact = prompt.replace(/\s+/g, " ").trim();
  const prefixed = compact ? `⏰ ${compact}` : "⏰ Scheduled task";
  if (prefixed.length <= maxLength) return prefixed;
  return `${prefixed.slice(0, maxLength - 1).trimEnd()}…`;
}

export interface BuildCronPromptOptions {
  mode?: CronExecutionMode;
  timezone?: string;
  now?: Date;
}

function formatPromptTimestamp(now: Date, timezone?: string): string {
  const tz = timezone?.trim() || "UTC";
  try {
    const formatted = new Intl.DateTimeFormat("en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: tz,
    }).format(now);
    return `${formatted} (${tz})`;
  } catch {
    return `${now.toISOString()} (UTC)`;
  }
}

/**
 * Wraps a scheduled job prompt with non-interactive autonomous execution context,
 * current local timestamp, and headless permission guidance so `--mode plan` runs
 * return their answer directly instead of creating a plan or invoking denied commands.
 */
export function buildCronExecutionPrompt(prompt: string, options: BuildCronPromptOptions = {}): string {
  const now = options.now ?? new Date();
  const mode = options.mode ?? "plan";
  const modeGuidance =
    mode === "plan"
      ? "This run is read-only and headless (no interactive permission prompts): do not run shell commands or modify files; answer directly from the provided context or read-only file inspection."
      : "This run is headless (no interactive permission prompts): execute allowed edits directly without waiting for interactive confirmation.";

  return [
    "[Scheduled autonomous task — non-interactive single-turn run]",
    `Current time: ${formatPromptTimestamp(now, options.timezone)}`,
    "Answer or fulfill this scheduled request directly in your final response.",
    "No user is present to reply: do not ask for confirmation, do not wait for approval, and do not create an implementation_plan.md.",
    modeGuidance,
    `If the task instructs you to remain silent when there is nothing to report, reply with exactly ${CRON_SILENT_TOKEN} and nothing else.`,
    "",
    prompt.trim(),
  ].join("\n");
}

async function executeCronRun(
  context: AppContext,
  job: CronJob,
  workspace: string,
  isCancelled: () => boolean,
  runAgyFn: typeof runAgy = runAgy
): Promise<CronTriggerResult> {
  if (isCancelled()) {
    return { outcome: "error", error: "Cancelled" };
  }

  const controller = new AbortController();
  const ctrlKey = controllerKey("cron", job.id);
  context.controllers.set(ctrlKey, controller);

  const jobTimeoutMs = context.config.cron?.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  let timedOut = false;
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, jobTimeoutMs);

  const settings = settingsFor(context, job.chatId);
  const effectiveAgyConfig = {
    ...context.config.agy,
    workspace,
    timeoutMs: jobTimeoutMs,
  };

  try {
    // Ephemeral session (Option A): always start fresh without mutating context.state.session(chatId).
    const prompt = buildCronExecutionPrompt(job.prompt, {
      mode: job.mode,
      timezone: context.config.cron?.timezone,
    });
    const cronModel = context.config.cron?.model;
    const result = await runAgyFn(effectiveAgyConfig, prompt, null, {
      ...settings,
      model: cronModel || settings.model,
      mode: job.mode,
      sandbox: settings.sandbox || (context.config.agy.sandbox && !context.config.agy.allowSandboxDisable),
      continueSession: false,
      dangerouslySkipPermissions: false,
      signal: controller.signal,
    });

    if (timedOut) {
      const errorMsg = `Timed out after ${Math.round(jobTimeoutMs / 1000)}s`;
      await reply(
        context,
        job.chatId,
        `⏰ Scheduled task ${job.id} timed out after ${Math.round(jobTimeoutMs / 1000)}s.`,
        createMainKeyboard(settings)
      );
      return { outcome: "timeout", error: errorMsg };
    }

    if (isCancelled() || controller.signal.aborted) {
      return { outcome: "error", error: "Cancelled" };
    }

    if (isSilentCronOutput(result.text)) {
      const activeConvId = context.state.session(job.chatId)?.conversationId;
      if (result.conversationId && result.conversationId !== activeConvId) {
        context.convDb.deleteConversation(result.conversationId);
      }
      return { outcome: "silent" };
    }

    const hasValidConvId = Boolean(result.conversationId && isUuid(result.conversationId));
    if (hasValidConvId && result.conversationId) {
      context.convDb.updateConversationTitle(result.conversationId, buildCronConversationTitle(job.prompt));
    }

    const body = (result.text || "").trim() || "(No output returned)";
    const formatted = `⏰ **Scheduled task** (\`${job.id}\` · \`${job.schedule.raw}\`)\n\n${body}`;
    const replyMarkup =
      hasValidConvId && result.conversationId
        ? { inline_keyboard: [[button("💬 Continue this session", `resume:keep:${result.conversationId}`)]] }
        : createMainKeyboard(settings);

    await replyWithFormattedResponse(context, job.chatId, formatted, replyMarkup);
    return { outcome: "success" };
  } catch (error) {
    if (timedOut) {
      const errorMsg = `Timed out after ${Math.round(jobTimeoutMs / 1000)}s`;
      await reply(
        context,
        job.chatId,
        `⏰ Scheduled task ${job.id} timed out after ${Math.round(jobTimeoutMs / 1000)}s.`,
        createMainKeyboard(settings)
      );
      return { outcome: "timeout", error: errorMsg };
    }

    if (isCancelled() || controller.signal.aborted) {
      return { outcome: "error", error: "Cancelled" };
    }

    const rawMsg = error instanceof Error ? error.message : String(error);
    const maskedToken = context.config.telegram.token
      ? rawMsg.split(context.config.telegram.token).join("[REDACTED_TELEGRAM_TOKEN]")
      : rawMsg;
    const safeMsg = sanitizeSecrets(maskedToken);
    await reply(
      context,
      job.chatId,
      `⏰ Scheduled task ${job.id} failed: ${safeMsg}`,
      createMainKeyboard(settings)
    );
    return { outcome: "error", error: safeMsg };
  } finally {
    clearTimeout(timeoutTimer);
    if (context.controllers.get(ctrlKey) === controller) {
      context.controllers.delete(ctrlKey);
    }
  }
}
