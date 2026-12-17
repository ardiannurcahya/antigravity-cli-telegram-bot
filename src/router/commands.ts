import type { AppContext } from "../context.js";
import { isEffort, isMode, isVerbose, normalizeTelemetryPostPrompt } from "../config.js";
import { getActiveModels } from "../models.js";
import { runAgyCommand } from "../agy-runner.js";
import { createMainKeyboard } from "../keyboards.js";
import {
  getAvailableModels,
  isTopicSession,
  settingsFor,
  updateSessionSettings,
  type SettingsOutputFormat,
} from "../domain/settings.js";
import {
  formatDefaultTopicResetName,
  resolveAutoTopicModel,
  resolveEffectiveForumThreadId,
} from "../domain/topic-namer.js";
import {
  autoCompactKeyboard,
  effortKeyboard,
  modeKeyboard,
  modelKeyboard,
  orchestratorKeyboard,
  outputFormatKeyboard,
  sandboxKeyboard,
  sttKeyboard,
  telemetryKeyboard,
  ttsKeyboard,
  verboseKeyboard,
  workspaceKeyboard,
} from "../ui/inline-keyboards.js";
import { formatCancelFeedback, orchestratorPanelHtml, sessionInfoHtml, sessionOptionUsage, sessionText, usageReport } from "../ui/messages.js";
import { cliOutput, showMain, showOrchestratorMenu, showResumeMenu } from "../ui/screens.js";
import { reply, replyWithHtml } from "../ui/reply.js";
import { cancelChatTasks, enqueueJob } from "../usecases/enqueue.js";
import { refreshModels, selectModel, updateOrchestratorSetting } from "../usecases/model-selection.js";
import { persistDefaultSettings, showSaveDefaultScopePrompt } from "../usecases/default-settings.js";
import { showTopicProfile } from "../usecases/topic-defaults.js";
import { runCustomAgy } from "../usecases/custom-agy.js";
import { isWhisperInstalled, warmupWhisperLocal } from "../stt/stt-service.js";
import { cleanupSessionTempFiles } from "../usecases/session-cleanup.js";
import { scheduleServiceRestart, updateBot, writeRestartNotice } from "../usecases/self-update.js";
import { resolveWorkspacePath } from "../domain/workspace.js";
import { handleDiffCommand } from "../usecases/diff-command.js";
import { handleTitleCommand } from "../usecases/title-command.js";
import { resetForumTopicNameIfAutoRenamed } from "../usecases/topic-reset.js";
import { handleSkillsCommand } from "../usecases/skills-command.js";
import { handleMcpCommand } from "../usecases/mcp-command.js";
import { handleBtwCommand } from "../usecases/btw-command.js";
import { autoCompactStatusHtml, setAutoCompactSettings } from "../usecases/auto-compact.js";
import { handleForkCommand } from "../usecases/fork-command.js";
import { handleRewindCommand } from "../usecases/rewind-command.js";
import { confirmPendingCronJob, handleCronCommand } from "../usecases/cron-command.js";
import { escapeHtml } from "../telegram.js";
import type { ChatId, TelegramMessage } from "../types.js";

interface CommandInput {
  context: AppContext;
  message: TelegramMessage;
  chatId: ChatId;
  args: string[];
  command: string;
}

type CommandHandler = (input: CommandInput) => Promise<void>;

function isOutputFormat(value: string): value is SettingsOutputFormat {
  return value === "text" || value === "json" || value === "stream-json";
}

/** Registry of every supported slash command, including legacy aliases. */
const registry = new Map<string, CommandHandler>();

function command(...aliases: string[]): (handler: CommandHandler) => void {
  return (handler) => {
    for (const alias of aliases) registry.set(alias, handler);
  };
}

command("/start", "/menu")(async ({ context, chatId }) => showMain(context, chatId));

command("/help")(async ({ context, chatId }) => {
  await showMain(context, chatId);
  const loading = await context.telegram.sendMessage(chatId, "Loading AGY CLI help...");
  await cliOutput(context, chatId, loading.message_id, "help");
});

command("/new")(async ({ context, chatId }) => {
  context.queue?.cancelForChat(chatId);
  await cleanupSessionTempFiles(context.config.tempDir, chatId);
  await resetForumTopicNameIfAutoRenamed(context, chatId);
  const isTopic = isTopicSession(context, chatId);
  await context.state.resetSession(chatId, true, isTopic);
  await replyWithHtml(context, chatId, sessionInfoHtml(context, chatId), createMainKeyboard(settingsFor(context, chatId)));
});

command("/setdefault", "/savedefault", "/save_default", "/save")(async ({ context, chatId }) => {
  if (isTopicSession(context, chatId)) {
    await showSaveDefaultScopePrompt(context, chatId);
    return;
  }
  await persistDefaultSettings(context, chatId);
});

command("/topic")(async ({ context, chatId }) => showTopicProfile(context, chatId));

command("/update", "/update_bot", "/update-bot", "/upgrade")(async ({ context, chatId }) => updateBot(context, chatId));

