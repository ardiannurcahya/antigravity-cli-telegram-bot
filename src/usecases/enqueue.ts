import { controllerKey, type AppContext } from "../context.js";
import { createMainKeyboard } from "../keyboards.js";
import { settingsFor } from "../domain/settings.js";
import { reply } from "../ui/reply.js";
import { defaultSubagentPoller } from "./subagent-poller.js";
import type { QueueJob } from "../queue.js";
import type { ChatId } from "../types.js";

export interface CancelChatTasksResult {
  removed: number;
  activeCancelled: boolean;
  pendingCleared: boolean;
}

function abortControllerIfActive(controllers: Map<string, AbortController> | undefined, key: string): boolean {
  const controller = controllers?.get(key);
  if (!controller || controller.signal.aborted) return false;
  controller.abort();
  return true;
}

/**
 * Cancels active/queued jobs, in-flight controllers, and pending confirmations for a chat/topic.
 */
export function cancelChatTasks(context: AppContext, chatId: ChatId): CancelChatTasksResult {
  const chatKey = String(chatId);
  const dangerousCleared = context.pendingDangerousCommands?.delete(chatKey) ?? false;
  const cronCleared = context.pendingCronConfirmations?.delete(chatKey) ?? false;
  const promptAborted = abortControllerIfActive(context.controllers, controllerKey("prompt", chatId));
  const customAborted = abortControllerIfActive(context.controllers, controllerKey("custom", chatId));
  const pollerAborted = abortControllerIfActive(context.controllers, controllerKey("subagent_poller", chatId));
  const pollingCancelled = defaultSubagentPoller.cancelPolling(chatId);
  const queueResult = context.queue?.cancelForChat(chatId) ?? { removed: 0, activeCancelled: false };
  return {
    removed: queueResult.removed,
    activeCancelled: queueResult.activeCancelled || promptAborted || customAborted || pollerAborted || pollingCancelled,
    pendingCleared: dangerousCleared || cronCleared,
  };
}

export function enqueueJob(context: AppContext, chatId: ChatId, job: Partial<QueueJob>): void {
  // Always drop pending background silent compactions when a manual job arrives.
  context.queue.removePendingSilentCompactions?.(chatId);
  const status = context.queue.statusForChat(chatId);
  const isActiveSilentCompact = status.active?.kind === "compact" && status.active.silent === true;
  if (isActiveSilentCompact) {
    // Preempt active silent compaction immediately regardless of autoInterrupt setting.
    context.controllers?.get(controllerKey("prompt", chatId))?.abort();
    context.queue.cancelForChat(chatId);
  }

  let effectivePrompt = job.prompt;
  if (context.config.telegram.autoInterrupt && job.kind !== "btw") {
    const queuedPrompts = context.queue.pendingForChat(chatId)
      .filter((j) => j.silent !== true)
      .map((j) => j.prompt)
      .filter(Boolean) as string[];

    const parts: string[] = [];
    if (!isActiveSilentCompact && status.active?.prompt && (job.kind === "prompt" || !job.kind)) {
      parts.push(status.active.prompt);
    }
    if (queuedPrompts.length > 0) {
      parts.push(...queuedPrompts);
    }
    if (job.prompt) {
      parts.push(parts.length > 0 ? `[Update / Follow-up]: ${job.prompt}` : job.prompt);
    }
    if (parts.length > 0) {
      effectivePrompt = parts.join("\n\n");
    }
    if (!isActiveSilentCompact && (status.active || status.queued > 0)) {
      context.queue.cancelForChat(chatId);
    }
  }
  const result = context.queue.enqueue({
    chatId,
    kind: job.kind || "prompt",
    followUp: job.followUp,
    prompt: effectivePrompt,
    imagePath: job.imagePath,
    imagePaths: job.imagePaths,
    documentPath: job.documentPath,
    documentPaths: job.documentPaths,
    documentName: job.documentName,
    mediaPath: job.mediaPath,
    mediaPaths: job.mediaPaths,
    mediaType: job.mediaType,
    wasVoiceInput: job.wasVoiceInput,
  });
  if (!result.accepted) {
    void reply(context, chatId, "Queue is full. Try again shortly.", createMainKeyboard(settingsFor(context, chatId)));
  } else if (result.position !== undefined && result.position > 1) {
    void reply(context, chatId, `⏳ Queued at position #${result.position}.`, createMainKeyboard(settingsFor(context, chatId)));
  }
}
