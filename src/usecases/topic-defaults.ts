import type { AppContext } from "../context.js";
import { createMainKeyboard } from "../keyboards.js";
import { isOrchestratorModel, formatModelDisplay } from "../domain/orchestrator.js";
import { isTopicSession, settingsFor, updateSessionSettings } from "../domain/settings.js";
import { modelLabel } from "../models.js";
import { escapeHtml } from "../telegram.js";
import { backKeyboard, button, topicProfileKeyboard } from "../ui/inline-keyboards.js";
import { topicProfileHtml } from "../ui/messages.js";
import { replyWithHtml } from "../ui/reply.js";
import type { ChatId, InlineKeyboardMarkup, SessionSettings, TopicDefaults } from "../types.js";

export type TopicSaveScope = "all" | "model" | "orchestrator" | "effort" | "mode" | "verbose" | "telemetry";

export function isTopicSaveScope(value: string): value is TopicSaveScope {
  return value === "all"
    || value === "model"
    || value === "orchestrator"
    || value === "effort"
    || value === "mode"
    || value === "verbose"
    || value === "telemetry";
}

const NON_TOPIC_MESSAGE =
  "ℹ️ <code>/topic</code> is only available inside Telegram forum topics.\n\nIn 1:1 chats, use <code>/savedefault</code> to save permanent global defaults.";

async function replyOrEditHtml(
  context: AppContext,
  chatId: ChatId,
  html: string,
  markup: InlineKeyboardMarkup | ReturnType<typeof createMainKeyboard>,
  messageId?: number
): Promise<void> {
  if (messageId) {
    await context.telegram.editMessageText(chatId, messageId, html, markup as InlineKeyboardMarkup, "HTML");
  } else {
    await replyWithHtml(context, chatId, html, markup);
  }
}

export async function showTopicProfile(context: AppContext, chatId: ChatId, messageId?: number): Promise<void> {
  if (!isTopicSession(context, chatId)) {
    const markup = messageId ? backKeyboard() : createMainKeyboard(settingsFor(context, chatId));
    await replyOrEditHtml(context, chatId, NON_TOPIC_MESSAGE, markup, messageId);
    return;
  }
  await replyOrEditHtml(context, chatId, topicProfileHtml(context, chatId), topicProfileKeyboard(context, chatId), messageId);
}

