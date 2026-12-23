import {
  clampAutoCompactIdleMinPct,
  clampAutoCompactIdleMinutes,
  clampAutoCompactThresholdPct,
  DEFAULT_AUTO_COMPACT_IDLE_MIN_PCT,
  DEFAULT_AUTO_COMPACT_IDLE_MINUTES,
  DEFAULT_AUTO_COMPACT_THRESHOLD_PCT,
} from "../config.js";
import type { AppContext } from "../context.js";
import { controllerKey, isSessionBusy } from "../context.js";
import { formatRelativeTime } from "../db.js";
import { isTopicSession, resolveSettingsWithSources, settingsFor, updateSessionSettings } from "../domain/settings.js";
import { resolveSessionContextMetrics } from "../domain/usage-math.js";
import { escapeHtml } from "../telegram.js";
import type { ChatId, SessionSettings, TopicDefaults } from "../types.js";

export const AUTO_COMPACT_COOLDOWN_MS = 30 * 60 * 1000;

export type AutoCompactTrigger = "threshold" | "idle";

export interface AutoCompactEvaluationInput {
  context: AppContext;
  chatId: ChatId;
  trigger: AutoCompactTrigger;
  contextPercentage?: number;
  isSubagentWaiting?: boolean;
  ignoreBusy?: boolean;
  now?: number;
}

export interface AutoCompactEvaluationResult {
  eligible: boolean;
  reason: string;
}

export function evaluateAutoCompactEligibility(input: AutoCompactEvaluationInput): AutoCompactEvaluationResult {
  const { context, chatId, trigger } = input;
  const now = input.now ?? Date.now();
  const settings = settingsFor(context, chatId);
  if (!settings.autoCompact) {
    return { eligible: false, reason: "disabled" };
  }

  const session = context.state.session(chatId);
  if (!session?.conversationId) {
    return { eligible: false, reason: "no_conversation" };
  }

  if (
    input.isSubagentWaiting ||
    Boolean(session.pendingSubagentPoll) ||
    context.controllers?.has(controllerKey("subagent_poller", chatId))
  ) {
    return { eligible: false, reason: "subagent_pending" };
  }

  if ((!input.ignoreBusy && isSessionBusy(context, chatId)) || (context.queue?.pendingForChat?.(chatId).length ?? 0) > 0) {
    return { eligible: false, reason: "busy" };
  }

  if (session.lastAutoCompactFailedAt && now - session.lastAutoCompactFailedAt < AUTO_COMPACT_COOLDOWN_MS) {
    return { eligible: false, reason: "cooldown_active" };
  }

  if (session.lastAutoCompactedAt && now - session.lastAutoCompactedAt < AUTO_COMPACT_COOLDOWN_MS) {
    return { eligible: false, reason: "cooldown_active" };
  }

  if (
    session.lastAutoCompactConvId &&
    session.lastAutoCompactConvId === session.conversationId &&
    (session.turnsSinceLastAutoCompact ?? 0) < 1
  ) {
    return { eligible: false, reason: "anti_loop_no_user_turn" };
  }

  const resolvedContext = resolveSessionContextMetrics(session, settings.model);
  const pct = typeof input.contextPercentage === "number" && Number.isFinite(input.contextPercentage)
    ? input.contextPercentage
    : resolvedContext.percentage;
  if (typeof pct !== "number" || !Number.isFinite(pct)) {
    return { eligible: false, reason: "missing_context_pct" };
  }

  if (trigger === "threshold") {
    const threshold = settings.autoCompactThresholdPct ?? DEFAULT_AUTO_COMPACT_THRESHOLD_PCT;
    if (pct < threshold) {
      return { eligible: false, reason: "below_threshold" };
    }
    return { eligible: true, reason: "eligible" };
  }

  const idleMinutes = settings.autoCompactIdleMinutes ?? DEFAULT_AUTO_COMPACT_IDLE_MINUTES;
  if (idleMinutes <= 0) {
    return { eligible: false, reason: "idle_disabled" };
  }

  const rawLastActive = session.conversationLastModifiedAt ?? session.updatedAt;
  const lastActiveMs =
    typeof rawLastActive === "number"
      ? rawLastActive
      : typeof rawLastActive === "string"
        ? Date.parse(rawLastActive)
        : Number.NaN;

  if (!Number.isFinite(lastActiveMs) || now - lastActiveMs < idleMinutes * 60_000) {
    return { eligible: false, reason: "not_idle_enough" };
  }

  const idleMinPct = settings.autoCompactIdleMinPct ?? DEFAULT_AUTO_COMPACT_IDLE_MIN_PCT;
  if (pct < idleMinPct) {
    return { eligible: false, reason: "below_idle_min_pct" };
  }

  return { eligible: true, reason: "eligible" };
}

