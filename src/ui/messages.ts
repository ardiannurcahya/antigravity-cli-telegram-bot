import { formatRelativeTime, type ConversationPage } from "../db.js";
import type { AppContext } from "../context.js";
import { getModelMaxContext, modelLabel, renderContextProgressBar } from "../models.js";
import { formatModelDisplay, isOrchestratorModel } from "../domain/orchestrator.js";
import { escapeHtml } from "../telegram.js";
import { resolveSettingsWithSources, settingsFor } from "../domain/settings.js";
import { resolveEffectiveForumThreadId } from "../domain/topic-namer.js";
import type { ChatId, ResolvedSettingSources, SessionSettings, SettingSource, Usage } from "../types.js";

export function settingsText(settings: SessionSettings): string {
  return [
    `Model: ${formatModelDisplay(settings)}`, `Effort: ${settings.effort}`, `Mode: ${settings.mode}`,
    `Verbose: ${settings.verbose || "detailed"}`, `Telemetry: ${settings.telemetryPostPrompt || "message"}`, `Agent: ${settings.agent || "default"}`, `Project: ${settings.project || "default"}`,
    `Sandbox: ${settings.sandbox ? "enabled" : "disabled"}`, `Output: ${settings.outputFormat}`,
    settings.workspace ? `Workspace: ${settings.workspace}` : null,
    `Add dirs: ${settings.addDirs?.length || 0}`, `Slash commands: ${settings.disableSlashCommands ? "disabled" : "enabled"}`,
    `Auto topic rename: ${settings.autoTopicRename ? "enabled" : "disabled"}`,
    `Auto-compact: ${settings.autoCompact ? `enabled (${settings.autoCompactThresholdPct ?? 65}%)` : "disabled"}`,
  ].filter(Boolean).join("\n");
}

export function orchestratorPanelHtml(context: AppContext, chatId: ChatId): string {
  const settings = settingsFor(context, chatId);
  const plannerDisplay = settings.orchestratorPlanner ? modelLabel(settings.orchestratorPlanner) : "AGY default";
  const executorDisplay = settings.orchestratorExecutor ? modelLabel(settings.orchestratorExecutor) : "AGY default";
  return [
    "🎭 <b>Orchestrator Configuration</b>\n",
    `• <b>Active Model:</b> <code>${escapeHtml(modelLabel(settings.model))}</code>`,
    `• <b>Planner:</b> <code>${escapeHtml(plannerDisplay)}</code>`,
    `• <b>Executor:</b> <code>${escapeHtml(executorDisplay)}</code>\n`,
    "<i>Tap a Planner/Executor model or effort below — changes apply immediately to this session.</i>",
  ].join("\n");
}

function resolveModelDisplaySource(settings: SessionSettings, sources: ResolvedSettingSources): SettingSource {
  if (isOrchestratorModel(settings.model)) {
    const trio = [sources.model, sources.orchestratorPlanner, sources.orchestratorExecutor];
    if (trio.includes("session")) return "session";
    if (trio.includes("topic")) return "topic";
    return "global";
  }
  return sources.model;
}

export function topicProfileHtml(context: AppContext, chatId: ChatId): string {
  const { settings, sources } = resolveSettingsWithSources(context, chatId);
  const modelSource = resolveModelDisplaySource(settings, sources);
  const lines = [
    "📌 <b>Topic Profile</b>\n",
    `• <b>Model:</b> <code>${escapeHtml(formatModelDisplay(settings))}</code> (${modelSource})`,
    `• <b>Effort:</b> <code>${escapeHtml(settings.effort || "high")}</code> (${sources.effort})`,
    `• <b>Mode:</b> <code>${escapeHtml(settings.mode || "accept-edits")}</code> (${sources.mode})`,
    `• <b>Verbose:</b> <code>${escapeHtml(settings.verbose || "detailed")}</code> (${sources.verbose})`,
    `• <b>Telemetry:</b> <code>${escapeHtml(settings.telemetryPostPrompt || "message")}</code> (${sources.telemetryPostPrompt})`,
    `• <b>Auto-Compact:</b> <code>${settings.autoCompact ? `on (${settings.autoCompactThresholdPct ?? 65}% / ${settings.autoCompactIdleMinutes ? `${settings.autoCompactIdleMinutes}m idle` : "idle off"})` : "off"}</code> (${sources.autoCompact})`,
  ];
  if (settings.workspace) {
    lines.push(`• <b>Workspace:</b> <code>${escapeHtml(settings.workspace)}</code>`);
  }
  return lines.join("\n");
}