command("/restart", "/restart_bot", "/restart-bot", "/reboot")(async ({ context, chatId }) => {
  if (!context.config.telegram.allowBotUpdate) {
    await reply(context, chatId, "⚠️ Bot restart via Telegram is disabled.\n\nTo enable, set ALLOW_BOT_UPDATE=true in your environment.", createMainKeyboard(settingsFor(context, chatId)));
    return;
  }
  await writeRestartNotice(context, { chatId: String(chatId), reason: "restart" });
  await reply(context, chatId, "🔄 Restarting AGY Telegram service...");
  scheduleServiceRestart(1000);
});

command("/models", "/model")(async ({ context, chatId, args }) => {
  if (!args[0] || args[0].toLowerCase() === "list") {
    await refreshModels(context);
    await reply(context, chatId, "Select a model:", modelKeyboard(context, chatId, 0));
    return;
  }
  if (args[0].toLowerCase() === "refresh") {
    await reply(context, chatId, "Refreshing available models from AGY...");
    await refreshModels(context);
    await reply(context, chatId, `Models refreshed (${getActiveModels().length} available).`, modelKeyboard(context, chatId, 0));
    return;
  }
  if (args[0].toLowerCase() === "orchestrator") {
    await showOrchestratorMenu(context, chatId);
    return;
  }
  const targetModel = args[0].trim();
  const outcome = await selectModel(context, chatId, targetModel);
  if (!outcome) {
    await reply(context, chatId, `Unknown model: ${targetModel}\nAllowed: ${getAvailableModels(context, chatId).map((m) => m.id).join(", ")}`, modelKeyboard(context, chatId, 0));
    return;
  }
  await replyWithHtml(context, chatId, outcome.text, outcome.defaultOfferKeyboard);
});

command("/orchestrator")(async ({ context, chatId, args }) => {
  await refreshModels(context);
  const sub = args[0]?.toLowerCase().trim();
  if (!sub) {
    await showOrchestratorMenu(context, chatId);
    return;
  }
  if (sub === "reset" || sub === "default" || sub === "clear") {
    const res = await updateOrchestratorSetting(context, chatId, "reset", "default");
    if (res.error) {
      await reply(context, chatId, res.error, createMainKeyboard(res.settings));
      return;
    }
    await replyWithHtml(context, chatId, orchestratorPanelHtml(context, chatId), orchestratorKeyboard(context, chatId));
    return;
  }
  if ((sub === "planner" || sub === "executor") && args[1]) {
    const target = args.slice(1).join(" ").trim();
    const res = await updateOrchestratorSetting(context, chatId, sub === "planner" ? "p" : "e", target);
    if (res.error) {
      await reply(context, chatId, res.error, orchestratorKeyboard(context, chatId));
      return;
    }
    await replyWithHtml(context, chatId, orchestratorPanelHtml(context, chatId), orchestratorKeyboard(context, chatId));
    return;
  }
  await replyWithHtml(
    context,
    chatId,
    `${orchestratorPanelHtml(context, chatId)}\n\n<b>Usage:</b>\n• <code>/orchestrator</code>\n• <code>/orchestrator planner &lt;model-id&gt;</code>\n• <code>/orchestrator executor &lt;model-id&gt;</code>\n• <code>/orchestrator reset</code>`,
    orchestratorKeyboard(context, chatId)
  );
});

command("/effort")(async ({ context, chatId, args }) => {
  if (!args[0]) {
    await reply(context, chatId, "Select reasoning effort:", effortKeyboard(context, chatId));
    return;
  }
  const targetEffort = args[0].toLowerCase().trim();
  if (!isEffort(targetEffort)) {
    await reply(context, chatId, `Invalid effort: ${targetEffort}. Choose: low, medium, high.`, effortKeyboard(context, chatId));
    return;
  }
  const settings = await updateSessionSettings(context, chatId, { effort: targetEffort });
  await reply(context, chatId, `Effort set to ${targetEffort}.`, createMainKeyboard(settings));
});

command("/mode")(async ({ context, chatId, args }) => {
  if (!args[0]) {
    await reply(context, chatId, "Select execution mode:", modeKeyboard(context, chatId));
    return;
  }
  const targetMode = args[0].toLowerCase().trim();
  if (!isMode(targetMode)) {
    await reply(context, chatId, `Invalid mode: ${targetMode}. Choose: plan, accept-edits.`, modeKeyboard(context, chatId));
    return;
  }
  const settings = await updateSessionSettings(context, chatId, { mode: targetMode });
  await reply(context, chatId, `Mode set to ${targetMode}.`, createMainKeyboard(settings));
});