export function maybeEnqueueAutoCompact(
  input: AutoCompactEvaluationInput
): { enqueued: boolean; reason: string; jobId?: string } {
  const evaluation = evaluateAutoCompactEligibility(input);
  if (!evaluation.eligible) {
    return { enqueued: false, reason: evaluation.reason };
  }
  const res = input.context.queue.enqueue({
    chatId: input.chatId,
    kind: "compact",
    priority: "low",
    silent: true,
    autoCompactTrigger: input.trigger,
  });
  return {
    enqueued: res.accepted,
    reason: res.accepted ? "enqueued" : (res.reason || "rejected"),
    jobId: res.jobId,
  };
}

export function runIdleAutoCompactSweep(
  context: AppContext,
  now = Date.now()
): Array<{ chatId: string; enqueued: boolean; reason: string }> {
  const results: Array<{ chatId: string; enqueued: boolean; reason: string }> = [];
  for (const [chatId] of context.state.allSessions()) {
    const outcome = maybeEnqueueAutoCompact({
      context,
      chatId,
      trigger: "idle",
      now,
    });
    results.push({ chatId, enqueued: outcome.enqueued, reason: outcome.reason });
  }
  return results;
}

export class AutoCompactSweeper {
  private timer: NodeJS.Timeout | null = null;

  public constructor(
    private readonly context: AppContext,
    private readonly intervalMs: number
  ) {}

  public start(): void {
    if (this.timer || this.intervalMs <= 0) return;
    this.timer = setInterval(() => {
      try {
        runIdleAutoCompactSweep(this.context);
      } catch (err) {
        console.error("[AutoCompact] Idle sweep error:", (err as Error).message);
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export interface AutoCompactPatch {
  autoCompact?: boolean;
  autoCompactThresholdPct?: number;
  autoCompactIdleMinutes?: number;
  autoCompactIdleMinPct?: number;
}

export async function setAutoCompactSettings(
  context: AppContext,
  chatId: ChatId,
  patch: AutoCompactPatch
): Promise<SessionSettings> {
  const clamped: Partial<TopicDefaults> = {};
  if (patch.autoCompact !== undefined) {
    clamped.autoCompact = patch.autoCompact;
  }
  if (patch.autoCompactThresholdPct !== undefined) {
    clamped.autoCompactThresholdPct = clampAutoCompactThresholdPct(patch.autoCompactThresholdPct);
  }
  if (patch.autoCompactIdleMinutes !== undefined) {
    clamped.autoCompactIdleMinutes = clampAutoCompactIdleMinutes(patch.autoCompactIdleMinutes);
  }
  if (patch.autoCompactIdleMinPct !== undefined) {
    clamped.autoCompactIdleMinPct = clampAutoCompactIdleMinPct(patch.autoCompactIdleMinPct);
  }

  if (isTopicSession(context, chatId)) {
    await context.state.setTopicDefaults(chatId, clamped);
    if (context.state.session(chatId)?.settings) {
      await updateSessionSettings(context, chatId, {
        autoCompact: undefined,
        autoCompactThresholdPct: undefined,
        autoCompactIdleMinutes: undefined,
        autoCompactIdleMinPct: undefined,
      });
    }
    return settingsFor(context, chatId);
  }

  return updateSessionSettings(context, chatId, clamped);
}

export function autoCompactStatusHtml(context: AppContext, chatId: ChatId): string {
  const { settings, sources } = resolveSettingsWithSources(context, chatId);
  const session = context.state.session(chatId);
  const enabled = Boolean(settings.autoCompact);
  const threshold = settings.autoCompactThresholdPct ?? DEFAULT_AUTO_COMPACT_THRESHOLD_PCT;
  const idleMin = settings.autoCompactIdleMinutes ?? DEFAULT_AUTO_COMPACT_IDLE_MINUTES;
  const idleMinPct = settings.autoCompactIdleMinPct ?? DEFAULT_AUTO_COMPACT_IDLE_MIN_PCT;
  const lastCompact = session?.lastAutoCompactedAt ? formatRelativeTime(session.lastAutoCompactedAt) : "never";
  const failures = session?.consecutiveAutoCompactFailures ?? 0;

  const lines = [
    `🗜️ <b>Silent Auto-Compact</b>\n`,
    `• <b>Status:</b> <code>${enabled ? "enabled" : "disabled"}</code> (${sources.autoCompact})`,
    `• <b>Active threshold:</b> <code>${threshold}%</code>`,
    `• <b>Idle trigger:</b> <code>${idleMin > 0 ? `${idleMin}m (min ${idleMinPct}%)` : "disabled"}</code>`,
    `• <b>Last auto-compact:</b> <code>${escapeHtml(lastCompact)}</code>`,
  ];
  if (failures > 0) {
    lines.push(`• <b>Consecutive failures:</b> <code>${failures}</code>`);
  }
  lines.push(
    "",
    "<i>Usage:</i> <code>/autocompact on [pct] [idle_min]</code> or <code>/autocompact off</code>"
  );
  return lines.join("\n");
}
