import type { AppContext } from "../context.js";
import { isUuid, formatRelativeTime } from "../db.js";
import { isEffort, isMode, isVerbose, isMenuProfile, normalizeTelemetryPostPrompt } from "../config.js";
import { createMainKeyboard } from "../keyboards.js";
import { escapeHtml } from "../telegram.js";
import { isTopicSession, settingsFor, updateSessionSettings, type SettingsOutputFormat } from "../domain/settings.js";
import { resolveWorkspacePath } from "../domain/workspace.js";
import {
  autoCompactKeyboard,
  backKeyboard,
  button,
  cliOptionsKeyboard,
  cliToolsKeyboard,
  contextActionsKeyboard,
  effortKeyboard,
  menuProfileKeyboard,
  modeKeyboard,
  modeSandboxKeyboard,
  orchestratorKeyboard,
  sttKeyboard,
  telemetryKeyboard,
  ttsKeyboard,
  verboseKeyboard,
} from "../ui/inline-keyboards.js";
import { cliOutput, CLI_COMMANDS, showCliOption, showMain, showMenu, showResumeMenu, type CliCommand } from "../ui/screens.js";
import { formatCancelFeedback, orchestratorPanelHtml, sessionInfoHtml } from "../ui/messages.js";
import { cancelChatTasks, enqueueJob } from "../usecases/enqueue.js";
import { runCustomAgy } from "../usecases/custom-agy.js";
import { persistDefaultSettings } from "../usecases/default-settings.js";
import { resetTopicDefaults, saveTopicDefaults } from "../usecases/topic-defaults.js";
import { updateBot } from "../usecases/self-update.js";
import { selectModel, updateOrchestratorSetting, type OrchestratorUpdateAction } from "../usecases/model-selection.js";
import { cleanupSessionTempFiles } from "../usecases/session-cleanup.js";
import { resetForumTopicNameIfAutoRenamed } from "../usecases/topic-reset.js";
import { handleForkCommand } from "../usecases/fork-command.js";
import { handleRewindCommand } from "../usecases/rewind-command.js";
import { handleCronCallback } from "../usecases/cron-command.js";
import { autoCompactStatusHtml, setAutoCompactSettings } from "../usecases/auto-compact.js";
import type { TelegramCallbackQuery } from "../types.js";
import { isWhisperInstalled, warmupWhisperLocal } from "../stt/stt-service.js";
import { authorizedCallback } from "./auth.js";
import { parseCallbackAction } from "./callback-parser.js";

export function sessionKeyForCallback(callback: TelegramCallbackQuery): string {
  const msg = callback.message;
  if (!msg) return String(callback.from.id);
  return msg.message_thread_id ? `${msg.chat.id}:${msg.message_thread_id}` : String(msg.chat.id);
}