command("/sandbox")(async ({ context, chatId, args }) => {
  if (!args[0]) {
    await reply(context, chatId, `Sandbox is ${settingsFor(context, chatId).sandbox ? "enabled" : "disabled"}.`, sandboxKeyboard(context, chatId));
    return;
  }
  const val = args[0].toLowerCase().trim();
  if (!["on", "off"].includes(val)) {
    await reply(context, chatId, "Use /sandbox on|off.", sandboxKeyboard(context, chatId));
    return;
  }
  const enable = val === "on";
  if (!enable && !context.config.agy.allowSandboxDisable && context.config.agy.sandbox) {
    await reply(context, chatId, "Sandbox disabling is locked by server configuration.", createMainKeyboard(settingsFor(context, chatId)));
    return;
  }
  const settings = await updateSessionSettings(context, chatId, { sandbox: enable });
  await reply(context, chatId, `Sandbox ${enable ? "enabled" : "disabled"}.`, createMainKeyboard(settings));
});

command("/verbose")(async ({ context, chatId, args }) => {
  if (!args[0]) {
    await reply(context, chatId, "Select progress verbosity:", verboseKeyboard(context, chatId));
    return;
  }
  const target = args[0].toLowerCase().trim();
  if (!isVerbose(target)) {
    await reply(context, chatId, `Invalid verbose level: ${target}. Choose: detailed, compact, silent.`, verboseKeyboard(context, chatId));
    return;
  }
  const settings = await updateSessionSettings(context, chatId, { verbose: target });
  await reply(context, chatId, `Verbose level set to ${target}.`, createMainKeyboard(settings));
});

command("/telemetry")(async ({ context, chatId, args }) => {
  if (!args[0]) {
    await reply(context, chatId, "Select post-prompt telemetry display mode:", telemetryKeyboard(context, chatId));
    return;
  }
  const target = normalizeTelemetryPostPrompt(args[0]);
  if (!target) {
    await reply(
      context,
      chatId,
      `Invalid telemetry mode: ${args[0]}. Choose: inline, message, progress, off.`,
      telemetryKeyboard(context, chatId)
    );
    return;
  }
  const settings = await updateSessionSettings(context, chatId, { telemetryPostPrompt: target });
  await reply(context, chatId, `Post-prompt telemetry set to ${target}.`, createMainKeyboard(settings));
});

command("/agent")(async ({ context, chatId, args }) => {
  const current = settingsFor(context, chatId);
  if (!args[0]) {
    await reply(context, chatId, `Current agent: ${current.agent || "default"}\n\nUse: /agent NAME or /agent clear\nList agents: /agents`, createMainKeyboard(current));
    return;
  }
  const target = args.join(" ").trim();
  const agent = target.toLowerCase() === "clear" || target.toLowerCase() === "default" ? null : target;
  const settings = await updateSessionSettings(context, chatId, { agent });
  await reply(context, chatId, `Agent set to: ${settings.agent || "default"}.`, createMainKeyboard(settings));
});

command("/project")(async ({ context, chatId, args }) => {
  const current = settingsFor(context, chatId);
  if (!args[0]) {
    await reply(context, chatId, `Current project: ${current.project || "default"}\n\nUse: /project ID or /project clear`, createMainKeyboard(current));
    return;
  }
  const target = args.join(" ").trim();
  const project = target.toLowerCase() === "clear" || target.toLowerCase() === "default" ? null : target;
  const settings = await updateSessionSettings(context, chatId, { project });
  await reply(context, chatId, `Project set to: ${settings.project || "default"}.`, createMainKeyboard(settings));
});

command("/add-dir")(async ({ context, chatId, args }) => {
  const current = settingsFor(context, chatId);
  if (!args[0]) {
    const dirs = current.addDirs?.length ? current.addDirs.join("\n") : "(none)";
    await reply(context, chatId, `Additional workspace directories:\n${dirs}\n\nUse: /add_dir PATH or /add_dir clear`, createMainKeyboard(current));
    return;
  }
  const target = args.join(" ").trim();
  if (target.toLowerCase() === "clear") {
    const settings = await updateSessionSettings(context, chatId, { addDirs: [] });
    await reply(context, chatId, "Additional directories cleared.", createMainKeyboard(settings));
    return;
  }
  const addDirs = Array.from(new Set([...(current.addDirs || []), target]));
  const settings = await updateSessionSettings(context, chatId, { addDirs });
  await reply(context, chatId, `Added directory: ${target}\nTotal dirs: ${settings.addDirs?.length || 0}`, createMainKeyboard(settings));
});

command("/output-format")(async ({ context, chatId, args }) => {
  if (!args[0]) {
    await reply(context, chatId, "Select the output format:", outputFormatKeyboard(context, chatId));
    return;
  }
  const target = args[0].toLowerCase().trim();
  if (!isOutputFormat(target)) {
    await reply(context, chatId, "Invalid format. Choose: text, json, stream-json.", outputFormatKeyboard(context, chatId));
    return;
  }
  const settings = await updateSessionSettings(context, chatId, { outputFormat: target });
  await reply(context, chatId, `Output format set to ${target}.`, createMainKeyboard(settings));
});

