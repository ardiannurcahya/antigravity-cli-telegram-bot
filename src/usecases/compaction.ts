import type { AppContext } from "../context.js";
import type { QueueJob } from "../queue.js";
import type { AgyResult, ChatId, SessionSettings, SessionState, StreamEvent } from "../types.js";
import { settingsFor } from "../domain/settings.js";
import { formatTokenCount } from "../domain/usage-math.js";
import { formatStepUpdate, runAgy } from "../agy-runner.js";
import { cleanupSessionTempFiles } from "./session-cleanup.js";
import { createMainKeyboard } from "../keyboards.js";
import { reply, replyWithHtml, replyWithFormattedResponse } from "../ui/reply.js";
import { escapeHtml } from "../telegram.js";
import { getActiveModels } from "../models.js";
import { refreshActiveMenu } from "../ui/screens.js";

function createCompactionProgressReporter(
  context: AppContext,
  chatId: ChatId,
  progressMessage: { message_id: number } | null
) {
  let isEditing = false;
  let lastEditAt = 0;
  let timer: NodeJS.Timeout | null = null;
  let currentStageText = "";
  let currentDetail = "";
  let startedAt = Date.now();
  let stopped = false;

  const flush = async () => {
    if (!progressMessage || stopped) return;
    const now = Date.now();
    if (now - lastEditAt < 4000) {
      if (!timer && !stopped) {
        timer = setTimeout(() => {
          timer = null;
          void flush();
        }, Math.max(500, 4000 - (now - lastEditAt)));
      }
      return;
    }
    if (isEditing) return;
    isEditing = true;
    lastEditAt = now;
    const elapsed = Math.floor((now - startedAt) / 1000);
    const detail = currentDetail ? ` · ${escapeHtml(currentDetail)}` : "";
    const text = `${currentStageText} (${elapsed}s${detail})`;
    try {
      await context.telegram.editMessageText(chatId, progressMessage.message_id, text, undefined, "HTML");
    } catch {
      // Ignore transient errors or rate limits
    } finally {
      isEditing = false;
    }
  };

  const ticker = setInterval(() => {
    void flush();
  }, 2500);

  return {
    setStage(stageText: string, detail = "") {
      currentStageText = stageText;
      currentDetail = detail;
      startedAt = Date.now();
      void flush();
    },
    setDetail(detail: string) {
      currentDetail = detail;
      void flush();
    },
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      clearInterval(ticker);
    },
  };
}

export interface CompactionSummary {
  activeGoal: string;
  bulletPoints: string[];
}

