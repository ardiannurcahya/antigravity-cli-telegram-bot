import { formatRelativeTime } from "../db.js";
import type { AppContext } from "../context.js";
import { runAgyCommand } from "../agy-runner.js";
import { createMainKeyboard } from "../keyboards.js";
import {
  backKeyboard,
  cliOptionsKeyboard,
  cliToolsKeyboard,
  effortKeyboard,
  mainInlineKeyboard,
  menuProfileKeyboard,
  modeKeyboard,
  modeSandboxKeyboard,
  modelKeyboard,
  orchestratorKeyboard,
  outputFormatKeyboard,
  resumeKeyboard,
  sandboxKeyboard,
  sttKeyboard,
  sttLangKeyboard,
  sttProviderKeyboard,
  sttWhisperModelKeyboard,
  telemetryKeyboard,
  ttsKeyboard,
  ttsModeKeyboard,
  ttsVoiceKeyboard,
  button,
  verboseKeyboard,
  voiceSettingsKeyboard,
  workspaceKeyboard,
} from "./inline-keyboards.js";
import { orchestratorPanelHtml, resumeMessageText, sessionText, settingsText } from "./messages.js";
import { reply, replyWithHtml } from "./reply.js";
import { enqueueJob } from "../usecases/enqueue.js";
import { activateOrchestrator, refreshModels } from "../usecases/model-selection.js";
import { showSaveDefaultScopePrompt } from "../usecases/default-settings.js";
import { showTopicProfile } from "../usecases/topic-defaults.js";
import { handleSkillsCommand } from "../usecases/skills-command.js";
import { handleMcpCommand } from "../usecases/mcp-command.js";
import { settingsFor } from "../domain/settings.js";
import type { ChatId, InlineKeyboardMarkup } from "../types.js";

export function showMain(context: AppContext, chatId: ChatId, messageId?: number): Promise<void> {
  return showMainInternal(context, chatId, messageId);
}

async function showMainInternal(context: AppContext, chatId: ChatId, messageId?: number): Promise<void> {
  const text = "⚙️ AGY Control Panel";
  const keyboard = mainInlineKeyboard(context, chatId);
  if (messageId) {
    await context.telegram.editMessageText(chatId, messageId, text, keyboard);
    await context.state.setSession(chatId, { lastMenuMessageId: messageId, activeMenuScreen: "main" });
  } else {
    try {
      const sent = await context.telegram.sendMessage(chatId, text, keyboard);
      if (sent?.message_id) {
        await context.state.setSession(chatId, { lastMenuMessageId: sent.message_id, activeMenuScreen: "main" });
      }
    } catch {
      await reply(context, chatId, text, keyboard);
    }
  }
}

export async function refreshActiveMenu(context: AppContext, chatId: ChatId): Promise<void> {
  const session = context.state.session(chatId);
  if (!session?.lastMenuMessageId || !session.activeMenuScreen) return;
  let keyboard: InlineKeyboardMarkup | undefined;
  if (session.activeMenuScreen === "main") {
    keyboard = mainInlineKeyboard(context, chatId);
  } else if (session.activeMenuScreen === "clitools") {
    keyboard = cliToolsKeyboard(context, chatId);
  } else if (session.activeMenuScreen === "modesandbox") {
    keyboard = modeSandboxKeyboard(context, chatId);
  }
  if (!keyboard) return;
  try {
    await context.telegram.editMessageReplyMarkup(chatId, session.lastMenuMessageId, keyboard);
  } catch {
    // Silently ignore if message cannot be modified or was deleted
  }
}

export async function showResumeMenu(context: AppContext, chatId: ChatId, page = 0, messageId?: number): Promise<void> {
  const pageData = context.convDb.getConversations(page, 5);
  const text = resumeMessageText(pageData);
  const keyboard = resumeKeyboard(pageData.page, pageData.totalPages, pageData.items);
  if (messageId) {
    try {
      await context.telegram.editMessageText(chatId, messageId, text, keyboard, "HTML");
    } catch {
      await context.telegram.editMessageText(chatId, messageId, text.replace(/<[^>]+>/g, ""), keyboard).catch(() => undefined);
    }
  } else {
    await replyWithHtml(context, chatId, text, keyboard);
  }
}

export type CliCommand = "models" | "agents" | "changelog" | "plugins" | "help" | "version" | "mcp" | "skills";
export const CLI_COMMANDS: CliCommand[] = ["models", "agents", "changelog", "plugins", "help", "version", "mcp", "skills"];

export function cliCommandArgs(command: CliCommand): string[] {
  if (command === "models") return ["models"];
  if (command === "agents") return ["agents"];
  if (command === "changelog") return ["changelog"];
  if (command === "plugins") return ["plugins", "list"];
  if (command === "mcp") return ["mcp", "list"];
  if (command === "skills") return ["--print", "/skills"];
  if (command === "version") return ["--version"];
  return ["--help"];
}