command("/json-schema")(async ({ context, chatId, args }) => {
  const current = settingsFor(context, chatId);
  if (!args[0]) {
    await reply(context, chatId, `Current JSON schema: ${current.jsonSchema || "none"}\n\nUse: /json_schema JSON_OR_PATH or /json_schema clear`, createMainKeyboard(current));
    return;
  }
  const target = args.join(" ").trim();
  const jsonSchema = target.toLowerCase() === "clear" ? null : target;
  const settings = await updateSessionSettings(context, chatId, { jsonSchema });
  await reply(context, chatId, `JSON schema ${settings.jsonSchema ? "updated" : "cleared"}.`, createMainKeyboard(settings));
});

command("/log-file")(async ({ context, chatId, args }) => {
  const current = settingsFor(context, chatId);
  if (!args[0]) {
    await reply(context, chatId, `Current log file: ${current.logFile || "none"}\n\nUse: /log_file PATH or /log_file clear`, createMainKeyboard(current));
    return;
  }
  const target = args.join(" ").trim();
  const logFile = target.toLowerCase() === "clear" ? null : target;
  const settings = await updateSessionSettings(context, chatId, { logFile });
  await reply(context, chatId, `Log file ${settings.logFile ? "set to " + settings.logFile : "cleared"}.`, createMainKeyboard(settings));
});

command("/print-timeout")(async ({ context, chatId, args }) => {
  const current = settingsFor(context, chatId);
  if (!args[0]) {
    await reply(context, chatId, `Current print timeout: ${current.printTimeout || "default"}\n\nUse: /print_timeout 10m or /print_timeout clear`, createMainKeyboard(current));
    return;
  }
  const target = args.join(" ").trim();
  const printTimeout = target.toLowerCase() === "clear" ? null : target;
  const settings = await updateSessionSettings(context, chatId, { printTimeout });
  await reply(context, chatId, `Print timeout ${settings.printTimeout ? "set to " + settings.printTimeout : "reset to default"}.`, createMainKeyboard(settings));
});

command("/resume", "/sessions")(async ({ context, chatId, args }) => {
  await showResumeMenu(context, chatId, args[0] ? Math.max(0, Number(args[0]) - 1) : 0);
});

command("/continue")(async ({ context, chatId, args }) => {
  if (!args[0] || args[0].toLowerCase() === "list") {
    await showResumeMenu(context, chatId, 0);
    return;
  }
  if (["on", "off"].includes(args[0].toLowerCase())) {
    const settings = await updateSessionSettings(context, chatId, { continueSession: args[0].toLowerCase() === "on" });
    await reply(context, chatId, `/continue ${settings.continueSession ? "enabled" : "disabled"}.`, createMainKeyboard(settings));
    return;
  }
  await reply(context, chatId, `Use /continue to browse sessions, or /continue on|off to toggle continuation flag.`, createMainKeyboard(settingsFor(context, chatId)));
});

command("/workspace")(async ({ context, chatId, args }) => {
  const currentSettings = settingsFor(context, chatId);
  if (!args[0]) {
    const activeWs = currentSettings.workspace || context.config.agy.workspace;
    const isCustom = Boolean(currentSettings.workspace);
    const text = [
      `📁 <b>Active Workspace:</b> <code>${escapeHtml(activeWs)}</code> ${isCustom ? "(custom)" : "(default)"}`,
      `⚙️ <b>Default Root:</b> <code>${escapeHtml(context.config.agy.workspace)}</code>`,
      `📂 <b>Projects Root:</b> <code>${escapeHtml(context.config.agy.projectsRoot)}</code>\n`,
      "<b>Usage:</b>",
      "• <code>/workspace &lt;name|path&gt;</code> - Switch active workspace to a project directory",
      "• <code>/workspace clear</code> - Revert back to default workspace",
    ].join("\n");
    await replyWithHtml(context, chatId, text, workspaceKeyboard(context, chatId, 0));
    return;
  }

  const sub = args[0].toLowerCase().trim();
  if (sub === "clear" || sub === "reset" || sub === "default") {
    await updateSessionSettings(context, chatId, { workspace: null });
    await context.state.resetSession(chatId, true, false);
    await replyWithHtml(
      context,
      chatId,
      `🔄 <b>Workspace reset to default:</b> <code>${escapeHtml(context.config.agy.workspace)}</code>\n\nA new clean session has been started.`,
      createMainKeyboard(settingsFor(context, chatId))
    );
    return;
  }

  const targetInput = args.join(" ").trim();
  const resolution = resolveWorkspacePath(targetInput, context.config.agy.projectsRoot, context.config.agy.workspace);
  if (!resolution.valid || !resolution.resolvedPath) {
    await replyWithHtml(
      context,
      chatId,
      `⚠️ <b>Workspace error</b>\n\n${resolution.error || "Invalid path."}`,
      createMainKeyboard(currentSettings)
    );
    return;
  }

  await updateSessionSettings(context, chatId, { workspace: resolution.resolvedPath });
  await context.state.resetSession(chatId, true, true);
  await replyWithHtml(
    context,
    chatId,
    `📁 <b>Workspace switched</b>\n\nActive project: <code>${escapeHtml(resolution.resolvedPath)}</code>\n\nA new clean session has been started in this workspace.`,
    createMainKeyboard(settingsFor(context, chatId))
  );
});

