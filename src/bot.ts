import fs from "node:fs/promises";
import path from "node:path";
import { JobQueue } from "./queue.js";
import { CronScheduler, CronStore } from "./cron/index.js";
import { createMainKeyboard } from "./keyboards.js";
import { escapeHtml } from "./telegram.js";
import type { AppContext, BaseServices, PendingCronConfirmation } from "./context.js";
import { controllerKey } from "./context.js";
import { settingsFor } from "./domain/settings.js";
import { refreshModels } from "./usecases/model-selection.js";
import { enqueueJob } from "./usecases/enqueue.js";
import { runPromptJob } from "./usecases/prompt-job.js";
import { triggerCronJob } from "./usecases/cron-runner.js";
import { defaultSubagentPoller } from "./usecases/subagent-poller.js";
import { restartNoticePath } from "./usecases/self-update.js";
import { handleUpdate } from "./router/updates.js";
import { cleanupStaleTempFiles } from "./usecases/session-cleanup.js";
import { AutoCompactSweeper } from "./usecases/auto-compact.js";
import type { TelegramUpdate } from "./types.js";

/**
 * Completes the service graph: creates the job queue wired to the prompt use
 * case and the cancellation hook that aborts in-flight AGY processes.
 */
export function createAppServices(base: BaseServices): AppContext {
  const services = {
    ...base,
    controllers: new Map<string, AbortController>(),
    pendingDangerousCommands: new Map<string, string[]>(),
    pendingCronConfirmations: new Map<string, PendingCronConfirmation>(),
  } as AppContext;
  const queue = new JobQueue(base.config.queue.maxSize, (job, isCancelled) => runPromptJob(services, job, isCancelled), {
    maxConcurrent: 4,
    maxCronConcurrent: base.config.cron?.maxConcurrent ?? 1,
    maxCronQueued: base.config.cron?.maxQueueSize ?? 2,
    onCancel: (chatId) => {
      services.controllers.get(controllerKey("prompt", chatId))?.abort();
      services.controllers.get(controllerKey("custom", chatId))?.abort();
      services.controllers.get(controllerKey("subagent_poller", chatId))?.abort();
      defaultSubagentPoller.cancelPolling(chatId);
    },
  });
  services.queue = queue;
  if (base.config.cron?.enabled) {
    const cronStore = new CronStore(base.config.cron.storeFile, {
      minIntervalMs: base.config.cron.minIntervalMs,
      maxJobsPerChat: base.config.cron.maxJobsPerChat,
      maxJobsGlobal: base.config.cron.maxJobsGlobal,
    });
    services.cron = new CronScheduler({
      store: cronStore,
      timezone: base.config.cron.timezone,
      onTrigger: (job) => triggerCronJob(services, job),
      onError: (err, job) => {
        console.error(`[cron] Scheduler error${job ? ` (job ${job.id})` : ""}:`, err);
      },
    });
  }
  const sweepIntervalMin = base.config.telegram.autoCompactSweepIntervalMin ?? 15;
  services.autoCompactSweeper = new AutoCompactSweeper(services, sweepIntervalMin * 60_000);
  return services;
}

/**
 * Stops the background idle auto-compaction sweeper.
 */
export function shutdownAutoCompact(
  context: Pick<AppContext, "autoCompactSweeper">
): void {
  context.autoCompactSweeper?.stop();
}

/**
 * Stops the cron scheduler, drops queued `cron:*` jobs, aborts in-flight
 * `cron:*` controllers, and clears in-memory pending confirmations on shutdown.
 */
export function shutdownCronServices(
  context: Pick<AppContext, "cron" | "queue" | "controllers" | "pendingCronConfirmations" | "autoCompactSweeper">
): void {
  context.autoCompactSweeper?.stop();
  context.cron?.stop();
  context.queue?.cancelByPrefix("cron:");
  for (const [key, controller] of context.controllers) {
    if (key.startsWith("cron:")) {
      controller.abort();
    }
  }
  context.pendingCronConfirmations?.clear();
}

const BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "menu", description: "Show the bottom control keyboard" },
  { command: "new", description: "Start a new AGY conversation" },
  { command: "resume", description: "Resume previous conversation from database" },
  { command: "usage", description: "Check live models & quota via PTY" },
  { command: "credits", description: "Check live AGY credits via PTY" },
  { command: "context", description: "Show active context for current conversation" },
  { command: "tokens", description: "Show token usage and turns" },
  { command: "quota", description: "Alias for /usage" },
  { command: "status", description: "Show current job status" },
  { command: "cancel", description: "Cancel the active or queued job" },
  { command: "model", description: "Show or choose the model" },
  { command: "orchestrator", description: "Configure Orchestrator planner & executor" },
  { command: "effort", description: "Show or change reasoning effort" },
  { command: "mode", description: "Show or change plan/edit mode" },
  { command: "sandbox", description: "Show or change sandbox mode" },
  { command: "verbose", description: "Show or change verbose level (detailed, compact, silent)" },
  { command: "telemetry", description: "Show or change post-prompt telemetry mode (inline, message, progress, off)" },
  { command: "savedefault", description: "Save current settings as permanent defaults" },
  { command: "topic", description: "Show or manage per-topic persistent defaults" },
  { command: "session", description: "Show session settings" },
  { command: "workspace", description: "Show or change active project workspace" },
  { command: "autotopic", description: "Toggle dynamic 1-emoji topic renaming (on/off)" },
  { command: "learn", description: "Learn reusable rules/skills from recent chat" },
  { command: "compact", description: "Compact context and create state snapshot to save tokens" },
  { command: "autocompact", description: "Configure silent auto-compaction (on [pct] [idle_min] | off)" },
  { command: "btw", description: "Ask a side question without polluting session history" },
  { command: "fork", description: "Clone current conversation into a new branch" },
  { command: "rewind", description: "Roll back conversation history by N turns" },
  { command: "help", description: "Show available commands" },
  { command: "agents", description: "List available AGY agents" },
  { command: "agent", description: "Select an AGY agent" },
  { command: "project", description: "Set the AGY project" },
  { command: "add_dir", description: "Add an AGY workspace directory" },
  { command: "output_format", description: "Set AGY output format" },
  { command: "json_schema", description: "Set AGY JSON schema" },
  { command: "log_file", description: "Set AGY log file" },
  { command: "print_timeout", description: "Set AGY print timeout" },
  { command: "continue", description: "Toggle AGY conversation continuation" },
  { command: "new_project", description: "Toggle new AGY project mode" },
  { command: "disable_slash_commands", description: "Toggle AGY slash expansion" },
  { command: "changelog", description: "Show AGY changelog" },
  { command: "plugins", description: "List imported AGY plugins" },
  { command: "skills", description: "List available AGY skills (workspace, global, built-in)" },
  { command: "mcp", description: "List configured MCP servers" },
  { command: "cli_help", description: "Show AGY CLI help" },
  { command: "version", description: "Show AGY CLI version" },
  { command: "update", description: "Update Telegram bot from GitHub & restart" },
  { command: "restart", description: "Restart the AGY Telegram service" },
  { command: "agy", description: "Run a custom non-interactive AGY command" },
  { command: "agy_confirm", description: "Confirm a pending AGY command" },
];

export async function announcePendingRestartNotice(context: AppContext): Promise<void> {
  const noticePath = restartNoticePath(context);
  try {
    const noticeRaw = await fs.readFile(noticePath, "utf8");
    const notice = JSON.parse(noticeRaw) as { chatId: string; reason: string; commit?: string };
    await fs.unlink(noticePath).catch(() => undefined);
    if (notice.chatId) {
      if (notice.reason === "update") {
        await context.telegram.sendMessage(
          notice.chatId,
          `🟢 <b>Bot is back online!</b>\n\nUpdate to <code>${escapeHtml(notice.commit || "latest")}</code> completed successfully.`,
          createMainKeyboard(settingsFor(context, notice.chatId)),
          "HTML"
        ).catch(() => undefined);
      } else {
        await context.telegram.sendMessage(
          notice.chatId,
          `🟢 <b>AGY Gateway online!</b>\n\nService restarted successfully and ready to use.`,
          createMainKeyboard(settingsFor(context, notice.chatId)),
          "HTML"
        ).catch(() => undefined);
      }
    }
  } catch {
    // No pending restart notice
  }
}