export async function cliOutput(context: AppContext, chatId: ChatId, messageId: number, command: CliCommand): Promise<void> {
  if (command === "skills") {
    await context.telegram.editMessageText(chatId, messageId, "Loading AGY skills...");
    await handleSkillsCommand(context, chatId, undefined, messageId);
    return;
  }
  if (command === "mcp") {
    await context.telegram.editMessageText(chatId, messageId, "Reading MCP servers...");
    await handleMcpCommand(context, chatId, messageId);
    return;
  }
  await context.telegram.editMessageText(chatId, messageId, `Running agy ${cliCommandArgs(command).join(" ")}...`);
  try {
    const output = await runAgyCommand(context.config.agy, cliCommandArgs(command));
    const title = command === "help" ? "AGY CLI help" : `AGY ${command}`;
    await reply(context, chatId, `${title}\n\n${output}`, createMainKeyboard(settingsFor(context, chatId)));
  } catch (error) {
    await reply(context, chatId, `Could not read AGY ${command}: ${(error as Error).message}`, createMainKeyboard(settingsFor(context, chatId)));
  }
}

export async function showCliOption(context: AppContext, chatId: ChatId, messageId: number, option: string): Promise<void> {
  const examples: Record<string, string> = {
    project: "/agy --project PROJECT --print \"prompt\"",
    agent: "/agy --agent NAME --print \"prompt\"",
    continue: "/agy --continue --print \"prompt\"",
    "new-project": "/agy --new-project --print \"prompt\"",
    "output-format": "/agy --output-format text --print \"prompt\"",
    "disable-slash": "/agy --disable-slash-commands --print \"prompt\"",
    "add-dir": "/agy --add-dir /path --print \"prompt\"",
    "json-schema": "/agy --json-schema '{\"type\":\"object\"}' --print \"prompt\"",
    "log-file": "/agy --log-file /path/log --print \"prompt\"",
    "print-timeout": "/agy --print-timeout 10m --print \"prompt\"",
    conversation: "/agy --conversation CONVERSATION_ID --print \"prompt\"",
    prompt: "/agy --print \"prompt\" --output-format stream-json",
  };
  await context.telegram.editMessageText(chatId, messageId, `Use this custom command:\n\n${examples[option] || "/agy --help"}`, backKeyboard());
}

export async function showOrchestratorMenu(context: AppContext, chatId: ChatId, messageId?: number): Promise<void> {
  await refreshModels(context);
  const activated = await activateOrchestrator(context, chatId);
  if (!activated) {
    const msg = "Orchestrator is not allowed by AGY_ALLOWED_MODELS.";
    if (messageId) {
      await context.telegram.editMessageText(chatId, messageId, msg, backKeyboard()).catch(() => undefined);
    } else {
      await reply(context, chatId, msg, createMainKeyboard(settingsFor(context, chatId)));
    }
    return;
  }
  const html = orchestratorPanelHtml(context, chatId);
  const keyboard = orchestratorKeyboard(context, chatId);
  if (messageId) {
    await context.telegram.editMessageText(chatId, messageId, html, keyboard, "HTML").catch(() => undefined);
  } else {
    await replyWithHtml(context, chatId, html, keyboard);
  }
}

