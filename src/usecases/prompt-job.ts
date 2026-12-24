import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AppContext } from "../context.js";
import { controllerKey } from "../context.js";
import { createMainKeyboard } from "../keyboards.js";
import { getModelMaxContext, modelLabel } from "../models.js";
import { formatModelDisplay, isOrchestratorModel } from "../domain/orchestrator.js";
import type { QueueJob } from "../queue.js";
import { escapeHtml, findReferencedMediaFiles, formatTelegramHtml } from "../telegram.js";
import { formatStepUpdate, runAgy } from "../agy-runner.js";
import { getUsageQuota, parseContext, parseContextMetrics, parseCredits, parseUsageQuota, parseTokenValue, runPtyCommand } from "../pty-runner.js";
import { settingsFor } from "../domain/settings.js";
import { addUsage, formatTokenCount, resolveSessionContextMetrics } from "../domain/usage-math.js";
import { buildTelemetryQuoteBlock } from "../domain/telemetry.js";
import { formatThreadContextSection } from "../domain/quota-report.js";
import { reply, replyWithFormattedResponse, replyWithHtml, type SentMessage } from "../ui/reply.js";
import { usageText } from "../ui/messages.js";
import { contextActionsKeyboard, usageActionsKeyboard } from "../ui/inline-keyboards.js";
import { refreshActiveMenu } from "../ui/screens.js";
import { runCompactionJob } from "./compaction.js";
import { maybeEnqueueAutoCompact } from "./auto-compact.js";
import { runBtwJob } from "./btw-command.js";
import { clearSentImagePaths, detectAndSendGeneratedImages } from "./image-detection.js";
import { parseChatTarget } from "../telegram/client.js";
import { createTtsService } from "../tts/tts-service.js";
import { defaultSubagentPoller } from "./subagent-poller.js";
import { generateTopicShortName, resolveEffectiveForumThreadId } from "../domain/topic-namer.js";
import type { StreamEvent } from "../types.js";

const inFlightTopicRenames = new Set<string>();

type PtyReportKind = "usage" | "credits" | "context";

interface PtyReportSpec {
  ptyCommand: "/usage" | "/credits" | "/context";
  startingMessage: string;
  doneMessage: string;
  errorPrefix: string;
  format: (rawOutput: string) => string;
  conversationId?: (session: { conversationId?: string } | null) => string | undefined;
  missingConversationMessage?: string;
}

const PTY_REPORTS: Record<PtyReportKind, PtyReportSpec> = {
  usage: {
    ptyCommand: "/usage",
    startingMessage: "Checking AGY models & quota...",
    doneMessage: "Quota check complete.",
    errorPrefix: "Could not read AGY quota:",
    format: parseUsageQuota,
  },
  credits: {
    ptyCommand: "/credits",
    startingMessage: "Checking AGY credits via PTY...",
    doneMessage: "Credits check complete.",
    errorPrefix: "Could not read AGY credits:",
    format: parseCredits,
  },
  context: {
    ptyCommand: "/context",
    startingMessage: "Reading Active Context from the current AGY conversation via PTY...",
    doneMessage: "Active Context check complete.",
    errorPrefix: "Could not read Active Context:",
    format: parseContext,
    conversationId: (session) => session?.conversationId,
    missingConversationMessage: "No active AGY conversation. Resume or start a conversation first.",
  },
};

