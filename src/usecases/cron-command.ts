import type { AppContext } from "../context.js";
import { controllerKey } from "../context.js";
import { parseSchedule, type CronExecutionMode } from "../cron/index.js";
import { settingsFor } from "../domain/settings.js";
import { resolveWorkspacePath } from "../domain/workspace.js";
import { createMainKeyboard } from "../keyboards.js";
import { escapeHtml } from "../telegram.js";
import { cronListKeyboard, formatCronTime, renderCronListHtml } from "../ui/cron-ui.js";
import { reply, replyWithHtml } from "../ui/reply.js";
import type { ChatId, TelegramMessage } from "../types.js";

const PENDING_CRON_CONFIRMATION_TTL_MS = 5 * 60_000;

const CRON_USAGE_HTML = [
  "⏰ <b>Cron usage</b>",
  "",
  "• <code>/cron</code> — List tasks for this chat/topic",
  "• <code>/cron all</code> — List all tasks across chats",
  "• <code>/cron add &lt;schedule&gt; | &lt;prompt&gt;</code> — Schedule a task",
  "• <code>/cron run &lt;id&gt;</code> — Trigger a task immediately",
  "• <code>/cron pause &lt;id&gt;</code> / <code>resume &lt;id&gt;</code>",
  "• <code>/cron delete &lt;id&gt;</code> — Remove a task",
  "",
  "<b>Schedules:</b> <code>in 45m</code>, <code>every 6h</code>, <code>daily 08:30</code>, <code>weekdays 09:00</code>",
  "<b>Options:</b> Add <code>--accept-edits</code> to allow edits (requires <code>/agy-confirm</code>).",
  "<b>Silent mode:</b> Instruct the prompt to reply with exact <code>[CRON_SILENT]</code> when there is nothing to report.",
  "<b>Security note:</b> Even in <code>plan</code> mode, unattended jobs reading external input (emails, PRs, web) still carry prompt-injection and MCP tool side-effect risks.",
].join("\n");

export function parseCronAddInput(
  rawAfterAdd: string
): { scheduleRaw: string; prompt: string; mode: CronExecutionMode } | { error: string } {
  let remaining = rawAfterAdd.trim();
  if (!remaining) {
    return { error: "Missing schedule and prompt." };
  }

  let mode: CronExecutionMode = "plan";
  const stripModeFlag = (text: string): string => {
    let out = text;
    if (/(?:^|\s)--mode(?:=|\s+)accept-edits(?=\s|$|\|)/i.test(out)) {
      mode = "accept-edits";
      out = out.replace(/(?:^|\s)--mode(?:=|\s+)accept-edits(?=\s|$|\|)/gi, " ");
    }
    if (/(?:^|\s)--accept-edits(?=\s|$|\|)/i.test(out)) {
      mode = "accept-edits";
      out = out.replace(/(?:^|\s)--accept-edits(?=\s|$|\|)/gi, " ");
    }
    return out.trim();
  };

  const pipeIdx = remaining.indexOf("|");
  if (pipeIdx !== -1) {
    const left = stripModeFlag(remaining.slice(0, pipeIdx));
    const right = remaining.slice(pipeIdx + 1).trim();
    const cleanedLeft = left.replace(/\s+/g, " ").trim();
    const cleanedRight = right;
    if (!cleanedLeft) return { error: "Missing schedule before '|'." };
    if (!cleanedRight) return { error: "Prompt cannot be empty." };
    return { scheduleRaw: cleanedLeft, prompt: cleanedRight, mode };
  }

  remaining = stripModeFlag(remaining);
  const shorthandMatch = /^((?:in|every|daily|weekdays)\s+\S+)\s+([\s\S]+)$/i.exec(remaining);
  if (!shorthandMatch) {
    return {
      error: "Expected '<schedule> | <prompt>' or '<in|every|daily|weekdays> <arg> <prompt>'.",
    };
  }

  const scheduleRaw = shorthandMatch[1].replace(/\s+/g, " ").trim();
  const prompt = shorthandMatch[2].trim();
  if (!prompt) {
    return { error: "Prompt cannot be empty." };
  }

  return { scheduleRaw, prompt, mode };
}

function extractRawAfterSubcommand(message: TelegramMessage | undefined, subcommand: string, fallbackArgs: string[]): string {
  const rawText = (message?.text || message?.caption || "").trim();
  const match = new RegExp(`^\\S+\\s+${subcommand}\\b([\\s\\S]*)$`, "i").exec(rawText);
  if (match) return match[1].trim();
  return fallbackArgs.join(" ").trim();
}