export function extractCompactionSummary(snapshotText: string): CompactionSummary {
  const lines = snapshotText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let activeGoal = "";
  const bulletPoints: string[] = [];

  for (const line of lines) {
    const cleanLine = line.replace(/^[#*-\s]+/, "").trim();
    const goalMatch = cleanLine.match(/^(?:Active goal|Goal|Objectif(?: principal)?|Objective)\s*:\s*(.+)$/i);
    if (goalMatch && !activeGoal) {
      activeGoal = goalMatch[1].trim();
      continue;
    }
    if (/^[•*-\d.]\s+/.test(line) || /^(?:Status|Next|Décisions|Prochaines étapes|Modified)\s*:/i.test(cleanLine)) {
      bulletPoints.push(cleanLine.replace(/^[•*-\s]+/, ""));
    }
  }

  if (!activeGoal) {
    const nonPreamble = lines.find((l) => !/^(?:voici|here is|je vais|synthèse)/i.test(l.replace(/^[#*-\s]+/, "")));
    activeGoal = (nonPreamble || lines[0] || "Compacted Task").replace(/^[#*-\s]+/, "").slice(0, 80).trim();
  }

  return {
    activeGoal,
    bulletPoints: bulletPoints.slice(0, 3),
  };
}

export const AUTO_COMPACT_FAILURE_ALERT_THRESHOLD = 3;
export const AUTO_COMPACT_FAILURE_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

async function recordSilentCompactionFailure(
  context: AppContext,
  job: QueueJob,
  originalSession: SessionState,
  settings: SessionSettings,
  reason: string
): Promise<void> {
  const now = Date.now();
  const nextFailures = (originalSession.consecutiveAutoCompactFailures ?? 0) + 1;
  const lastNotifiedAt = originalSession.autoCompactFailureNotifiedAt;
  const shouldNotify =
    nextFailures >= AUTO_COMPACT_FAILURE_ALERT_THRESHOLD &&
    (!lastNotifiedAt || now - lastNotifiedAt >= AUTO_COMPACT_FAILURE_ALERT_COOLDOWN_MS);

  await context.state.setSession(job.chatId, {
    ...originalSession,
    lastAutoCompactFailedAt: now,
    consecutiveAutoCompactFailures: nextFailures,
    autoCompactFailureNotifiedAt: shouldNotify ? now : lastNotifiedAt,
  });

  console.warn(
    `[AutoCompact] Compaction failed for chat=${String(job.chatId)} trigger=${job.autoCompactTrigger || "threshold"} consecutiveFailures=${nextFailures}: ${reason}`
  );

  if (shouldNotify) {
    await reply(
      context,
      job.chatId,
      "⚠️ Auto-compaction failed 3 times in a row (session kept intact). You can run /compact manually or check server logs.",
      createMainKeyboard(settings)
    ).catch(() => undefined);
  }
}

/**
 * Executes orchestrator-level 3-phase context compaction:
 * 1. Handover Snapshot Synthesis (in-session extraction)
 * 2. Automated Clean Reset (preserves workspace & settings, resets context to 0)
 * 3. Seamless Re-hydration (seeds new conversation turn with the handover note)
 */
export async function runCompactionJob(
  context: AppContext,
  job: QueueJob,
  controller: AbortController,
  isCancelled: () => boolean
): Promise<boolean> {
  const isSilent = Boolean(job.silent);
  const session = context.state.session(job.chatId);
  if (!session?.conversationId) {
    if (!isSilent) {
      await reply(
        context,
        job.chatId,
        "No active AGY conversation to compact. Start or resume a conversation first.",
        createMainKeyboard(settingsFor(context, job.chatId))
      );
    }
    return false;
  }

  const originalSession = {
    ...session,
    settings: { ...session.settings },
  };

  let progressMessage: { message_id: number } | null = null;
  let reporter: ReturnType<typeof createCompactionProgressReporter> | null = null;
  const settings = settingsFor(context, job.chatId);
  const effectiveWorkspace = settings.workspace || context.config.agy.workspace;
  const effectiveAgyConfig = effectiveWorkspace === context.config.agy.workspace
    ? context.config.agy
    : { ...context.config.agy, workspace: effectiveWorkspace };

  try {
    if (!isSilent) {
      await context.telegram.sendChatAction(job.chatId);
      progressMessage = await context.telegram.sendMessage(
        job.chatId,
        "⏳ <b>Compacting context:</b> generating task snapshot...",
        undefined,
        "HTML"
      );
      reporter = createCompactionProgressReporter(context, job.chatId, progressMessage);
      reporter.setStage("⏳ <b>Compacting context:</b> generating task snapshot...");
    }

    // Phase 1: Handover Snapshot Synthesis
    const focusArea = job.prompt?.trim();
    const synthesisPrompt = [
      "Synthesize our active task state for a handover snapshot in strictly concise bullet points.",
      "Do NOT include any conversational intro, greetings, or conclusions.",
      focusArea ? `Focus area requested: ${focusArea}` : "",
      "",
      "Format exactly as follows:",
      "Goal: <One clear sentence stating the primary objective or active domain>",
      "• Status: <1-2 concise bullet points on what was accomplished, key decisions, and open threads>",
      "• Next: <1-2 concise bullet points on pending follow-ups and next steps>",
      "",
      "Discard historical intermediate tool outputs and debugging logs.",
    ].filter(Boolean).join("\n");

    let snapshotResult: AgyResult;
    try {
      snapshotResult = await runAgy(
        effectiveAgyConfig,
        synthesisPrompt,
        session.conversationId,
        {
          ...settings,
          signal: controller.signal,
          onEvent: (event: StreamEvent) => {
            const step = event.step_update as Record<string, unknown> | undefined;
            const update = formatStepUpdate(step);
            if (update) reporter?.setDetail(update);
          },
        }
      );
    } catch (error) {
      reporter?.stop();
      if (isCancelled() || controller.signal.aborted) {
        await context.state.setSession(job.chatId, originalSession);
        if (progressMessage) await context.telegram.deleteMessage(job.chatId, progressMessage.message_id).catch(() => undefined);
        return false;
      }
      const errorMsg = (error as Error).message;
      if (isSilent) {
        await recordSilentCompactionFailure(context, job, originalSession, settings, errorMsg);
        return false;
      }
      // Fail-safe abort: preserve existing session intact
      if (progressMessage) {
        await context.telegram.editMessageText(
          job.chatId,
          progressMessage.message_id,
          `⚠️ <b>Compaction aborted:</b> failed to generate task snapshot (${escapeHtml(errorMsg)}).\nCurrent session preserved intact.`,
          undefined,
          "HTML"
        ).catch(() => undefined);
      } else {
        await replyWithHtml(
          context,
          job.chatId,
          `⚠️ <b>Compaction aborted:</b> failed to generate task snapshot (${escapeHtml(errorMsg)}).\nCurrent session preserved intact.`,
          createMainKeyboard(settings)
        );
      }
      return false;
    }

    if (isCancelled() || controller.signal.aborted) {
      reporter?.stop();
      await context.state.setSession(job.chatId, originalSession);
      if (progressMessage) await context.telegram.deleteMessage(job.chatId, progressMessage.message_id).catch(() => undefined);
      return false;
    }

    const snapshotText = snapshotResult.text?.trim();
    if (!snapshotText) {
      reporter?.stop();
      if (isSilent) {
        await recordSilentCompactionFailure(context, job, originalSession, settings, "model returned an empty snapshot");
        return false;
      }
      if (progressMessage) {
        await context.telegram.editMessageText(
          job.chatId,
          progressMessage.message_id,
          "⚠️ <b>Compaction aborted:</b> model returned an empty snapshot.\nCurrent session preserved intact.",
          undefined,
          "HTML"
        ).catch(() => undefined);
      }
      return false;
    }

    const beforeTokens = session.contextTokens
      || (snapshotResult.usage?.input_tokens ? formatTokenCount(snapshotResult.usage.input_tokens) : null)
      || (session.lastRun?.usage?.total_tokens ? formatTokenCount(session.lastRun.usage.total_tokens) : null);

    // Phase 2: Automated Clean Reset preparation
    reporter?.setStage("🔄 <b>Compacting context:</b> preparing clean session reset...");
    const preservedSessionSettings = {
      ...session.settings,
      continueSession: false,
      newProject: false,
    };
    const rehydrationRunSettings = {
      ...settings,
      continueSession: false,
      newProject: false,
    };

    // Phase 3: Seamless Re-hydration
    reporter?.setStage("⚡ <b>Compacting context:</b> re-hydrating new session...");

    const rehydrationPrompt = [
      "Resuming task from handover snapshot:",
      "",
      snapshotText,
      "",
      "Acknowledge the restored context concisely in 1-2 sentences with the active objective and indicate that you are ready for the user's next instruction.",
      "Do not include any token metrics, context size estimates, or performance statistics in your response.",
      "Do not invoke tools or start executing actions until requested.",
    ].join("\n");

    let rehydrationResult: AgyResult;
    try {
      rehydrationResult = await runAgy(
        effectiveAgyConfig,
        rehydrationPrompt,
        null,
        {
          ...rehydrationRunSettings,
          signal: controller.signal,
          onEvent: (event: StreamEvent) => {
            const step = event.step_update as Record<string, unknown> | undefined;
            const update = formatStepUpdate(step);
            if (update) reporter?.setDetail(update);
          },
        }
      );
    } catch (error) {
      reporter?.stop();
      if (isCancelled() || controller.signal.aborted) {
        await context.state.setSession(job.chatId, originalSession);
        if (progressMessage) await context.telegram.deleteMessage(job.chatId, progressMessage.message_id).catch(() => undefined);
        return false;
      }
      const errorMsg = (error as Error).message;
      if (isSilent) {
        await recordSilentCompactionFailure(context, job, originalSession, settings, errorMsg);
        return false;
      }
      // Rollback to original session in case of re-hydration failure
      await context.state.setSession(job.chatId, originalSession);
      if (progressMessage) {
        await context.telegram.editMessageText(
          job.chatId,
          progressMessage.message_id,
          `⚠️ <b>Compaction aborted:</b> re-hydration failed (${escapeHtml(errorMsg)}).\nOriginal session preserved intact.`,
          undefined,
          "HTML"
        ).catch(() => undefined);
      }
      if (snapshotText) {
        await replyWithFormattedResponse(
          context,
          job.chatId,
          `📋 **Handover snapshot note:**\n\n${snapshotText}`
        ).catch(() => undefined);
      }
      return false;
    }

    reporter?.stop();

    if (isCancelled() || controller.signal.aborted) {
      // Restore original session when cancelled
      await context.state.setSession(job.chatId, originalSession);
      if (progressMessage) await context.telegram.deleteMessage(job.chatId, progressMessage.message_id).catch(() => undefined);
      return false;
    }

    const newConvId = rehydrationResult.conversationId;
    if (!newConvId) {
      if (isSilent) {
        await recordSilentCompactionFailure(
          context,
          job,
          originalSession,
          settings,
          "re-hydration did not return a valid conversation ID"
        );
        return false;
      }
      // Abort and rollback if no conversation ID was generated
      await context.state.setSession(job.chatId, originalSession);
      if (progressMessage) {
        await context.telegram.editMessageText(
          job.chatId,
          progressMessage.message_id,
          "⚠️ <b>Compaction aborted:</b> re-hydration did not return a valid conversation ID.\nOriginal session preserved intact.",
          undefined,
          "HTML"
        ).catch(() => undefined);
      }
      return false;
    }

    const summary = extractCompactionSummary(snapshotText);
    const initialTitle = summary.activeGoal;

    const lastRun = {
      model: rehydrationResult.model || settings.model || null,
      usage: rehydrationResult.usage,
      durationMs: rehydrationResult.durationMs,
      numTurns: rehydrationResult.numTurns,
      toolCalls: rehydrationResult.toolCalls,
      status: rehydrationResult.status || "SUCCESS",
      completedAt: new Date().toISOString(),
    };

    const afterTokensCount = rehydrationResult.activeInputTokens ?? rehydrationResult.usage?.input_tokens ?? rehydrationResult.usage?.total_tokens;
    const afterTokensStr = formatTokenCount(afterTokensCount);
    const maxTokens = getActiveModels().find((m) => m.id === (rehydrationResult.model || settings.model))?.maxContextWindow || 1_000_000;
    const newPercentage = afterTokensCount ? Math.min(100, Math.round((afterTokensCount / maxTokens) * 100)) : undefined;

    // Atomic commit: reset previous session artifacts and activate new conversation
    const previousMenuMessageId = session.lastMenuMessageId;
    const previousMenuScreen = session.activeMenuScreen;
    await cleanupSessionTempFiles(context.config.tempDir, job.chatId);
    await context.state.resetSession(job.chatId, false);
    await context.state.setSession(job.chatId, {
      conversationId: newConvId,
      conversationTitle: initialTitle,
      conversationStepCount: rehydrationResult.numTurns || 1,
      conversationLastModifiedAt: Date.now(),
      settings: preservedSessionSettings,
      lastRun,
      usageTotals: rehydrationResult.usage,
      contextTokens: afterTokensStr || undefined,
      contextPercentage: newPercentage,
      lastMenuMessageId: previousMenuMessageId,
      activeMenuScreen: previousMenuScreen,
      lastAutoCompactedAt: Date.now(),
      lastAutoCompactConvId: newConvId,
      lastAutoCompactFailedAt: undefined,
      turnsSinceLastAutoCompact: 0,
      consecutiveAutoCompactFailures: 0,
      autoCompactFailureNotifiedAt: undefined,
      updatedAt: new Date().toISOString(),
    });
    await refreshActiveMenu(context, job.chatId);

    context.convDb.upsertConversation({
      conversation_id: newConvId,
      preview: initialTitle,
      title: initialTitle,
      step_count: rehydrationResult.numTurns || 1,
      last_modified_time: Date.now(),
      project_id: settings.project || "default-cli-project",
      workspace_uris: `["file://${effectiveWorkspace}"]`,
    });

    if (isSilent) {
      console.info(
        `[AutoCompact] Compacted chat=${String(job.chatId)} trigger=${job.autoCompactTrigger || "threshold"} newConvId=${newConvId}`
      );
      return true;
    }

    const reductionText = beforeTokens && afterTokensStr ? `from ~${beforeTokens} to ${afterTokensStr} tokens` : "";
    const bulletSection = summary.bulletPoints.map((b) => `• <i>${escapeHtml(b)}</i>`).join("\n");
    const header = [
      "🗜️ <b>Context compacted successfully</b>",
      reductionText ? `Reduced ${reductionText}` : "",
      "",
      `📌 <b>Active goal:</b> <i>${escapeHtml(initialTitle)}</i>`,
      bulletSection || "",
      "",
      "➜ Fresh session initialized with full model attention.",
    ].filter(Boolean).join("\n");

    let delivered = false;
    if (progressMessage) {
      try {
        await context.telegram.editMessageText(
          job.chatId,
          progressMessage.message_id,
          header,
          undefined,
          "HTML"
        );
        delivered = true;
      } catch (error) {
        // Ignore "message is not modified" to avoid sending a duplicate summary message.
        const msg = error instanceof Error ? error.message : String(error);
        if (/message is not modified/i.test(msg)) {
          delivered = true;
        }
        // Otherwise fall back to sending a new message if the progress message can no longer be edited.
      }
    }
    // Avoid sending ackText separately to keep the chat history clean and prevent visual clutter.
    // The progress message is edited in place with the summary header (active goal and token reduction).
    if (!isSilent && !delivered) {
      await replyWithHtml(
        context,
        job.chatId,
        header,
        createMainKeyboard(settingsFor(context, job.chatId))
      ).catch(() => undefined);
    }
    return true;
  } catch (error) {
    if (isCancelled() || controller.signal.aborted) {
      await context.state.setSession(job.chatId, originalSession);
      if (progressMessage) await context.telegram.deleteMessage(job.chatId, progressMessage.message_id).catch(() => undefined);
      return false;
    }
    const errorMsg = (error as Error).message;
    if (isSilent) {
      await recordSilentCompactionFailure(context, job, originalSession, settings, errorMsg);
      return false;
    }
    await context.state.setSession(job.chatId, originalSession);
    if (progressMessage) {
      await context.telegram.editMessageText(
        job.chatId,
        progressMessage.message_id,
        `⚠️ <b>Compaction error:</b> ${escapeHtml(errorMsg)}\nOriginal session preserved intact.`,
        undefined,
        "HTML"
      ).catch(() => undefined);
    }
    return false;
  } finally {
    reporter?.stop();
  }
}