export async function showMenu(context: AppContext, chatId: ChatId, messageId: number, kind: string, page = 0): Promise<void> {
  if (kind === "main") return showMain(context, chatId, messageId);
  if (kind === "topic") return showTopicProfile(context, chatId, messageId);
  if (kind === "savedefault") return showSaveDefaultScopePrompt(context, chatId, messageId);
  await context.state.setSession(chatId, { activeMenuScreen: kind });
  if (kind === "orchestrator") return showOrchestratorMenu(context, chatId, messageId);
  if (kind === "model" || kind === "models") {
    await refreshModels(context);
    return context.telegram.editMessageText(chatId, messageId, "Select a model:", modelKeyboard(context, chatId, page));
  }
  if (kind === "effort") return context.telegram.editMessageText(chatId, messageId, "Select reasoning effort:", effortKeyboard(context, chatId));
  if (kind === "mode") return context.telegram.editMessageText(chatId, messageId, "Select execution mode:", modeKeyboard(context, chatId));
  if (kind === "sandbox") return context.telegram.editMessageText(chatId, messageId, `Sandbox is ${settingsFor(context, chatId).sandbox ? "enabled" : "disabled"}.`, sandboxKeyboard(context, chatId));
  if (kind === "verbose") return context.telegram.editMessageText(chatId, messageId, "Select progress verbosity during execution:", verboseKeyboard(context, chatId));
  if (kind === "telemetry") return context.telegram.editMessageText(chatId, messageId, "Select post-prompt telemetry display mode:", telemetryKeyboard(context, chatId));
  if (kind === "workspace" || kind === "workspaces") return context.telegram.editMessageText(chatId, messageId, "Select a project workspace:", workspaceKeyboard(context, chatId, page));
  if (kind === "session") return context.telegram.editMessageText(chatId, messageId, sessionText(context, chatId), backKeyboard());
  if (kind === "resume") return showResumeMenu(context, chatId, page, messageId);
  if (kind === "usage") { enqueueJob(context, chatId, { kind: "usage" }); return; }
  if (kind === "credits") { enqueueJob(context, chatId, { kind: "credits" }); return; }
  if (kind === "cli") return context.telegram.editMessageText(chatId, messageId, "All AGY CLI flags are available with /agy. Common session flags can be set here; options that need a path or value have a command example.", cliOptionsKeyboard(context, chatId));
  if (kind === "output") return context.telegram.editMessageText(chatId, messageId, "Select the output format used by future normal prompts:", outputFormatKeyboard(context, chatId));
  if (kind === "custom") return context.telegram.editMessageText(chatId, messageId, "Custom AGY command\n\nUse /agy followed by any non-interactive AGY arguments. Example:\n/agy --print \"Explain this project\" --output-format text\n\nInteractive TTY mode is unavailable through Telegram.", backKeyboard());
  if (kind === "plugins") return context.telegram.editMessageText(chatId, messageId, "Plugin commands\n\nRead-only:\n/agy plugin list\n\nMutating commands require /agy-confirm after the bot asks for confirmation:\n/agy plugin install NAME\n/agy plugin uninstall NAME\n/agy plugin enable NAME\n/agy plugin disable NAME\n/agy update", backKeyboard());
  if (kind === "mcp") {
    return context.telegram.editMessageText(
      chatId,
      messageId,
      "<b>MCP Servers (Model Context Protocol)</b>\n\nRead-only:\n• <code>/mcp</code> or <code>/agy mcp list</code>\n\nMutating commands (require confirmation via /agy-confirm):\n• <code>/agy mcp enable &lt;name&gt;</code>\n• <code>/agy mcp disable &lt;name&gt;</code>\n• <code>/agy mcp add &lt;name&gt; &lt;command&gt;</code>\n• <code>/agy mcp remove &lt;name&gt;</code>",
      {
        inline_keyboard: [
          [button("📋 List MCP Servers", "cli:mcp")],
          [button("‹ Back", "menu:clitools")],
        ],
      },
      "HTML"
    );
  }
  if (kind === "skills") {
    await handleSkillsCommand(context, chatId, undefined, messageId);
    return;
  }
  if (kind === "profile") {
    const current = settingsFor(context, chatId).menuProfile || "mixed";
    return context.telegram.editMessageText(chatId, messageId, `<b>Menu Profile</b>\n\nChoose the interface density and button layout for <code>/menu</code>:\n\n• <b>Mixed</b>: Balanced 4-row layout (default)\n• <b>Daily</b>: Minimalist 3-row layout for fast chat & voice\n• <b>Dev</b>: 5-row layout with Workspace, Modes, CLI & Context`, menuProfileKeyboard(current), "HTML");
  }
  if (kind === "modesandbox") return context.telegram.editMessageText(chatId, messageId, "Configure execution mode, sandbox, verbosity, and session details:", modeSandboxKeyboard(context, chatId));
  if (kind === "clitools") return context.telegram.editMessageText(chatId, messageId, "CLI options, telemetry, and system maintenance:", cliToolsKeyboard(context, chatId));
  if (kind === "voice") return context.telegram.editMessageText(chatId, messageId, "Configure Speech-to-Text (STT) and Text-to-Speech (TTS):", voiceSettingsKeyboard(context, chatId));
  if (kind === "stt") return context.telegram.editMessageText(chatId, messageId, "Select STT option to configure:", sttKeyboard(context, chatId));
  if (kind === "stt:provider") return context.telegram.editMessageText(chatId, messageId, "Select STT provider:", sttProviderKeyboard(context, chatId));
  if (kind === "stt:whisper") return context.telegram.editMessageText(chatId, messageId, "Select Whisper model:", sttWhisperModelKeyboard(context, chatId));
  if (kind === "stt:lang") return context.telegram.editMessageText(chatId, messageId, "Select STT language:", sttLangKeyboard(context, chatId));
  if (kind === "tts") return context.telegram.editMessageText(chatId, messageId, "Select TTS option to configure:", ttsKeyboard(context, chatId));
  if (kind === "tts:mode") return context.telegram.editMessageText(chatId, messageId, "Select TTS response mode:", ttsModeKeyboard(context, chatId));
  if (kind === "tts:voice") return context.telegram.editMessageText(chatId, messageId, "Select TTS voice:", ttsVoiceKeyboard(context, chatId));
}