export async function handleCronCommand(
  context: AppContext,
  message: TelegramMessage | undefined,
  chatId: ChatId,
  args: string[]
): Promise<void> {
  const settings = settingsFor(context, chatId);
  if (!context.config.cron?.enabled || !context.cron) {
    await replyWithHtml(
      context,
      chatId,
      "⏰ <b>Scheduled tasks (/cron) are disabled.</b>\n\nSet <code>ALLOW_CRON=1</code> in your environment configuration and restart the bot to enable them.",
      createMainKeyboard(settings)
    );
    return;
  }

  const sub = (args[0] || "list").toLowerCase().trim();
  const timezone = context.config.cron.timezone;

  if (sub === "help") {
    await replyWithHtml(context, chatId, CRON_USAGE_HTML, createMainKeyboard(settings));
    return;
  }

  if (sub === "list" || sub === "all") {
    const scope: "chat" | "all" = sub === "all" ? "all" : "chat";
    const jobs = scope === "all" ? context.cron.listJobs() : context.cron.listJobs(chatId);
    await replyWithHtml(
      context,
      chatId,
      renderCronListHtml(jobs, scope, timezone),
      cronListKeyboard(jobs, scope)
    );
    return;
  }

  if (sub === "add") {
    const rawAfterAdd = extractRawAfterSubcommand(message, "add", args.slice(1));
    const parsed = parseCronAddInput(rawAfterAdd);
    if ("error" in parsed) {
      await replyWithHtml(
        context,
        chatId,
        `⚠️ ${escapeHtml(parsed.error)}\n\n${CRON_USAGE_HTML}`,
        createMainKeyboard(settings)
      );
      return;
    }

    try {
      parseSchedule(parsed.scheduleRaw, {
        timezone,
        minIntervalMs: context.config.cron.minIntervalMs,
      });
    } catch (error) {
      await reply(
        context,
        chatId,
        `⚠️ Invalid schedule: ${(error as Error).message}`,
        createMainKeyboard(settings)
      );
      return;
    }

    const targetWorkspace = settings.workspace || context.config.agy.workspace;
    const resolvedWs = resolveWorkspacePath(
      targetWorkspace,
      context.config.agy.projectsRoot,
      context.config.agy.workspace
    );
    if (!resolvedWs.valid || !resolvedWs.resolvedPath) {
      await replyWithHtml(
        context,
        chatId,
        `⚠️ Cannot schedule task: ${escapeHtml(resolvedWs.error || "invalid workspace")}`,
        createMainKeyboard(settings)
      );
      return;
    }

    const userId = message?.from?.id ?? Number(context.config.telegram.allowedUserIds[0]);

    if (parsed.mode === "accept-edits") {
      context.pendingCronConfirmations?.set(String(chatId), {
        chatId,
        userId,
        scheduleRaw: parsed.scheduleRaw,
        prompt: parsed.prompt,
        mode: "accept-edits",
        workspace: settings.workspace ?? null,
        createdAt: Date.now(),
      });
      await replyWithHtml(
        context,
        chatId,
        [
          "⚠️ <b>Confirm unattended edit permissions</b>",
          "",
          `• <b>Schedule:</b> <code>${escapeHtml(parsed.scheduleRaw)}</code>`,
          `• <b>Mode:</b> <code>accept-edits</code>`,
          `• <b>Workspace:</b> <code>${escapeHtml(resolvedWs.resolvedPath)}</code>`,
          `• <b>Prompt:</b> ${escapeHtml(parsed.prompt.slice(0, 200))}`,
          "",
          "Send <code>/agy-confirm</code> within 5 minutes to create this scheduled task (cleared on bot restart), or <code>/cancel</code> to discard it.",
        ].join("\n"),
        createMainKeyboard(settings)
      );
      return;
    }

    try {
      const created = await context.cron.addJob({
        chatId,
        userId,
        prompt: parsed.prompt,
        schedule: parsed.scheduleRaw,
        mode: "plan",
        workspace: settings.workspace ?? null,
        timezone,
      });
      await replyWithHtml(
        context,
        chatId,
        [
          "✅ <b>Scheduled task created</b>",
          "",
          `• <b>ID:</b> <code>${escapeHtml(created.id)}</code>`,
          `• <b>Schedule:</b> <code>${escapeHtml(created.schedule.raw)}</code>`,
          `• <b>Mode:</b> <code>${escapeHtml(created.mode)}</code>`,
          `• <b>Next run:</b> <code>${escapeHtml(formatCronTime(created.nextRunAt, timezone))}</code>`,
          `• <b>Workspace:</b> <code>${escapeHtml(resolvedWs.resolvedPath)}</code>`,
        ].join("\n"),
        createMainKeyboard(settings)
      );
    } catch (error) {
      await reply(
        context,
        chatId,
        `⚠️ Could not create scheduled task: ${(error as Error).message}`,
        createMainKeyboard(settings)
      );
    }
    return;
  }

  const jobId = args[1]?.trim();
  if (!jobId) {
    await replyWithHtml(context, chatId, CRON_USAGE_HTML, createMainKeyboard(settings));
    return;
  }

  if (sub === "run") {
    const existing = context.cron.getJob(jobId);
    if (!existing) {
      await reply(context, chatId, `Scheduled task '${jobId}' not found.`, createMainKeyboard(settings));
      return;
    }
    if (context.cron.isRunningJob(jobId)) {
      await reply(context, chatId, `Scheduled task '${jobId}' is already running.`, createMainKeyboard(settings));
      return;
    }
    await replyWithHtml(
      context,
      chatId,
      `▶️ Triggering scheduled task <code>${escapeHtml(jobId)}</code>...`,
      createMainKeyboard(settings)
    );
    void context.cron
      .runNow(jobId)
      .then(async (result) => {
        if (result?.outcome === "skipped_busy") {
          await reply(context, chatId, `⏳ Scheduled task ${jobId} was skipped because the queue is busy.`, createMainKeyboard(settings));
        } else if (result?.outcome === "skipped_unauthorized") {
          await reply(context, chatId, `⛔ Scheduled task ${jobId} was skipped: ${result.error || "unauthorized"}.`, createMainKeyboard(settings));
        }
      })
      .catch(() => undefined);
    return;
  }

  if (sub === "pause") {
    const updated = await context.cron.pauseJob(jobId);
    if (!updated) {
      await reply(context, chatId, `Scheduled task '${jobId}' not found.`, createMainKeyboard(settings));
      return;
    }
    await replyWithHtml(
      context,
      chatId,
      `⏸️ Paused scheduled task <code>${escapeHtml(jobId)}</code>.`,
      createMainKeyboard(settings)
    );
    return;
  }

  if (sub === "resume") {
    try {
      const updated = await context.cron.resumeJob(jobId);
      if (!updated) {
        await reply(context, chatId, `Scheduled task '${jobId}' not found.`, createMainKeyboard(settings));
        return;
      }
      await replyWithHtml(
        context,
        chatId,
        `▶️ Resumed scheduled task <code>${escapeHtml(jobId)}</code> (next: <code>${escapeHtml(formatCronTime(updated.nextRunAt, timezone))}</code>).`,
        createMainKeyboard(settings)
      );
    } catch (error) {
      await reply(context, chatId, `⚠️ ${(error as Error).message}`, createMainKeyboard(settings));
    }
    return;
  }

  if (sub === "delete" || sub === "rm" || sub === "remove") {
    context.queue.cancelByKey(`cron:${jobId}`);
    context.controllers.get(controllerKey("cron", jobId))?.abort();
    const removed = await context.cron.removeJob(jobId);
    if (!removed) {
      await reply(context, chatId, `Scheduled task '${jobId}' not found.`, createMainKeyboard(settings));
      return;
    }
    await replyWithHtml(
      context,
      chatId,
      `🗑️ Deleted scheduled task <code>${escapeHtml(jobId)}</code>.`,
      createMainKeyboard(settings)
    );
    return;
  }

  await replyWithHtml(context, chatId, CRON_USAGE_HTML, createMainKeyboard(settings));
}