command("/stt")(async ({ context, chatId, args }) => {
  const currentSettings = settingsFor(context, chatId);
  if (!args[0]) {
    const provider = currentSettings.sttProvider || context.config.stt?.provider || "none";
    const whisperModel = currentSettings.sttWhisperModel || context.config.stt?.whisperModel || "base";
    const agyModel = currentSettings.sttAgyModel || context.config.stt?.agyModel || "gemini-4-hydrogen-low";
    const geminiModel = currentSettings.sttGeminiModel || context.config.stt?.geminiModel || "gemini-2.5-flash";
    const lang = currentSettings.sttLang || context.config.stt?.language || "de";
    const text = [
      "🎙️ <b>Speech-to-Text (STT) Settings:</b>\n",
      `• <b>Provider:</b> <code>${escapeHtml(provider)}</code>`,
      `• <b>Whisper Model:</b> <code>${escapeHtml(whisperModel)}</code>`,
      `• <b>AGY Model:</b> <code>${escapeHtml(agyModel)}</code>`,
      `• <b>Gemini Model:</b> <code>${escapeHtml(geminiModel)}</code>`,
      `• <b>Language:</b> <code>${escapeHtml(lang)}</code>\n`,
      "<b>Usage:</b>",
      "• <code>/stt provider &lt;whisper-local|gemini|agy|none&gt;</code>",
      "• <code>/stt model &lt;model-name&gt;</code>",
      "• <code>/stt lang &lt;de|en|auto|...&gt;</code>",
    ].join("\n");
    await replyWithHtml(context, chatId, text, sttKeyboard(context, chatId));
    return;
  }

  const sub = args[0].toLowerCase().trim();
  if (sub === "provider") {
    const val = args[1]?.toLowerCase().trim();
    let sttProvider: "whisper-local" | "gemini" | "agy" | "none";
    if (val === "whisper" || val === "whisper-local") {
      sttProvider = "whisper-local";
    } else if (val === "gemini" || val === "gemini-api" || val === "google") {
      sttProvider = "gemini";
    } else if (val === "agy" || val === "antigravity") {
      sttProvider = "agy";
    } else if (val === "none" || val === "off" || val === "disabled") {
      sttProvider = "none";
    } else {
      await reply(context, chatId, "Invalid STT provider. Choose: whisper-local, gemini, agy, none.", sttKeyboard(context, chatId));
      return;
    }
    const updatedSettings = await updateSessionSettings(context, chatId, { sttProvider });
    if (sttProvider === "whisper-local") {
      void warmupWhisperLocal(context.config);
    }
    let replyMsg = `🎙️ STT provider set to <code>${sttProvider}</code>.`;
    if (sttProvider === "whisper-local" && !isWhisperInstalled(context.config.stt.whisperBin)) {
      replyMsg += `\n\n⚠️ <i>Hinweis: Das Binary <code>${escapeHtml(context.config.stt.whisperBin || "whisper")}</code> ist im System nicht auffindbar. Bitte Whisper installieren oder Konfiguration prüfen.</i>`;
    }
    await replyWithHtml(context, chatId, replyMsg, createMainKeyboard(updatedSettings));
    return;
  }

  if (sub === "model") {
    const val = args[1]?.trim();
    if (!val) {
      await reply(context, chatId, "Please specify a model name. E.g. <code>/stt model base</code> or <code>/stt model gemini-2.5-flash</code>.", sttKeyboard(context, chatId));
      return;
    }
    if (currentSettings.sttProvider === "whisper-local") {
      const updatedSettings = await updateSessionSettings(context, chatId, { sttWhisperModel: val });
      await replyWithHtml(context, chatId, `🧠 Whisper STT model set to <code>${escapeHtml(val)}</code>.`, createMainKeyboard(updatedSettings));
    } else if (currentSettings.sttProvider === "gemini") {
      const updatedSettings = await updateSessionSettings(context, chatId, { sttGeminiModel: val });
      await replyWithHtml(context, chatId, `✨ Gemini STT model set to <code>${escapeHtml(val)}</code>.`, createMainKeyboard(updatedSettings));
    } else {
      const updatedSettings = await updateSessionSettings(context, chatId, { sttAgyModel: val });
      await replyWithHtml(context, chatId, `🤖 AGY STT model set to <code>${escapeHtml(val)}</code>.`, createMainKeyboard(updatedSettings));
    }
    return;
  }

  if (sub === "lang" || sub === "language") {
    const val = args[1]?.toLowerCase().trim();
    if (!val) {
      await reply(context, chatId, "Please specify a language code. E.g. <code>/stt lang de</code> or <code>/stt lang auto</code>.", sttKeyboard(context, chatId));
      return;
    }
    const updatedSettings = await updateSessionSettings(context, chatId, { sttLang: val });
    await replyWithHtml(context, chatId, `🌐 STT language set to <code>${escapeHtml(val)}</code>.`, createMainKeyboard(updatedSettings));
    return;
  }

  await reply(context, chatId, "Unknown STT option. Use <code>/stt</code> to view settings and options.", sttKeyboard(context, chatId));
});