export function sessionInfoHtml(context: AppContext, chatId: ChatId): string {
  const { settings, sources } = resolveSettingsWithSources(context, chatId);
  const maxContext = getModelMaxContext(settings.model);
  const contextStr = maxContext ? `${maxContext.toLocaleString()} tokens` : "Default";
  const modeStr = settings.mode === "accept-edits" ? "edit (accept-edits)" : (settings.mode || "accept-edits");
  const { threadId } = resolveEffectiveForumThreadId(chatId, context.config.telegram?.enableTopics);
  const showAutoTopic = threadId !== undefined || Boolean(settings.autoTopicRename);

  const modelPin = resolveModelDisplaySource(settings, sources) === "topic" ? " 📌" : "";
  const effortPin = sources.effort === "topic" ? " 📌" : "";
  const modePin = sources.mode === "topic" ? " 📌" : "";
  const verbosePin = sources.verbose === "topic" ? " 📌" : "";
  const telemetryPin = sources.telemetryPostPrompt === "topic" ? " 📌" : "";
  const autoCompactPin = sources.autoCompact === "topic" ? " 📌" : "";
  const hasTopicPins = Boolean(modelPin || effortPin || modePin || verbosePin || telemetryPin || autoCompactPin);

  return [
    "✨ <b>New AGY conversation started.</b>\n",
    `• <b>Model:</b> <code>${escapeHtml(formatModelDisplay(settings))}</code>${modelPin}`,
    `• <b>Effort:</b> <code>${escapeHtml(settings.effort || "high")}</code>${effortPin}`,
    `• <b>Mode:</b> <code>${escapeHtml(modeStr)}</code>${modePin}`,
    `• <b>Verbose:</b> <code>${escapeHtml(settings.verbose || "detailed")}</code>${verbosePin}`,
    `• <b>Telemetry:</b> <code>${escapeHtml(settings.telemetryPostPrompt || "message")}</code>${telemetryPin}`,
    (settings.autoCompact || sources.autoCompact === "topic")
      ? `• <b>Auto-Compact:</b> <code>${settings.autoCompact ? `On (${settings.autoCompactThresholdPct ?? 65}%)` : "Off"}</code>${autoCompactPin}`
      : null,
    `• <b>Context Limit:</b> <code>${escapeHtml(contextStr)}</code>`,
    `• <b>Sandbox:</b> <code>${settings.sandbox ? "Enabled" : "Disabled"}</code>`,
    showAutoTopic ? `• <b>Auto-Topic:</b> <code>${settings.autoTopicRename ? "Enabled" : "Disabled"}</code>` : null,
    settings.workspace ? `• <b>Workspace:</b> <code>${escapeHtml(settings.workspace)}</code>` : null,
    context.config.agy.project ? `• <b>Project:</b> <code>${escapeHtml(context.config.agy.project)}</code>` : null,
    hasTopicPins ? "\n📌 <i>Topic defaults active · /topic</i>" : null,
  ].filter(Boolean).join("\n");
}

export function usageText(usage: Usage | null | undefined, modelId: string | null = null, isAccumulated = false): string {
  if (!usage) return "Usage data was not provided by AGY.";
  const activeInputContext = (usage.input_tokens || 0) + (usage.cache_read_tokens || 0);
  const maxContext = getModelMaxContext(modelId);
  const lines: string[] = [];
  if (!isAccumulated && activeInputContext > 0) {
    if (activeInputContext <= maxContext) {
      lines.push(`Active Context: ${renderContextProgressBar(activeInputContext, maxContext)}`);
    } else {
      lines.push(`Context reported by AGY: ${activeInputContext.toLocaleString()} tokens (Session Total; active context unavailable)`);
    }
  }
  const labels: Array<[keyof Usage, string]> = [["input_tokens", "Input (New)"], ["output_tokens", "Output"], ["thinking_tokens", "Thinking"], ["cache_read_tokens", "Cache-read"], ["total_tokens", "Total Billed"]];
  for (const [key, label] of labels) {
    if (usage[key] !== undefined) {
      lines.push(`${label}: ${usage[key]!.toLocaleString()}`);
    }
  }
  return lines.join("\n") || "Usage data was not provided by AGY.";
}