export async function handleCallback(context: AppContext, callback: TelegramCallbackQuery): Promise<void> {
  if (!authorizedCallback(context.config, callback) || !callback.message || !callback.data) return;
  const action = parseCallbackAction(callback.data);
  if (!action) return;

  const chatId = sessionKeyForCallback(callback);
  const messageId = callback.message.message_id;
  const isCronAction =
    action.kind === "cron-list" ||
    action.kind === "cron-run" ||
    action.kind === "cron-toggle" ||
    action.kind === "cron-delete";
  if (!isCronAction) {
    await context.telegram.answerCallbackQuery(callback.id).catch(() => undefined);
  }
  if (action.kind === "noop") return;

  switch (action.kind) {
    case "menu":
      await showMenu(context, chatId, messageId, action.menu, action.page);
      return;
    case "resume-page":
      await showResumeMenu(context, chatId, action.page, messageId);
      return;
    case "resume-use":
      await resumeConversation(context, chatId, messageId, action.conversationId, false);
      return;
    case "resume-keep":
      await resumeConversation(context, chatId, messageId, action.conversationId, true);
      return;
    case "usage":
      enqueueJob(context, chatId, { kind: "usage" });
      return;
    case "credits":
      enqueueJob(context, chatId, { kind: "credits" });
      return;
    case "context":
      enqueueJob(context, chatId, { kind: "context" });
      return;
    case "compact":
      enqueueJob(context, chatId, { kind: "compact" });
      return;
    case "compact-usage":
      enqueueJob(context, chatId, { kind: "compact", followUp: "usage" });
      return;
    case "compact-context":
      enqueueJob(context, chatId, { kind: "compact", followUp: "context" });
      return;
    case "fork":
      await handleForkCommand(context, chatId, "");
      return;
    case "rewind":
      await handleRewindCommand(context, chatId, "");
      return;
    case "cli":
      await handleCliAction(context, chatId, messageId, action.command);
      return;
    case "toggle":
      await toggleSetting(context, chatId, messageId, action.option);
      return;
    case "setdefault":
      await persistDefaultSettings(context, chatId, messageId);
      return;
    case "savetopic":
      await saveTopicDefaults(context, chatId, action.scope, messageId);
      return;
    case "resettopic":
      await resetTopicDefaults(context, chatId, messageId);
      return;
    case "update-bot":
      await updateBot(context, chatId, messageId);
      return;
    case "new-session": {
      context.queue?.cancelForChat(chatId);
      await cleanupSessionTempFiles(context.config.tempDir, chatId);
      await resetForumTopicNameIfAutoRenamed(context, chatId);
      const isTopic = isTopicSession(context, chatId);
      await context.state.resetSession(chatId, true, isTopic);
      await context.telegram.editMessageText(chatId, messageId, sessionInfoHtml(context, chatId), { inline_keyboard: [[button("‹ Back to Menu", "menu:main")]] }, "HTML");
      return;
    }
    case "close": {
      await context.state.setSession(chatId, { lastMenuMessageId: undefined, activeMenuScreen: undefined });
      // TelegramClient.deleteMessage returns false on API failure while test doubles may throw.
      let deleted = false;
      try {
        deleted = await context.telegram.deleteMessage(chatId, messageId);
      } catch {
        deleted = false;
      }
      if (!deleted) {
        await context.telegram.editMessageText(chatId, messageId, "Menu closed.", { inline_keyboard: [] });
      }
      return;
    }
    case "cancel": {
      const result = cancelChatTasks(context, chatId);
      await context.state.setSession(chatId, { lastMenuMessageId: undefined, activeMenuScreen: undefined });
      await context.telegram.editMessageText(chatId, messageId, formatCancelFeedback(result), { inline_keyboard: [] });
      return;
    }
    case "set":
      await applySettingChange(context, chatId, messageId, action.key, action.value);
      return;
    case "dismiss":
      await context.telegram.editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] }).catch(() => undefined);
      return;
    case "prompt": {
      const msgText = (callback.message.text || callback.message.caption || "").trim();
      const prompt = msgText
        ? `[Replied message / context]:\n"${msgText}"\n\n${action.text}`
        : action.text;
      void context.telegram.sendChatAction(chatId, "typing").catch(() => undefined);
      enqueueJob(context, chatId, { kind: "prompt", prompt, wasVoiceInput: false });
      return;
    }
    case "cron-list":
    case "cron-run":
    case "cron-toggle":
    case "cron-delete":
      await handleCronCallback(context, chatId, messageId, action, callback.id);
      return;
  }
}