command("/tts")(async ({ context, chatId, args }) => {
  const currentSettings = settingsFor(context, chatId);
  if (args.length === 0) {
    const mode = currentSettings.ttsMode || "off";
    const voice = currentSettings.ttsVoice || "de-DE-ConradNeural";
    const text = [
      "🔊 <b>Text-to-Speech (TTS) Voice Output Settings:</b>\n",
      `• <b>Mode:</b> <code>${escapeHtml(mode)}</code>`,
      `• <b>Voice:</b> <code>${escapeHtml(voice)}</code>\n`,
      "<b>Modes:</b>",
      "• <code>off</code>: No voice answers",
      "• <code>auto</code>: Voice answer only when prompt was a voice note",
      "• <code>voice-only</code>: Voice answer only (no text)",
      "• <code>voice-and-text</code>: Both voice note and text answer\n",
      "<b>Usage:</b>",
      "• <code>/tts mode &lt;off|auto|voice-only|voice-and-text&gt;</code>",
      "• <code>/tts voice &lt;voice-name&gt;</code>",
    ].join("\n");
    await replyWithHtml(context, chatId, text, ttsKeyboard(context, chatId));
    return;
  }

  const sub = args[0].toLowerCase().trim();
  if (sub === "mode") {
    const val = args[1]?.toLowerCase().trim();
    if (["off", "voice-only", "voice-and-text", "auto"].includes(val)) {
      const updatedSettings = await updateSessionSettings(context, chatId, { ttsMode: val as any });
      await replyWithHtml(context, chatId, `🔊 TTS mode set to <code>${val}</code>.`, createMainKeyboard(updatedSettings));
      return;
    }
    await reply(context, chatId, "Invalid TTS mode. Choose: off, auto, voice-only, voice-and-text.", ttsKeyboard(context, chatId));
    return;
  }

  if (sub === "voice") {
    const val = args.slice(1).join(" ").trim();
    if (!val) {
      await reply(context, chatId, "Please specify a voice name. E.g. <code>/tts voice de-DE-ConradNeural</code>.", ttsKeyboard(context, chatId));
      return;
    }
    const updatedSettings = await updateSessionSettings(context, chatId, { ttsVoice: val });
    await replyWithHtml(context, chatId, `🗣️ TTS voice set to <code>${escapeHtml(val)}</code>.`, createMainKeyboard(updatedSettings));
    return;
  }

  await reply(context, chatId, "Unknown TTS option. Use <code>/tts</code> to view settings and options.", ttsKeyboard(context, chatId));
});

command("/new-project", "/disable-slash-commands")(async ({ context, chatId, command, args }) => {
  const key = command === "/new-project" ? "newProject" : "disableSlashCommands";
  const settings = settingsFor(context, chatId);
  if (!args[0]) {
    await reply(context, chatId, `${command}: ${settings[key] ? "on" : "off"}\n${sessionOptionUsage(command.slice(1))}`, createMainKeyboard(settings));
    return;
  }
  if (["on", "off"].includes(args[0].toLowerCase())) {
    const enabled = args[0].toLowerCase() === "on";
    const updated = await updateSessionSettings(context, chatId, { [key]: enabled });
    await reply(context, chatId, `${command} ${updated[key] ? "enabled" : "disabled"}.`, createMainKeyboard(updated));
    return;
  }
  await reply(context, chatId, `Use on or off.\n${sessionOptionUsage(command.slice(1))}`, createMainKeyboard(settings));
});

command("/agents")(async ({ context, chatId }) => {
  await reply(context, chatId, "Loading AGY agents...", createMainKeyboard(settingsFor(context, chatId)));
  const output = await runAgyCommand(context.config.agy, ["agents"]).catch((error) => `Could not read AGY agents: ${(error as Error).message}`);
  await reply(context, chatId, `AGY agents\n\n${output || "No custom agents available."}`, createMainKeyboard(settingsFor(context, chatId)));
});

command("/changelog")(async ({ context, chatId }) => {
  const output = await runAgyCommand(context.config.agy, ["changelog"]).catch((error) => `Could not read AGY changelog: ${(error as Error).message}`);
  await reply(context, chatId, `AGY changelog\n\n${output}`, createMainKeyboard(settingsFor(context, chatId)));
});

command("/plugins")(async ({ context, chatId }) => {
  const output = await runAgyCommand(context.config.agy, ["plugins", "list"]).catch((error) => `Could not read AGY plugins: ${(error as Error).message}`);
  await reply(context, chatId, `AGY plugins\n\n${output || "No imported plugins."}`, createMainKeyboard(settingsFor(context, chatId)));
});