export async function confirmPendingCronJob(context: AppContext, chatId: ChatId): Promise<boolean> {
  const pending = context.pendingCronConfirmations?.get(String(chatId));
  if (!pending) return false;
  context.pendingCronConfirmations?.delete(String(chatId));

  const settings = settingsFor(context, chatId);
  if (Date.now() - pending.createdAt > PENDING_CRON_CONFIRMATION_TTL_MS) {
    await reply(
      context,
      chatId,
      "⏰ Pending scheduled task confirmation expired. Please run /cron add again.",
      createMainKeyboard(settings)
    );
    return true;
  }

  if (!context.config.cron?.enabled || !context.cron) {
    await reply(
      context,
      chatId,
      "Scheduled tasks (/cron) are disabled.",
      createMainKeyboard(settings)
    );
    return true;
  }

  try {
    const created = await context.cron.addJob({
      chatId: pending.chatId,
      userId: pending.userId,
      prompt: pending.prompt,
      schedule: pending.scheduleRaw,
      mode: pending.mode,
      workspace: pending.workspace,
      timezone: context.config.cron.timezone,
    });
    await replyWithHtml(
      context,
      chatId,
      [
        "✅ <b>Scheduled task created</b>",
        "",
        `• <b>ID:</b> <code>${escapeHtml(created.id)}</code>`,
        `• <b>Schedule:</b> <code>${escapeHtml(created.schedule.raw)}</code>`,
        `• <b>Mode:</b> <code>${escapeHtml(created.mode)}</code>`,
        `• <b>Next run:</b> <code>${escapeHtml(formatCronTime(created.nextRunAt, context.config.cron.timezone))}</code>`,
      ].join("\n"),
      createMainKeyboard(settings)
    );
  } catch (error) {
    await reply(
      context,
      chatId,
      `⚠️ Could not create scheduled task: ${(error as Error).message}`,
      createMainKeyboard(settings)
    );
  }
  return true;
}