async function resumeConversation(
  context: AppContext,
  chatId: import("../types.js").ChatId,
  messageId: number,
  convId: string,
  preserveMessage = false
): Promise<void> {
  const settings = settingsFor(context, chatId);
  if (!isUuid(convId)) {
    const invalidMsg = "Selected conversation ID is not a valid UUID.";
    if (preserveMessage) {
      await context.telegram.sendMessage(chatId, invalidMsg, createMainKeyboard(settings));
    } else {
      await context.telegram.editMessageText(chatId, messageId, invalidMsg, backKeyboard());
    }
    return;
  }
  const summary = context.convDb.getConversationById(convId);
  if (!summary) {
    const missingMsg = "Selected conversation was not found or is invalid.";
    if (preserveMessage) {
      await context.telegram.sendMessage(chatId, missingMsg, createMainKeyboard(settings));
    } else {
      await context.telegram.editMessageText(chatId, messageId, missingMsg, backKeyboard());
    }
    return;
  }
  const currentSession = context.state.session(chatId) || {};
  await context.state.setSession(chatId, {
    ...currentSession,
    conversationId: summary.conversation_id,
    conversationTitle: summary.display_title,
    conversationStepCount: summary.step_count,
    conversationLastModifiedAt: summary.last_modified_time,
    settings: {
      ...(currentSession.settings || {}),
      continueSession: false,
    },
    updatedAt: new Date().toISOString(),
  });
  const relativeTime = formatRelativeTime(summary.last_modified_time);
  const htmlText = `Session switched.\n\n<b>${escapeHtml(summary.display_title)}</b>\n${summary.step_count} steps · last used ${relativeTime}\n\nFuture prompts will continue this conversation.`;
  const plainText = `Session switched.\n\n${summary.display_title}\n${summary.step_count} steps · last used ${relativeTime}\n\nFuture prompts will continue this conversation.`;

  if (preserveMessage) {
    // Keep the original cron output intact; only remove the inline button and post confirmation separately.
    await context.telegram.editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] }).catch(() => undefined);
    try {
      await context.telegram.sendMessage(chatId, htmlText, createMainKeyboard(settings), "HTML");
    } catch {
      await context.telegram.sendMessage(chatId, plainText, createMainKeyboard(settings)).catch(() => undefined);
    }
    return;
  }

  try {
    await context.telegram.editMessageText(
      chatId,
      messageId,
      htmlText,
      { inline_keyboard: [] },
      "HTML"
    );
  } catch {
    await context.telegram.editMessageText(
      chatId,
      messageId,
      plainText,
      { inline_keyboard: [] }
    ).catch(() => undefined);
  }
}

async function handleCliAction(context: AppContext, chatId: import("../types.js").ChatId, messageId: number, command: string): Promise<void> {
  if ((CLI_COMMANDS as string[]).includes(command)) await cliOutput(context, chatId, messageId, command as CliCommand);
  else if (command === "update") await runCustomAgy(context, chatId, ["update"]);
  else await showCliOption(context, chatId, messageId, command);
}

async function toggleSetting(context: AppContext, chatId: import("../types.js").ChatId, messageId: number, option: string): Promise<void> {
  const settings = settingsFor(context, chatId);
  if (option === "autocompact") {
    await setAutoCompactSettings(context, chatId, { autoCompact: !settings.autoCompact });
    await context.telegram.editMessageText(
      chatId,
      messageId,
      autoCompactStatusHtml(context, chatId),
      autoCompactKeyboard(context, chatId),
      "HTML"
    );
    return;
  }
  if (option === "autocompact:context") {
    const updated = await setAutoCompactSettings(context, chatId, { autoCompact: !settings.autoCompact });
    await context.telegram.editMessageReplyMarkup(
      chatId,
      messageId,
      contextActionsKeyboard(Boolean(updated.autoCompact))
    ).catch(() => undefined);
    return;
  }
  if (option === "autotopic") {
    const nextAutoTopic = !settings.autoTopicRename;
    await updateSessionSettings(context, chatId, { autoTopicRename: nextAutoTopic });
    const activeScreen = context.state.session(chatId)?.activeMenuScreen;
    const keyboard = activeScreen === "modesandbox"
      ? modeSandboxKeyboard(context, chatId)
      : cliToolsKeyboard(context, chatId);
    await context.telegram.editMessageText(
      chatId,
      messageId,
      `🏷️ Auto-topic rename set to ${nextAutoTopic ? "On" : "Off"}.`,
      keyboard
    );
    return;
  }
  const patch: Partial<import("../types.js").SessionSettings> = {};
  if (option === "continue") patch.continueSession = !settings.continueSession;
  if (option === "new-project") patch.newProject = !settings.newProject;
  if (option === "disable-slash") patch.disableSlashCommands = !settings.disableSlashCommands;
  if (Object.keys(patch).length > 0) {
    await updateSessionSettings(context, chatId, patch);
  }
  await context.telegram.editMessageText(chatId, messageId, "CLI options updated.", cliOptionsKeyboard(context, chatId));
}