command("/skills")(async ({ context, chatId, args }) => {
  void context.telegram.sendChatAction(chatId, "typing").catch(() => undefined);
  await handleSkillsCommand(context, chatId, args.join(" ").trim() || undefined);
});

command("/mcp")(async ({ context, chatId, args }) => {
  if (args.length > 0 && ["add", "remove", "enable", "disable"].includes(args[0])) {
    await runCustomAgy(context, chatId, ["mcp", ...args]);
    return;
  }
  void context.telegram.sendChatAction(chatId, "typing").catch(() => undefined);
  await handleMcpCommand(context, chatId);
});

command("/cli-help")(async ({ context, chatId }) => {
  const output = await runAgyCommand(context.config.agy, ["--help"]).catch((error) => `Could not read AGY help: ${(error as Error).message}`);
  await reply(context, chatId, `AGY CLI help\n\n${output}`, createMainKeyboard(settingsFor(context, chatId)));
});

command("/version")(async ({ context, chatId }) => {
  const output = await runAgyCommand(context.config.agy, ["--version"]).catch((error) => `Could not read AGY version: ${(error as Error).message}`);
  await reply(context, chatId, `AGY version: ${output}`, createMainKeyboard(settingsFor(context, chatId)));
});

command("/session")(async ({ context, chatId }) => {
  await reply(context, chatId, sessionText(context, chatId), createMainKeyboard(settingsFor(context, chatId)));
});

command("/usage", "/quota")(async ({ context, chatId }) => enqueueJob(context, chatId, { kind: "usage" }));

command("/credits")(async ({ context, chatId }) => enqueueJob(context, chatId, { kind: "credits" }));

command("/context")(async ({ context, chatId }) => enqueueJob(context, chatId, { kind: "context" }));

command("/tokens")(async ({ context, chatId }) => {
  await reply(context, chatId, usageReport(context, chatId), createMainKeyboard(settingsFor(context, chatId)));
});

command("/status")(async ({ context, chatId }) => {
  const status = context.queue.statusForChat(chatId);
  await reply(context, chatId, `Status: ${status.active ? `running (${status.active.id})` : "idle"}\nQueued for this chat: ${status.queued}\nTotal queued: ${status.totalQueued}`, createMainKeyboard(settingsFor(context, chatId)));
});

command("/cancel", "/kill", "/stop")(async ({ context, chatId }) => {
  const result = cancelChatTasks(context, chatId);
  await reply(context, chatId, formatCancelFeedback(result), createMainKeyboard(settingsFor(context, chatId)));
});

command("/learn")(async ({ context, chatId, args }) => {
  const promptText = args.length > 0
    ? `/learn ${args.join(" ")}`
    : "Please analyze our recent conversation and derive persistent rules or skills using /learn.";
  enqueueJob(context, chatId, { prompt: promptText, kind: "prompt" });
});

command("/compact")(async ({ context, chatId, args }) => {
  enqueueJob(context, chatId, {
    kind: "compact",
    prompt: args.length > 0 ? args.join(" ") : undefined,
  });
});

command("/autocompact")(async ({ context, chatId, args }) => {
  const sub = args[0]?.toLowerCase().trim();
  if (!sub || sub === "status") {
    await replyWithHtml(context, chatId, autoCompactStatusHtml(context, chatId), autoCompactKeyboard(context, chatId));
    return;
  }
  if (sub === "off" || sub === "0" || sub === "false" || sub === "disable") {
    await setAutoCompactSettings(context, chatId, { autoCompact: false });
    await replyWithHtml(context, chatId, autoCompactStatusHtml(context, chatId), autoCompactKeyboard(context, chatId));
    return;
  }
  if (sub === "on" || sub === "1" || sub === "true" || sub === "enable") {
    let thresholdPct: number | undefined;
    let idleMinutes: number | undefined;
    if (args[1] !== undefined) {
      const rawPct = args[1].trim().replace(/%$/, "");
      if (!/^\d+$/.test(rawPct) || Number.parseInt(rawPct, 10) <= 0) {
        await replyWithHtml(
          context,
          chatId,
          "⚠️ Invalid threshold percentage.\n\nUsage: <code>/autocompact on [pct] [idle_min]</code> (e.g. <code>/autocompact on 60 120</code>)",
          autoCompactKeyboard(context, chatId)
        );
        return;
      }
      thresholdPct = Number.parseInt(rawPct, 10);
    }
    if (args[2] !== undefined) {
      const rawIdle = args[2].trim().replace(/m$/i, "");
      if (!/^\d+$/.test(rawIdle)) {
        await replyWithHtml(
          context,
          chatId,
          "⚠️ Invalid idle minutes.\n\nUsage: <code>/autocompact on [pct] [idle_min]</code> (e.g. <code>/autocompact on 60 120</code>)",
          autoCompactKeyboard(context, chatId)
        );
        return;
      }
      idleMinutes = Number.parseInt(rawIdle, 10);
    }
    await setAutoCompactSettings(context, chatId, {
      autoCompact: true,
      autoCompactThresholdPct: thresholdPct,
      autoCompactIdleMinutes: idleMinutes,
    });
    await replyWithHtml(context, chatId, autoCompactStatusHtml(context, chatId), autoCompactKeyboard(context, chatId));
    return;
  }
  await replyWithHtml(
    context,
    chatId,
    "Usage: <code>/autocompact</code>, <code>/autocompact on [pct] [idle_min]</code>, or <code>/autocompact off</code>.",
    autoCompactKeyboard(context, chatId)
  );
});