export async function handleCronCallback(
  context: AppContext,
  chatId: ChatId,
  messageId: number,
  action:
    | { kind: "cron-list"; scope: "chat" | "all" }
    | { kind: "cron-run"; jobId: string; scope: "chat" | "all" }
    | { kind: "cron-toggle"; jobId: string; scope: "chat" | "all" }
    | { kind: "cron-delete"; jobId: string; scope: "chat" | "all" },
  callbackQueryId?: string
): Promise<void> {
  if (!context.config.cron?.enabled || !context.cron) {
    if (callbackQueryId) {
      await context.telegram.answerCallbackQuery(callbackQueryId, "Scheduled tasks are disabled.").catch(() => undefined);
    }
    await context.telegram.editMessageText(
      chatId,
      messageId,
      "⏰ <b>Scheduled tasks (/cron) are disabled.</b>\n\nSet <code>ALLOW_CRON=1</code> to enable.",
      { inline_keyboard: [] },
      "HTML"
    );
    return;
  }

  const timezone = context.config.cron.timezone;
  const scope = action.scope;
  let toast: string | undefined;
  let noticeHtml = "";

  if (action.kind === "cron-run") {
    const job = context.cron.getJob(action.jobId);
    if (!job) {
      toast = `Task ${action.jobId} not found.`;
    } else if (context.cron.isRunningJob(action.jobId)) {
      toast = `⏳ Task ${action.jobId} is already running.`;
      noticeHtml = `\n\n⏳ <i>Task <code>${escapeHtml(action.jobId)}</code> is already running...</i>`;
    } else {
      toast = `▶️ Running ${action.jobId}...`;
      noticeHtml = `\n\n⏳ <i>Running <code>${escapeHtml(action.jobId)}</code>...</i>`;
      void context.telegram.sendChatAction(chatId, "typing").catch(() => undefined);
      void context.cron
        .runNow(action.jobId)
        .then(async (result) => {
          if (result?.outcome === "skipped_busy") {
            await reply(context, chatId, `⏳ Scheduled task ${action.jobId} was skipped because the queue is busy.`);
          } else if (result?.outcome === "skipped_unauthorized") {
            await reply(context, chatId, `⛔ Scheduled task ${action.jobId} was skipped: ${result.error || "unauthorized"}.`);
          }
        })
        .catch(() => undefined)
        .finally(async () => {
          if (!context.cron) return;
          const refreshedJobs = scope === "all" ? context.cron.listJobs() : context.cron.listJobs(chatId);
          await context.telegram
            .editMessageText(
              chatId,
              messageId,
              renderCronListHtml(refreshedJobs, scope, timezone),
              cronListKeyboard(refreshedJobs, scope),
              "HTML"
            )
            .catch(() => undefined);
        });
    }
  } else if (action.kind === "cron-toggle") {
    const job = context.cron.getJob(action.jobId);
    if (job) {
      if (job.status === "paused") {
        await context.cron.resumeJob(action.jobId).catch(() => undefined);
      } else if (job.status === "active") {
        await context.cron.pauseJob(action.jobId).catch(() => undefined);
      }
    }
  } else if (action.kind === "cron-delete") {
    context.queue.cancelByKey(`cron:${action.jobId}`);
    context.controllers.get(controllerKey("cron", action.jobId))?.abort();
    await context.cron.removeJob(action.jobId);
  }

  if (callbackQueryId) {
    await context.telegram.answerCallbackQuery(callbackQueryId, toast).catch(() => undefined);
  }

  const jobs = scope === "all" ? context.cron.listJobs() : context.cron.listJobs(chatId);
  await context.telegram.editMessageText(
    chatId,
    messageId,
    renderCronListHtml(jobs, scope, timezone) + noticeHtml,
    cronListKeyboard(jobs, scope),
    "HTML"
  ).catch(() => undefined);
}