function isOutputFormat(value: string): value is SettingsOutputFormat {
  return value === "text" || value === "json" || value === "stream-json";
}

async function applySettingChange(context: AppContext, chatId: import("../types.js").ChatId, messageId: number, key: string, value: string): Promise<void> {
  if (key === "model") {
    const outcome = await selectModel(context, chatId, value);
    if (outcome) {
      await context.telegram.editMessageText(chatId, messageId, outcome.text, outcome.defaultOfferKeyboard, "HTML");
      return;
    }
  }
  if (key.startsWith("orch:")) {
    const action = key.slice("orch:".length);
    if (action === "pf" || action === "pe" || action === "ef" || action === "ee" || action === "reset") {
      const result = await updateOrchestratorSetting(context, chatId, action as OrchestratorUpdateAction, value);
      const html = result.error
        ? `${orchestratorPanelHtml(context, chatId)}\n\n⚠️ ${escapeHtml(result.error)}`
        : orchestratorPanelHtml(context, chatId);
      await context.telegram.editMessageText(chatId, messageId, html, orchestratorKeyboard(context, chatId), "HTML").catch(() => undefined);
      return;
    }
  }
  if (key === "effort" && isEffort(value)) {
    await updateSessionSettings(context, chatId, { effort: value });
    if (isTopicSession(context, chatId)) {
      await context.telegram.editMessageText(chatId, messageId, `Effort set to ${value}.`, effortKeyboard(context, chatId));
    } else {
      await showMain(context, chatId, messageId);
    }
    return;
  }
  if (key === "mode" && isMode(value)) {
    await updateSessionSettings(context, chatId, { mode: value });
    if (isTopicSession(context, chatId)) {
      await context.telegram.editMessageText(chatId, messageId, `Mode set to ${value}.`, modeKeyboard(context, chatId));
    } else {
      await showMain(context, chatId, messageId);
    }
    return;
  }
  if (key === "sandbox" && ["on", "off"].includes(value) && (value === "on" || context.config.agy.allowSandboxDisable || !context.config.agy.sandbox)) {
    await updateSessionSettings(context, chatId, { sandbox: value === "on" });
    await showMain(context, chatId, messageId);
    return;
  }
  if (key === "output" && isOutputFormat(value)) {
    await updateSessionSettings(context, chatId, { outputFormat: value });
    await context.telegram.editMessageText(chatId, messageId, "Output format updated.", cliOptionsKeyboard(context, chatId));
    return;
  }
  if (key === "verbose" && isVerbose(value)) {
    await updateSessionSettings(context, chatId, { verbose: value });
    await context.telegram.editMessageText(chatId, messageId, `Verbose level set to ${value}.`, verboseKeyboard(context, chatId));
    return;
  }
  if (key === "telemetry") {
    const normalized = normalizeTelemetryPostPrompt(value);
    if (normalized) {
      await updateSessionSettings(context, chatId, { telemetryPostPrompt: normalized });
      await context.telegram.editMessageText(
        chatId,
        messageId,
        `Post-prompt telemetry set to ${normalized}.`,
        telemetryKeyboard(context, chatId)
      );
      return;
    }
  }
  if (key === "ws" || key === "workspace") {
    if (value === "clear" || value === "default" || value === "reset") {
      await updateSessionSettings(context, chatId, { workspace: null });
      await context.state.resetSession(chatId, true, false);
      await context.telegram.editMessageText(
        chatId,
        messageId,
        `🔄 <b>Workspace reset to default:</b> <code>${escapeHtml(context.config.agy.workspace)}</code>\n\nA new clean session has been started.`,
        { inline_keyboard: [[button("‹ Back to Menu", "menu:main")]] },
        "HTML"
      );
      return;
    }
    const resolution = resolveWorkspacePath(value, context.config.agy.projectsRoot, context.config.agy.workspace);
    if (!resolution.valid || !resolution.resolvedPath) {
      await context.telegram.editMessageText(
        chatId,
        messageId,
        `⚠️ <b>Workspace error</b>\n\n${resolution.error || "Invalid path."}`,
        { inline_keyboard: [[button("‹ Back", "menu:workspace")]] },
        "HTML"
      );
      return;
    }
    await updateSessionSettings(context, chatId, { workspace: resolution.resolvedPath });
    await context.state.resetSession(chatId, true, true);
    await context.telegram.editMessageText(
      chatId,
      messageId,
      `📁 <b>Workspace switched</b>\n\nActive project: <code>${escapeHtml(resolution.resolvedPath)}</code>\n\nA new clean session has been started in this workspace.`,
      { inline_keyboard: [[button("‹ Back to Menu", "menu:main")]] },
      "HTML"
    );
    return;
  }
  if (key === "stt:provider") {
    if (value === "whisper-local" || value === "gemini" || value === "agy" || value === "none") {
      await updateSessionSettings(context, chatId, { sttProvider: value });
      if (value === "whisper-local") {
        void warmupWhisperLocal(context.config);
      }
      let text = `🎙️ STT provider set to <b>${value}</b>.`;
      if (value === "whisper-local" && !isWhisperInstalled(context.config.stt.whisperBin)) {
        text += `\n\n⚠️ <i>Hinweis: Das Binary <code>${escapeHtml(context.config.stt.whisperBin || "whisper")}</code> ist im System nicht auffindbar. Bitte Whisper installieren oder Konfiguration prüfen.</i>`;
      }
      await context.telegram.editMessageText(chatId, messageId, text, sttKeyboard(context, chatId), "HTML");
      return;
    }
  }
  if (key === "stt:whisper") {
    await updateSessionSettings(context, chatId, { sttWhisperModel: value });
    await context.telegram.editMessageText(chatId, messageId, `🧠 Whisper STT model set to <b>${escapeHtml(value)}</b>.`, sttKeyboard(context, chatId), "HTML");
    return;
  }
  if (key === "stt:lang") {
    await updateSessionSettings(context, chatId, { sttLang: value });
    await context.telegram.editMessageText(chatId, messageId, `🌐 STT language set to <b>${escapeHtml(value)}</b>.`, sttKeyboard(context, chatId), "HTML");
    return;
  }
  if (key === "tts:mode") {
    if (["off", "voice-only", "voice-and-text", "auto"].includes(value)) {
      await updateSessionSettings(context, chatId, { ttsMode: value as any });
      await context.telegram.editMessageText(chatId, messageId, `🔊 TTS mode set to <b>${value}</b>.`, ttsKeyboard(context, chatId), "HTML");
      return;
    }
  }
  if (key === "profile" && isMenuProfile(value)) {
    await updateSessionSettings(context, chatId, { menuProfile: value });
    await showMain(context, chatId, messageId);
    return;
  }
  if (key === "tts:voice") {
    await updateSessionSettings(context, chatId, { ttsVoice: value });
    await context.telegram.editMessageText(chatId, messageId, `🗣️ TTS voice set to <b>${escapeHtml(value)}</b>.`, ttsKeyboard(context, chatId), "HTML");
    return;
  }
  await showMain(context, chatId, messageId);
}