command("/autotopic", "/auto_topic", "/autotopicrename")(async ({ context, chatId, args }) => {
  const settings = settingsFor(context, chatId);
  const target = args[0]?.toLowerCase().trim();
  if (target === "on" || target === "1" || target === "true" || target === "enable") {
    const updated = await updateSessionSettings(context, chatId, { autoTopicRename: true });
    await replyWithHtml(context, chatId, "🏷️ <b>Auto Topic Rename enabled</b> for this chat/topic.\n\nAfter turn 1, the topic will be automatically named with a concise 1-emoji label.", createMainKeyboard(updated));
    return;
  }
  if (target === "off" || target === "0" || target === "false" || target === "disable") {
    const updated = await updateSessionSettings(context, chatId, { autoTopicRename: false });
    await replyWithHtml(context, chatId, "🏷️ <b>Auto Topic Rename disabled</b> for this chat/topic.\n\nTopics will not be automatically renamed.", createMainKeyboard(updated));
    return;
  }
  const session = context.state.session(chatId);
  const currentStatus = settings.autoTopicRename ? "enabled" : "disabled";
  const defaultStatus = context.config.telegram?.autoTopicRename ? "enabled" : "disabled";
  const { threadId } = resolveEffectiveForumThreadId(chatId, context.config.telegram?.enableTopics);
  const namingModel = resolveAutoTopicModel(context.config, settings.model);
  const resetTarget = threadId !== undefined
    ? formatDefaultTopicResetName(threadId, context.config.telegram?.topicResetPrefix)
    : "n/a (1:1 chat)";
  const renamedInSession = session?.hasAutoRenamedTopic ? "yes (resets on /new)" : "no";

  const statusLines = [
    `🏷️ <b>Auto Topic Rename is currently ${currentStatus}</b>.\n`,
    `• <b>Session state:</b> <code>${escapeHtml(currentStatus)}</code> (default: <code>${escapeHtml(defaultStatus)}</code>)`,
    `• <b>Forum topic:</b> <code>${threadId !== undefined ? `#${threadId}` : "none"}</code>`,
    `• <b>Renamed in session:</b> <code>${escapeHtml(renamedInSession)}</code>`,
    `• <b>Reset name on /new:</b> <code>${escapeHtml(resetTarget)}</code>`,
    `• <b>Naming model:</b> <code>${escapeHtml(namingModel)}</code>\n`,
    "Use <code>/autotopic on</code>, <code>/autotopic off</code>, or <code>/autotopic status</code>.",
  ];
  await replyWithHtml(
    context,
    chatId,
    statusLines.join("\n"),
    createMainKeyboard(settings)
  );
});

command("/diff")(async ({ context, chatId }) => {
  await handleDiffCommand(context, chatId);
});

command("/title", "/rename")(async ({ context, chatId, args }) => {
  await handleTitleCommand(context, chatId, args.join(" "));
});

command("/btw")(async ({ context, chatId, args }) => {
  await handleBtwCommand(context, chatId, args.join(" "));
});

command("/fork", "/branch")(async ({ context, chatId, args }) => {
  await handleForkCommand(context, chatId, args.join(" "));
});

command("/rewind", "/undo")(async ({ context, chatId, args }) => {
  await handleRewindCommand(context, chatId, args.join(" "));
});

command("/cron")(async ({ context, message, chatId, args }) => {
  await handleCronCommand(context, message, chatId, args);
});

command("/agy-confirm")(async ({ context, chatId }) => {
  const pending = context.pendingDangerousCommands.get(String(chatId));
  if (pending) {
    await runCustomAgy(context, chatId, pending, true);
    return;
  }
  if (await confirmPendingCronJob(context, chatId)) {
    return;
  }
  const msg = context.config.cron?.enabled
    ? "There is no pending dangerous AGY command or scheduled task confirmation (confirmations expire after 5 minutes or on bot restart)."
    : "There is no pending dangerous AGY command.";
  await reply(context, chatId, msg, createMainKeyboard(settingsFor(context, chatId)));
});

export async function handleCommand(context: AppContext, message: TelegramMessage, command: string, args: string[]): Promise<boolean> {
  const handler = registry.get(command);
  if (!handler) return false;
  const sessionKey = message.message_thread_id ? `${message.chat.id}:${message.message_thread_id}` : String(message.chat.id);
  await handler({ context, message, chatId: sessionKey, args, command });
  return true;
}

/** Sorted list of every registered slash command (useful for diagnostics/tests). */
export function registeredCommands(): string[] {
  return [...registry.keys()].sort();
}