async function runPtyReportJob(context: AppContext, job: QueueJob & { kind: PtyReportKind }, controller: AbortController, isCancelled: () => boolean): Promise<void> {
  const spec = PTY_REPORTS[job.kind];
  let progressMessage: { message_id: number } | null = null;
  try {
    const session = context.state.session(job.chatId);
    if (spec.missingConversationMessage && !spec.conversationId?.(session)) {
      await reply(context, job.chatId, spec.missingConversationMessage, createMainKeyboard(settingsFor(context, job.chatId)));
      return;
    }
    await context.telegram.sendChatAction(job.chatId);
    progressMessage = await context.telegram.sendMessage(job.chatId, spec.startingMessage);
    const settings = settingsFor(context, job.chatId);
    const effectiveWorkspace = settings.workspace || context.config.agy.workspace;
    const effectiveAgyConfig = effectiveWorkspace === context.config.agy.workspace
      ? context.config.agy
      : { ...context.config.agy, workspace: effectiveWorkspace };
    let formatted: string;
    if (job.kind === "usage") {
      formatted = await getUsageQuota(effectiveAgyConfig, {
        timeoutMs: 15_000,
        signal: controller.signal,
      });
      if (isCancelled()) return;
      const threadContext = formatThreadContextSection(session, settings.model);
      if (threadContext) {
        formatted = `${formatted}\n\n${threadContext}`;
      }
    } else {
      const output = await runPtyCommand(effectiveAgyConfig, spec.ptyCommand, {
        conversationId: spec.conversationId?.(session),
        timeoutMs: 15_000,
        signal: controller.signal,
      });
      if (isCancelled()) return;
      formatted = spec.format(output);
      if (job.kind === "context") {
        const metrics = parseContextMetrics(output);
        if (metrics.tokens) {
          await context.state.setSession(job.chatId, {
            contextTokens: metrics.tokens,
            contextPercentage: metrics.percentage,
          });
          await refreshActiveMenu(context, job.chatId);
        }
      }
    }
    if (progressMessage) await context.telegram.editMessageText(job.chatId, progressMessage.message_id, spec.doneMessage).catch(() => undefined);
    const replyMarkup = job.kind === "context"
      ? contextActionsKeyboard(Boolean(settingsFor(context, job.chatId).autoCompact))
      : job.kind === "usage"
        ? usageActionsKeyboard(Boolean(session?.conversationId))
        : createMainKeyboard(settingsFor(context, job.chatId));
    await replyWithHtml(context, job.chatId, formatted, replyMarkup);
  } catch (error) {
    if (!isCancelled()) {
      const errorMsg = (error as Error).message;
      if (progressMessage) await context.telegram.editMessageText(job.chatId, progressMessage.message_id, `${spec.errorPrefix} ${errorMsg}`).catch(() => undefined);
      await reply(context, job.chatId, `${spec.errorPrefix} ${errorMsg}`, createMainKeyboard(settingsFor(context, job.chatId)));
    }
  }
}