export function sessionText(context: AppContext, chatId: ChatId): string {
  const session = context.state.session(chatId);
  const status = context.queue.statusForChat(chatId);
  const title = session?.conversationTitle || (session?.conversationId ? "Untitled session" : "new");
  const lines = [
    "Session\n",
    `Active: ${title}`,
    `Conversation: ${session?.conversationId || "new"}`,
  ];
  if (session?.conversationStepCount) {
    const relative = formatRelativeTime(session.conversationLastModifiedAt || session.updatedAt);
    lines.push(`Steps: ${session.conversationStepCount} · Last active: ${relative}`);
  }
  const customWs = settingsFor(context, chatId).workspace;
  lines.push(`Workspace: ${customWs || context.config.agy.workspace}${customWs ? " (custom)" : " (default)"}`);
  lines.push(settingsText(settingsFor(context, chatId)));
  lines.push(`Status: ${status.active ? "running" : "idle"}`);
  return lines.join("\n");
}

export function resumeMessageText(pageData: ConversationPage): string {
  if (pageData.total === 0 || pageData.items.length === 0) {
    return "<b>📂 AGY Sessions</b>\n\nNo saved conversations found in AGY database.";
  }
  return `<b>📂 AGY Sessions</b>\nPage ${pageData.page + 1}/${pageData.totalPages} (${pageData.total} total)\nSelect a session to resume:`;
}

export function usageReport(context: AppContext, chatId: ChatId): string {
  const session = context.state.session(chatId);
  const last = session?.lastRun;
  const modelId = last?.model || settingsFor(context, chatId).model;
  const lastText = last ? [`Last run: ${last.status}`, last.model ? `Model: ${modelLabel(last.model)}` : null, last.durationMs ? `Duration: ${(last.durationMs / 1000).toFixed(1)}s` : null, last.numTurns !== null ? `Turns: ${last.numTurns}` : null, last.toolCalls ? `Tool calls: ${last.toolCalls}` : null, usageText(last.usage, modelId)].filter(Boolean).join("\n") : "Last run: no completed run yet.";
  return `Usage / Quota\n\n${lastText}\n\nAccumulated usage:\n${usageText(session?.usageTotals, modelId, true)}\n\nSubscription quota is not exposed by AGY stream-json.`;
}

export function sessionOptionUsage(option: string): string {
  return [
    `/project ID|clear`, `/add-dir PATH|clear`, `/output-format text|json|stream-json`,
    `/json-schema JSON_OR_PATH|clear`, `/log-file PATH|clear`, `/print-timeout DURATION|clear`,
    `/continue on|off`, `/new-project on|off`, `/disable-slash-commands on|off`,
  ].find((line) => line.startsWith(`/${option} `)) || `Usage: /${option} VALUE`;
}

/**
 * Formats user-facing cancellation/stop feedback based on what was actually stopped.
 */
export function formatCancelFeedback(result: {
  removed: number;
  activeCancelled: boolean;
  pendingCleared?: boolean;
}): string {
  if (result.activeCancelled && result.removed > 0) {
    return `⛔ Active task stopped and ${result.removed} queued task(s) cleared.`;
  }
  if (result.activeCancelled) {
    return "⛔ Active task stopped.";
  }
  if (result.removed > 0) {
    return `⛔ ${result.removed} queued task(s) cleared.`;
  }
  if (result.pendingCleared) {
    return "⛔ Pending confirmation cancelled.";
  }
  return "ℹ️ No active task to stop.";
}