export async function saveTopicDefaults(
  context: AppContext,
  chatId: ChatId,
  scope: TopicSaveScope,
  messageId?: number
): Promise<void> {
  if (!isTopicSession(context, chatId)) {
    const markup = messageId ? backKeyboard() : createMainKeyboard(settingsFor(context, chatId));
    await replyOrEditHtml(context, chatId, NON_TOPIC_MESSAGE, markup, messageId);
    return;
  }

  const settings = settingsFor(context, chatId);
  const patch: Partial<TopicDefaults> = {};
  const clearSessionKeys: Partial<SessionSettings> = {};
  const hasEffortSuffix = Boolean(settings.model && /-(low|medium|high)$/i.test(settings.model));

  if (scope === "model") {
    patch.model = settings.model;
    clearSessionKeys.model = undefined;
    if (isOrchestratorModel(settings.model)) {
      patch.orchestratorPlanner = settings.orchestratorPlanner ?? null;
      patch.orchestratorExecutor = settings.orchestratorExecutor ?? null;
      clearSessionKeys.orchestratorPlanner = undefined;
      clearSessionKeys.orchestratorExecutor = undefined;
    } else {
      // Clear stale orchestrator keys when pinning a non-orchestrator model
      patch.orchestratorPlanner = undefined;
      patch.orchestratorExecutor = undefined;
      if (hasEffortSuffix) {
        patch.effort = settings.effort;
        clearSessionKeys.effort = undefined;
      }
    }
  } else if (scope === "orchestrator") {
    patch.model = settings.model;
    patch.orchestratorPlanner = settings.orchestratorPlanner ?? null;
    patch.orchestratorExecutor = settings.orchestratorExecutor ?? null;
    clearSessionKeys.model = undefined;
    clearSessionKeys.orchestratorPlanner = undefined;
    clearSessionKeys.orchestratorExecutor = undefined;
  } else if (scope === "effort") {
    patch.effort = settings.effort;
    clearSessionKeys.effort = undefined;
  } else if (scope === "mode") {
    patch.mode = settings.mode;
    clearSessionKeys.mode = undefined;
  } else if (scope === "verbose") {
    patch.verbose = settings.verbose || "detailed";
    clearSessionKeys.verbose = undefined;
  } else if (scope === "telemetry") {
    patch.telemetryPostPrompt = settings.telemetryPostPrompt || "message";
    clearSessionKeys.telemetryPostPrompt = undefined;
  } else {
    patch.model = settings.model;
    patch.effort = settings.effort;
    patch.mode = settings.mode;
    patch.verbose = settings.verbose || "detailed";
    patch.telemetryPostPrompt = settings.telemetryPostPrompt || "message";
    if (isOrchestratorModel(settings.model)) {
      patch.orchestratorPlanner = settings.orchestratorPlanner ?? null;
      patch.orchestratorExecutor = settings.orchestratorExecutor ?? null;
    } else {
      patch.orchestratorPlanner = undefined;
      patch.orchestratorExecutor = undefined;
    }
    clearSessionKeys.model = undefined;
    clearSessionKeys.effort = undefined;
    clearSessionKeys.orchestratorPlanner = undefined;
    clearSessionKeys.orchestratorExecutor = undefined;
    clearSessionKeys.mode = undefined;
    clearSessionKeys.verbose = undefined;
    clearSessionKeys.telemetryPostPrompt = undefined;
    const existingTopicDefaults = context.state.topicDefaults?.(chatId);
    const existingSessionSettings = context.state.session(chatId)?.settings;
    if (
      settings.autoCompact ||
      existingTopicDefaults?.autoCompact !== undefined ||
      existingSessionSettings?.autoCompact !== undefined
    ) {
      patch.autoCompact = Boolean(settings.autoCompact);
      patch.autoCompactThresholdPct = settings.autoCompactThresholdPct;
      patch.autoCompactIdleMinutes = settings.autoCompactIdleMinutes;
      patch.autoCompactIdleMinPct = settings.autoCompactIdleMinPct;
      clearSessionKeys.autoCompact = undefined;
      clearSessionKeys.autoCompactThresholdPct = undefined;
      clearSessionKeys.autoCompactIdleMinutes = undefined;
      clearSessionKeys.autoCompactIdleMinPct = undefined;
    }
  }

  await context.state.setTopicDefaults(chatId, patch);
  if (context.state.session(chatId)?.settings) {
    await updateSessionSettings(context, chatId, clearSessionKeys);
  }

  if (scope === "all") {
    const html = `✅ <b>Current settings saved for this topic.</b>\n\n${topicProfileHtml(context, chatId)}`;
    await replyOrEditHtml(context, chatId, html, topicProfileKeyboard(context, chatId), messageId);
    return;
  }

  let confirmation: string;
  if (scope === "model") {
    const modelStr = escapeHtml(modelLabel(settings.model));
    confirmation = hasEffortSuffix && !isOrchestratorModel(settings.model)
      ? `📌 <b>Saved model</b> (<code>${modelStr}</code>) and derived <b>effort</b> (<code>${escapeHtml(settings.effort)}</code>) <b>for this topic.</b>`
      : `📌 <b>Saved model</b> (<code>${modelStr}</code>) <b>for this topic.</b>`;
  } else if (scope === "orchestrator") {
    confirmation = `📌 <b>Saved Orchestrator pairing</b> (<code>${escapeHtml(formatModelDisplay(settings))}</code>) <b>for this topic.</b>`;
  } else if (scope === "effort") {
    confirmation = `📌 <b>Saved effort</b> (<code>${escapeHtml(settings.effort)}</code>) <b>for this topic.</b>`;
  } else if (scope === "mode") {
    confirmation = `📌 <b>Saved mode</b> (<code>${escapeHtml(settings.mode)}</code>) <b>for this topic.</b>`;
  } else if (scope === "telemetry") {
    confirmation = `📌 <b>Saved telemetry</b> (<code>${escapeHtml(settings.telemetryPostPrompt || "message")}</code>) <b>for this topic.</b>`;
  } else {
    confirmation = `📌 <b>Saved verbose</b> (<code>${escapeHtml(settings.verbose || "detailed")}</code>) <b>for this topic.</b>`;
  }

  const keyboard: InlineKeyboardMarkup = {
    inline_keyboard: [[button("📌 Topic Profile", "menu:topic"), button("‹ Back to Menu", "menu:main")]],
  };
  await replyOrEditHtml(context, chatId, confirmation, keyboard, messageId);
}

export async function resetTopicDefaults(context: AppContext, chatId: ChatId, messageId?: number): Promise<void> {
  if (!isTopicSession(context, chatId)) {
    const markup = messageId ? backKeyboard() : createMainKeyboard(settingsFor(context, chatId));
    await replyOrEditHtml(context, chatId, NON_TOPIC_MESSAGE, markup, messageId);
    return;
  }

  const hadDefaults = await context.state.clearTopicDefaults(chatId);
  if (context.state.session(chatId)?.settings) {
    await updateSessionSettings(context, chatId, {
      model: undefined,
      effort: undefined,
      orchestratorPlanner: undefined,
      orchestratorExecutor: undefined,
      mode: undefined,
      verbose: undefined,
      telemetryPostPrompt: undefined,
      autoCompact: undefined,
      autoCompactThresholdPct: undefined,
      autoCompactIdleMinutes: undefined,
      autoCompactIdleMinPct: undefined,
    });
  }

  const header = hadDefaults
    ? "♻️ <b>Topic defaults reset to global settings.</b>"
    : "ℹ️ <b>No topic defaults were set.</b>";
  const html = `${header}\n\n${topicProfileHtml(context, chatId)}`;
  await replyOrEditHtml(context, chatId, html, topicProfileKeyboard(context, chatId), messageId);
}