export async function runPromptJob(context: AppContext, job: QueueJob, isCancelled: () => boolean): Promise<void> {
  if (job.kind === "cron") {
    if (job.cronExecute) {
      await job.cronExecute(isCancelled);
    }
    return;
  }

  const controller = new AbortController();
  context.controllers.set(controllerKey("prompt", job.chatId), controller);
  let progressMessage: { message_id: number } | null = null;

  if (job.kind === "compact") {
    try {
      const compacted = await runCompactionJob(context, job, controller, isCancelled);
      if (compacted && (job.followUp === "usage" || job.followUp === "context") && !isCancelled() && !controller.signal.aborted) {
        await runPtyReportJob(context, { ...job, kind: job.followUp, followUp: undefined }, controller, isCancelled);
      }
    } finally {
      context.controllers.delete(controllerKey("prompt", job.chatId));
    }
    return;
  }

  if (job.kind === "btw") {
    await runBtwJob(context, job, controller, isCancelled);
    context.controllers.delete(controllerKey("prompt", job.chatId));
    return;
  }

  if (job.kind === "usage" || job.kind === "credits" || job.kind === "context") {
    await runPtyReportJob(context, job as QueueJob & { kind: PtyReportKind }, controller, isCancelled);
    context.controllers.delete(controllerKey("prompt", job.chatId));
    return;
  }

  let lastProgressAt = 0;
  let responseDraft = "";
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let typingInterval: NodeJS.Timeout | null = null;
  let isEditing = false;
  let pendingEditContent: string | null = null;
  let disableProgressEdits = false;
  let progressTimeout: NodeJS.Timeout | null = null;
  let wsNotice = "";
  let postTurnAutoCompactArgs: {
    chatId: typeof job.chatId;
    contextPercentage?: number;
    isSubagentWaiting: boolean;
  } | null = null;
  try {
    await context.telegram.sendChatAction(job.chatId);
    typingInterval = setInterval(() => {
      context.telegram.sendChatAction(job.chatId).catch(() => undefined);
    }, 4000);
    const session = context.state.session(job.chatId);
    const settings = settingsFor(context, job.chatId);
    const telemetryMode = settings.telemetryPostPrompt || context.config.telegram.telemetryPostPrompt || "message";
    const verbose = settings.verbose || "detailed";
    const isCustomWorkspace = Boolean(settings.workspace);
    wsNotice = isCustomWorkspace ? `📁 <b>Workspace:</b> <code>${escapeHtml(settings.workspace!)}</code>\n` : "";
    const shouldCreateProgressBubble = verbose !== "silent" || telemetryMode === "progress";
    if (shouldCreateProgressBubble) {
      progressMessage = await context.telegram.sendMessage(
        job.chatId,
        `${wsNotice}⏳ AGY is starting... (${formatModelDisplay(settings)})`,
        undefined,
        "HTML"
      );
      void context.telegram.sendChatAction(job.chatId).catch(() => undefined);
    }
    const startedAt = Date.now();
    const recentSteps: string[] = [];

    const flushProgress = async (): Promise<void> => {
      if (isEditing || !progressMessage || disableProgressEdits || !pendingEditContent) return;
      if (Date.now() - lastProgressAt < 4500) {
        if (!progressTimeout && !disableProgressEdits) {
          const delay = Math.max(500, 4500 - (Date.now() - lastProgressAt));
          progressTimeout = setTimeout(() => {
            progressTimeout = null;
            void flushProgress();
          }, delay);
        }
        return;
      }

      const content = pendingEditContent;
      pendingEditContent = null;
      isEditing = true;
      lastProgressAt = Date.now();

      try {
        await context.telegram.editMessageText(job.chatId, progressMessage.message_id, content, undefined, "HTML");
      } catch (err) {
        if (err instanceof Error && (err.message.includes("429") || err.message.includes("Too Many Requests") || err.message.includes("Bad Request"))) {
          disableProgressEdits = true;
        }
      } finally {
        isEditing = false;
        if (pendingEditContent && !disableProgressEdits && !progressTimeout) {
          progressTimeout = setTimeout(() => {
            progressTimeout = null;
            void flushProgress();
          }, 4500);
        }
      }
    };

    const updateProgress = (stepDesc: string | null): void => {
      if (!progressMessage || disableProgressEdits) return;
      if (stepDesc && !recentSteps.includes(stepDesc)) {
        recentSteps.push(stepDesc);
        if (recentSteps.length > 4) recentSteps.shift();
      }

      const verbose = settings.verbose || "detailed";
      if (verbose === "silent") return;

      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0);

      if (verbose === "compact") {
        const latestStep = recentSteps.length > 0 ? recentSteps[recentSteps.length - 1] : "";
        const compactStatus = latestStep ? ` · ${latestStep}` : "";
        pendingEditContent = `${wsNotice}⏳ AGY is working... (${elapsed}s · ${formatModelDisplay(settings)}${compactStatus})`;
        void flushProgress();
        return;
      }

      const stepsDisplay = recentSteps.map((s, idx) => {
        const isLatest = idx === recentSteps.length - 1;
        return `${isLatest ? "➜" : "✓"} ${s}`;
      });
      let body: string;
      if (stepsDisplay.length) {
        body = `\n\n${stepsDisplay.join("\n")}`;
      } else if (hasInitialized) {
        body = "\n\n🤔 Thinking / connecting model...";
      } else if (Number(elapsed) >= 3) {
        body = "\n\n⚡ Loading skills & context...";
      } else {
        body = "\n\n🚀 Starting AGY session...";
      }
      pendingEditContent = `${wsNotice}⏳ AGY is working... (${elapsed}s · ${formatModelDisplay(settings)})${body}`;

      void flushProgress();
    };

    let hasInitialized = false;
    let lastEventReceivedAt = Date.now();
    let progressTicker: NodeJS.Timeout | undefined;
    if (progressMessage) {
      heartbeatTimer = setInterval(() => {
        if (isCancelled() || controller.signal.aborted) return;
        const idleSec = Math.floor((Date.now() - lastEventReceivedAt) / 1000);
        if (idleSec >= 3) {
          updateProgress(null);
        }
      }, 2500);

      progressTicker = setInterval(() => {
        updateProgress(null);
      }, 2500);
    }

    const effectiveWorkspace = settings.workspace || context.config.agy.workspace;
    const effectiveAgyConfig = effectiveWorkspace === context.config.agy.workspace
      ? context.config.agy
      : { ...context.config.agy, workspace: effectiveWorkspace };

    let result;
    try {
      await context.state.setInFlight(job.chatId, {
        prompt: job.prompt,
        kind: job.kind,
        imagePath: job.imagePath,
        imagePaths: job.imagePaths,
        documentPath: job.documentPath,
        documentPaths: job.documentPaths,
        documentName: job.documentName,
        mediaPath: job.mediaPath,
        mediaPaths: job.mediaPaths,
        mediaType: job.mediaType,
        startedAt: Date.now(),
      });
      result = await runAgy(effectiveAgyConfig, job.prompt || "", session?.conversationId || null, {
        ...settings,
        signal: controller.signal,
        imagePath: job.imagePath,
        imagePaths: job.imagePaths,
        documentPath: job.documentPath,
        documentPaths: job.documentPaths,
        documentName: job.documentName,
        mediaPath: job.mediaPath,
        mediaPaths: job.mediaPaths,
        mediaType: job.mediaType,
        onEvent: (event: StreamEvent) => {
          lastEventReceivedAt = Date.now();
          if (event.event === "init") {
            hasInitialized = true;
            updateProgress(null);
            return;
          }
          const step = event.step_update as Record<string, unknown> | undefined;
          const update = formatStepUpdate(step);
          updateProgress(update);
        },
      });
    } finally {
      disableProgressEdits = true;
      pendingEditContent = null;
      if (progressTimeout) {
        clearTimeout(progressTimeout);
        progressTimeout = null;
      }
      if (progressTicker) clearInterval(progressTicker);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      await context.state.clearInFlight(job.chatId);
    }
    if (isCancelled() || controller.signal.aborted) {
      if (progressMessage) await context.telegram.deleteMessage(job.chatId, progressMessage.message_id).catch(() => undefined);
      return;
    }
    const latestSession = context.state.session(job.chatId);
    const lastRun = { model: result.model || settings.model, usage: result.usage, durationMs: result.durationMs, numTurns: result.numTurns, toolCalls: result.toolCalls, status: result.status || "SUCCESS", completedAt: new Date().toISOString() };
    const effectiveConvId = result.conversationId || session?.conversationId;
    const effectivePromptForTitle = (job.prompt || "")
      .replace(/^\[(?:Quoted|Replied) message \/ context\]:[\s\S]*?(?:\n\n|$)/, "")
      .trim();
    const fallbackPromptForTitle = job.prompt ? job.prompt.replace(/\s+/g, " ").slice(0, 60).trim() : "";
    const cleanPromptForTitle = effectivePromptForTitle ? effectivePromptForTitle.replace(/\s+/g, " ").slice(0, 60).trim() : fallbackPromptForTitle;
    const initialTitle = cleanPromptForTitle || "Conversation";
    const convTitle = latestSession?.conversationTitle || initialTitle;
    const stepCount = (latestSession?.conversationStepCount || 0) + (result.numTurns || 1);
    const localPromptTokens = (result.usage?.cache_read_tokens ?? 0) + (result.usage?.input_tokens ?? 0);
    const initialActiveTokens = localPromptTokens > 0
      ? localPromptTokens
      : (result.activeInputTokens ?? result.usage?.input_tokens ?? result.usage?.total_tokens);
    const formattedTokens = formatTokenCount(initialActiveTokens);
    const maxTokens = getModelMaxContext(result.model || settings.model || null);
    const initialContextPct = initialActiveTokens ? Math.min(100, Math.round((initialActiveTokens / maxTokens) * 100)) : undefined;

    const cumulativeUsage = addUsage(latestSession?.usageTotals, result.usage);

    await context.state.setSession(job.chatId, {
      ...(result.conversationId ? { conversationId: result.conversationId } : {}),
      conversationTitle: convTitle,
      conversationStepCount: stepCount,
      conversationLastModifiedAt: Date.now(),
      settings: latestSession?.settings || settings,
      lastRun,
      usageTotals: cumulativeUsage,
      turnsSinceLastAutoCompact: (latestSession?.turnsSinceLastAutoCompact ?? 0) + 1,
      ...(formattedTokens ? { contextTokens: formattedTokens, contextPercentage: initialContextPct } : {}),
      updatedAt: new Date().toISOString(),
    });

    await refreshActiveMenu(context, job.chatId);

    if (effectiveConvId) {
      context.convDb.upsertConversation({
        conversation_id: effectiveConvId,
        preview: convTitle,
        title: convTitle,
        step_count: stepCount,
        last_modified_time: Date.now(),
        project_id: settings.project || "default-cli-project",
        workspace_uris: `["file://${effectiveWorkspace}"]`,
      });
    }

    const isProgressDeleted = (telemetryMode === "inline" || telemetryMode === "message" || telemetryMode === "separate" || context.config.telegram.progressMode === "delete");

    let liveContextTokens: number | null = null;
    let liveMaxTokens: number = maxTokens;
    let livePercentage: number | undefined = undefined;
    let probeCompleted = false;

    const probeContext = async (): Promise<void> => {
      if (probeCompleted || !effectiveConvId || isCancelled() || controller.signal.aborted) return;
      probeCompleted = true;
      try {
        const output = await runPtyCommand(effectiveAgyConfig, "/context", {
          conversationId: effectiveConvId,
          timeoutMs: 4_000,
          signal: controller.signal,
        });
        const metrics = parseContextMetrics(output);
        if (metrics.tokens) {
          if (metrics.currentTokens != null) {
            liveContextTokens = metrics.currentTokens;
          }
          if (metrics.maxTokens != null) {
            liveMaxTokens = metrics.maxTokens;
          }
          if (typeof metrics.percentage === "number") {
            livePercentage = metrics.percentage;
          }
          await context.state.setSession(job.chatId, {
            contextTokens: metrics.tokens,
            contextPercentage: metrics.percentage,
          });
          await refreshActiveMenu(context, job.chatId);
        }
      } catch (err) {
        console.debug(`[Telemetry] Post-prompt context probe failed: ${(err as Error).message}`);
      }
    };

    const previousContextTokens = latestSession?.contextTokens ? parseTokenValue(latestSession.contextTokens) : null;

    const getResolvedActiveMetrics = (): { tokens: number | null; max: number; pct: number | undefined; growthTokens: number | null } => {
      let resolvedTokens: number | null = null;
      let resolvedMax = maxTokens;
      let resolvedPct: number | undefined = undefined;

      if (liveContextTokens != null) {
        resolvedTokens = liveContextTokens;
        resolvedMax = liveMaxTokens;
        resolvedPct = livePercentage;
      } else {
        const priorSessionTokens = latestSession?.contextTokens ? parseTokenValue(latestSession.contextTokens) : null;
        if (priorSessionTokens != null && priorSessionTokens > 0) {
          resolvedTokens = priorSessionTokens;
          resolvedMax = maxTokens;
          resolvedPct = maxTokens > 0
            ? Math.min(100, Math.round((priorSessionTokens / maxTokens) * 100))
            : latestSession?.contextPercentage;
        } else {
          const fallback = localPromptTokens > 0
            ? localPromptTokens
            : (result.activeInputTokens ?? result.usage?.input_tokens ?? result.usage?.total_tokens ?? null);
          const fallbackPct = fallback ? Math.min(100, Math.round((fallback / maxTokens) * 100)) : undefined;
          resolvedTokens = fallback;
          resolvedMax = maxTokens;
          resolvedPct = fallbackPct;
        }
      }

      const growthTokens = resolvedTokens != null
        ? (previousContextTokens != null && previousContextTokens > 0 ? resolvedTokens - previousContextTokens : resolvedTokens)
        : null;

      return { tokens: resolvedTokens, max: resolvedMax, pct: resolvedPct, growthTokens };
    };

    if (progressMessage) {
      if (isProgressDeleted) {
        await context.telegram.deleteMessage(job.chatId, progressMessage.message_id).catch(() => undefined);
      } else if (telemetryMode === "progress") {
        await probeContext();
        const resolved = getResolvedActiveMetrics();
        const telemetryBlock = buildTelemetryQuoteBlock({
          contextGrowthTokens: resolved.growthTokens,
          activeTokens: resolved.tokens,
          maxTokens: resolved.max,
          contextPercentage: resolved.pct,
          sessionUsageTotals: cumulativeUsage,
          sessionTurns: stepCount,
          inputTokens: result.usage?.input_tokens,
          cacheReadTokens: result.usage?.cache_read_tokens,
          thinkingTokens: result.usage?.thinking_tokens,
          outputTokens: result.usage?.output_tokens,
          toolCalls: result.toolCalls,
          durationMs: result.durationMs || (Date.now() - startedAt),
          sessionDurationMs: result.sessionDurationMs,
          model: result.model || settings.model || "",
        });
        const quoteHtml = formatTelegramHtml(telemetryBlock);
        await context.telegram.editMessageText(
          job.chatId,
          progressMessage.message_id,
          `${wsNotice}${quoteHtml}`,
          undefined,
          "HTML"
        ).catch(() => undefined);
      } else {
        const mode = context.config.telegram.progressMode || "full";
        const resolvedCompletedModel = result.model || settings.model;
        const completedModelDisplay = isOrchestratorModel(resolvedCompletedModel)
          ? formatModelDisplay({ ...settings, model: resolvedCompletedModel })
          : modelLabel(resolvedCompletedModel);
        if (mode === "compact") {
          const duration = ((result.durationMs || Date.now() - startedAt) / 1000).toFixed(1);
          const tokens = result.usage?.total_tokens ? ` · ${result.usage.total_tokens.toLocaleString()} tok` : "";
          await context.telegram.editMessageText(
            job.chatId,
            progressMessage.message_id,
            `${wsNotice}⚡ ${duration}s${tokens} · ${completedModelDisplay}`,
            undefined,
            "HTML"
          ).catch(() => undefined);
        } else {
          const duration = ((Date.now() - startedAt) / 1000).toFixed(1);
          const usageBlock = usageText(result.usage, result.model || settings.model);
          await context.telegram.editMessageText(
            job.chatId,
            progressMessage.message_id,
            `${wsNotice}AGY completed in ${duration}s.\nModel: ${completedModelDisplay}\n${usageBlock}`,
            undefined,
            "HTML"
          ).catch(() => undefined);
        }
      }
    }
    await detectAndSendGeneratedImages(context, job.chatId, result, effectiveConvId, startedAt);
    const allTurnText = [result.intermediateText, result.text].filter(Boolean).join("\n\n");
    const mediaFiles = await findReferencedMediaFiles(allTurnText, effectiveWorkspace);
    for (const mediaPath of mediaFiles) {
      const ext = path.extname(mediaPath).toLowerCase();
      const isPhoto = [".png", ".jpg", ".jpeg", ".webp"].includes(ext);
      try {
        if (isPhoto) {
          await context.telegram.sendPhoto(job.chatId, mediaPath);
        } else {
          await context.telegram.sendDocumentFile(job.chatId, mediaPath);
        }
      } catch (error) {
        console.error(`Failed to send media file ${mediaPath}: ${(error as Error).message}`);
      } finally {
        if (mediaPath.startsWith(os.tmpdir()) || mediaPath.startsWith("/tmp/")) {
          await fs.unlink(mediaPath).catch(() => undefined);
        }
      }
    }
    let formattedText = result.text;
    const intermediate = result.intermediateText?.trim();

    if (intermediate && verbose === "detailed") {
      const quoteBlock = intermediate
        .split(/\r?\n/)
        .map((l) => (l.trim() ? `**> ${l}` : "**>"))
        .join("\n");
      formattedText = `**> 🤖 Context & delegation:**\n${quoteBlock}\n\n${result.text}`;
    }

    if (result.subagentState?.isWaitingTurn) {
      const role = result.subagentState.subagentRole || result.subagentState.subagentName || "Subagent";
      const notice = `\n\n🤖 <b>Delegation in progress</b> (${role})\n<i>Analysis continues in the background. The final report will be delivered automatically here once complete.</i>`;
      formattedText = formattedText ? `${formattedText}${notice}` : notice.trim();
    }

    const responseBody = formattedText;

    const ttsMode = settings.ttsMode || context.config.tts?.mode || "off";
    const shouldSendVoice =
      ttsMode === "voice-only" ||
      ttsMode === "voice-and-text" ||
      (ttsMode === "auto" && Boolean(job.wasVoiceInput));

    const shouldSendText = ttsMode !== "voice-only" || !shouldSendVoice;

    if (shouldSendText) {
      const isSeparateTelemetry = (telemetryMode === "message" || telemetryMode === "separate") && Boolean(result.text);
      const isInlineTelemetry = telemetryMode === "inline" && Boolean(result.text);
      // Telegram rejects editMessageText on messages sent with a ReplyKeyboardMarkup.
      // The bottom keyboard has is_persistent: true, so omitting it keeps the message editable.
      const keyboardNeeded = !isSeparateTelemetry && !isInlineTelemetry;
      const sentMessages = await replyWithFormattedResponse(
        context,
        job.chatId,
        responseBody,
        keyboardNeeded ? createMainKeyboard(settingsFor(context, job.chatId)) : undefined
      );

      if (isSeparateTelemetry) {
        await probeContext();
        const resolved = getResolvedActiveMetrics();
        const telemetryBlock = buildTelemetryQuoteBlock({
          contextGrowthTokens: resolved.growthTokens,
          activeTokens: resolved.tokens,
          maxTokens: resolved.max,
          contextPercentage: resolved.pct,
          sessionUsageTotals: cumulativeUsage,
          sessionTurns: stepCount,
          inputTokens: result.usage?.input_tokens,
          cacheReadTokens: result.usage?.cache_read_tokens,
          thinkingTokens: result.usage?.thinking_tokens,
          outputTokens: result.usage?.output_tokens,
          toolCalls: result.toolCalls,
          durationMs: result.durationMs || (Date.now() - startedAt),
          sessionDurationMs: result.sessionDurationMs,
          model: result.model || settings.model || "",
        });
        await replyWithFormattedResponse(
          context,
          job.chatId,
          telemetryBlock,
          createMainKeyboard(settingsFor(context, job.chatId))
        );
      } else if (telemetryMode === "inline" && result.text && sentMessages.length > 0) {
        const lastMsg = sentMessages[sentMessages.length - 1];
        await probeContext();
        const resolved = getResolvedActiveMetrics();
        const telemetryBlock = buildTelemetryQuoteBlock({
          contextGrowthTokens: resolved.growthTokens,
          activeTokens: resolved.tokens,
          maxTokens: resolved.max,
          contextPercentage: resolved.pct,
          sessionUsageTotals: cumulativeUsage,
          sessionTurns: stepCount,
          inputTokens: result.usage?.input_tokens,
          cacheReadTokens: result.usage?.cache_read_tokens,
          thinkingTokens: result.usage?.thinking_tokens,
          outputTokens: result.usage?.output_tokens,
          toolCalls: result.toolCalls,
          durationMs: result.durationMs || (Date.now() - startedAt),
          sessionDurationMs: result.sessionDurationMs,
          model: result.model || settings.model || "",
        });
        const quoteHtml = formatTelegramHtml(telemetryBlock);
        const updatedText = lastMsg.parseMode === "HTML"
          ? `${lastMsg.text}\n\n${quoteHtml}`
          : `${lastMsg.text}\n\n${telemetryBlock}`;
        if (updatedText.length <= (context.config.telegram.maxMessageChars || 3900)) {
          try {
            await context.telegram.editMessageText(
              job.chatId,
              lastMsg.message_id,
              updatedText,
              undefined,
              lastMsg.parseMode
            );
          } catch (editErr) {
            console.debug(`[Telemetry] In-place edit failed, falling back to follow-up message: ${(editErr as Error).message}`);
            await replyWithFormattedResponse(
              context,
              job.chatId,
              telemetryBlock,
              createMainKeyboard(settingsFor(context, job.chatId))
            );
          }
        } else {
          await replyWithFormattedResponse(
            context,
            job.chatId,
            telemetryBlock,
            createMainKeyboard(settingsFor(context, job.chatId))
          );
        }
      }
    }

    if (shouldSendVoice && result.text) {
      const ttsService = createTtsService(context.config, settings);
      if (ttsService && ttsService.isAvailable()) {
        try {
          await context.telegram.sendChatAction(job.chatId, "record_voice");
          const synth = await ttsService.synthesize(result.text, {
            voice: settings.ttsVoice || context.config.tts?.voice,
            signal: controller.signal,
          });
          try {
            const markup = shouldSendText ? undefined : createMainKeyboard(settingsFor(context, job.chatId));
            await context.telegram.sendVoice(job.chatId, synth.audioPath, undefined, markup);
          } finally {
            await fs.unlink(synth.audioPath).catch(() => undefined);
          }
        } catch (ttsErr) {
          console.error("[TTS] Synthesis or delivery failed:", (ttsErr as Error).message);
          if (!shouldSendText) {
            // Fallback to text if voice-only failed
            await replyWithFormattedResponse(context, job.chatId, responseBody, createMainKeyboard(settingsFor(context, job.chatId)));
          }
        }
      }
    }

    if (result.subagentState?.isWaitingTurn && effectiveConvId && !isCancelled() && !controller.signal.aborted) {
      void defaultSubagentPoller.startPolling(context, {
        chatId: job.chatId,
        conversationId: effectiveConvId,
        subagentRole: result.subagentState.subagentRole,
        subagentName: result.subagentState.subagentName,
        effectiveWorkspace,
        settings,
        wasVoiceInput: job.wasVoiceInput,
      });
    }

    // Background telemetry probe: sync live active context tokens if not probed yet
    if (!probeCompleted && effectiveConvId && !isCancelled() && !controller.signal.aborted) {
      await probeContext();
    }

    if (effectiveConvId && !isCancelled() && !controller.signal.aborted) {
      const resolvedAfterProbe = getResolvedActiveMetrics();
      postTurnAutoCompactArgs = {
        chatId: job.chatId,
        contextPercentage:
          resolvedAfterProbe.pct ??
          resolveSessionContextMetrics(context.state.session(job.chatId), result.model || settings.model).percentage,
        isSubagentWaiting: Boolean(result.subagentState?.isWaitingTurn),
      };
    }

    // Auto-rename topic after Turn 1 if enabled
    const autoRenameEnabled = settings.autoTopicRename ?? context.config.telegram.autoTopicRename ?? false;
    const { chatId: targetChatId, threadId: effectiveThreadId } = resolveEffectiveForumThreadId(
      job.chatId,
      context.config.telegram.enableTopics
    );
    const sessionKeyStr = String(job.chatId);
    if (
      autoRenameEnabled &&
      effectiveThreadId !== undefined &&
      !latestSession?.hasAutoRenamedTopic &&
      !inFlightTopicRenames.has(sessionKeyStr) &&
      job.prompt &&
      result.text
    ) {
      inFlightTopicRenames.add(sessionKeyStr);

      // Run topic renaming asynchronously in background without blocking turn finish
      void (async () => {
        try {
          const shortName = await generateTopicShortName(
            context.config,
            job.prompt || "",
            result.text || "",
            undefined,
            settings.model,
            (ephemeralConvId) => {
              context.convDb.markConversationKilled(ephemeralConvId);
              setTimeout(() => {
                context.convDb.markConversationKilled(ephemeralConvId);
              }, 5_000).unref();
            }
          );
          if (!shortName) return;

          // Ensure session was not reset (/new) while short name was being generated
          const currentSession = context.state.session(job.chatId);
          if (!currentSession?.conversationId) return;

          const renamed = await context.telegram.editForumTopic(targetChatId, effectiveThreadId, shortName);
          if (renamed) {
            const latestAfterRename = context.state.session(job.chatId);
            if (latestAfterRename?.conversationId) {
              await context.state.setSession(job.chatId, {
                ...latestAfterRename,
                hasAutoRenamedTopic: true,
              });
            }
          }
        } catch (renameErr) {
          console.debug(`[AutoTopicRename] Failed to rename topic: ${(renameErr as Error).message}`);
        } finally {
          inFlightTopicRenames.delete(sessionKeyStr);
        }
      })();
    }
  } catch (error) {
    if (isCancelled() || controller.signal.aborted || (error instanceof Error && error.message.includes("cancelled"))) {
      if (progressMessage) await context.telegram.editMessageText(job.chatId, progressMessage.message_id, `${wsNotice}⛔ Request cancelled by user.`, undefined, "HTML").catch(() => undefined);
    } else {
      if (progressMessage) await context.telegram.editMessageText(job.chatId, progressMessage.message_id, `${wsNotice}AGY failed: ${(error as Error).message}`, undefined, "HTML").catch(() => undefined);
      await reply(context, job.chatId, `AGY failed: ${(error as Error).message}`, createMainKeyboard(settingsFor(context, job.chatId))).catch((err) => {
        console.error(`[processJob] Failed to send error message to ${job.chatId}:`, (err as Error).message);
      });
    }
  } finally {
    disableProgressEdits = true;
    pendingEditContent = null;
    if (progressTimeout) {
      clearTimeout(progressTimeout);
      progressTimeout = null;
    }
    if (typingInterval) clearInterval(typingInterval);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    context.controllers.delete(controllerKey("prompt", job.chatId));
    clearSentImagePaths(job.chatId);
    if (postTurnAutoCompactArgs && !isCancelled() && !controller.signal.aborted) {
      const evalArgs = postTurnAutoCompactArgs;
      const runTrigger = () => {
        maybeEnqueueAutoCompact({
          context,
          chatId: evalArgs.chatId,
          trigger: "threshold",
          contextPercentage: evalArgs.contextPercentage,
          isSubagentWaiting: evalArgs.isSubagentWaiting,
        });
      };
      if (job.id && context.queue?.statusForChat?.(job.chatId)?.active?.id === job.id) {
        setImmediate(runTrigger);
      } else {
        runTrigger();
      }
    }
  }
}