export async function resumeInterruptedJobs(context: AppContext): Promise<void> {
  const interrupted = { ...context.state.inFlight };
  if (Object.keys(interrupted).length > 0) {
    await context.state.clearAllInFlight();
    for (const [chatId, job] of Object.entries(interrupted)) {
      if (job.kind === "subagent_poll" && job.conversationId) {
        const remainingMs = 300_000 - (Date.now() - job.startedAt);
        if (remainingMs > 10_000) {
          const settings = settingsFor(context, chatId);
          const effectiveWorkspace = settings.workspace || context.config.agy.workspace;
          await context.telegram.sendMessage(
            chatId,
            `⚡ <b>AGY Gateway restarted</b>\n\nResuming background subagent monitoring...`,
            createMainKeyboard(settingsFor(context, chatId)),
            "HTML"
          ).catch(() => undefined);

          void defaultSubagentPoller.startPolling(context, {
            chatId,
            conversationId: job.conversationId,
            subagentRole: job.subagentRole,
            effectiveWorkspace,
            settings,
            maxDurationMs: remainingMs,
          });
        }
      } else if (job.prompt || job.kind === "usage" || job.kind === "credits" || job.kind === "context" || job.kind === "compact") {
        const promptSnippet = job.prompt ? ` (Prompt: <i>"${escapeHtml(job.prompt.slice(0, 60))}${job.prompt.length > 60 ? "..." : ""}"</i>)` : "";
        await context.telegram.sendMessage(
          chatId,
          `⚡ <b>AGY Gateway restarted</b>\n\nYour previous request was interrupted by a restart${promptSnippet}.\n<i>Resuming execution now...</i>`,
          createMainKeyboard(settingsFor(context, chatId)),
          "HTML"
        ).catch(() => undefined);

        enqueueJob(context, chatId, {
          kind: (job.kind as "prompt" | "usage" | "credits" | "context" | "compact") || "prompt",
          prompt: job.prompt,
          imagePath: job.imagePath,
          imagePaths: job.imagePaths,
          documentPath: job.documentPath,
          documentPaths: job.documentPaths,
          documentName: job.documentName,
          mediaPath: job.mediaPath,
          mediaPaths: job.mediaPaths,
          mediaType: job.mediaType,
        });
      } else {
        await context.telegram.sendMessage(
          chatId,
          `⚡ <b>AGY Gateway restarted</b>\n\nI am back online and ready for your next command!`,
          createMainKeyboard(settingsFor(context, chatId)),
          "HTML"
        ).catch(() => undefined);
      }
    }
  }
}

/** Handles a batch of updates, guaranteeing the offset advances even when an individual update fails. */
export async function processUpdates(context: AppContext, updates: TelegramUpdate[]): Promise<void> {
  for (const update of updates) {
    try {
      await handleUpdate(context, update);
    } catch (updateErr) {
      console.error("[polling] handleUpdate error:", updateErr);
    } finally {
      await context.state.setOffset(update.update_id + 1);
    }
  }
}

export function createBot(context: AppContext): { start(): Promise<void>; handleUpdate(update: TelegramUpdate): Promise<void> } {
  async function start(): Promise<void> {
    console.log(`agy-telegram started; workspace=${context.config.agy.workspace}; privateOnly=${context.config.telegram.privateOnly}`);
    await cleanupStaleTempFiles(context.config.tempDir).catch((err) => console.error(`cleanupStaleTempFiles failed: ${(err as Error).message}`));
    await refreshModels(context).catch((error) => console.error(`refreshModels failed: ${(error as Error).message}`));
    const commands = context.config.cron?.enabled
      ? [...BOT_COMMANDS, { command: "cron", description: "Manage scheduled tasks (/cron)" }]
      : BOT_COMMANDS;
    await context.telegram.setMyCommands(commands).catch((error: unknown) => console.error(`setMyCommands failed: ${(error as Error).message}`));

    // 1. Process pending restart / update notices
    await announcePendingRestartNotice(context);

    // 2. Check for interrupted in-flight jobs
    await resumeInterruptedJobs(context);

    // 3. Start built-in cron scheduler when explicitly enabled (ALLOW_CRON=1)
    if (context.config.cron?.enabled && context.cron) {
      await context.cron.start().catch((error: unknown) => {
        console.error(`cron.start failed: ${(error as Error).message}`);
      });
    }

    // 4. Start periodic idle auto-compaction sweeper
    context.autoCompactSweeper?.start();

    while (true) {
      try {
        const updates = await context.telegram.getUpdates(context.state.offset);
        await processUpdates(context, updates);
      } catch (error) {
        console.error(`[polling] polling error: ${(error as Error).message}`);
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }

  return {
    start,
    handleUpdate: (update: TelegramUpdate) => handleUpdate(context, update),
  };
}
