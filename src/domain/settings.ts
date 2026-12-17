import { isEffort, isMode, isVerbose, isMenuProfile } from "../config.js";
import { getActiveModels, getModelMaxContext, modelLabel } from "../models.js";
import type { AppContext } from "../context.js";
import type { ChatId, ModelOption, SessionSettings } from "../types.js";

export type SettingsOutputFormat = NonNullable<SessionSettings["outputFormat"]>;

export function isModelAllowed(context: Pick<AppContext, "config">, modelId: string): boolean {
  const { allowedModels, allowedModelsExplicit } = context.config.agy;
  if (allowedModelsExplicit !== false && allowedModels.length > 0) {
    return allowedModels.includes(modelId);
  }
  return getActiveModels().some((model) => model.id === modelId) || allowedModels.includes(modelId);
}

export function getAvailableModels(context: Pick<AppContext, "config" | "state">, chatId?: ChatId): ModelOption[] {
  const byId = new Map<string, ModelOption>();
  const register = (id: string) => {
    const trimmed = id.trim();
    if (!trimmed || byId.has(trimmed)) return;
    byId.set(trimmed, {
      id: trimmed,
      label: modelLabel(trimmed),
      maxContextWindow: getModelMaxContext(trimmed),
    });
  };
  if (context.config.agy.model) register(context.config.agy.model);
  if (chatId !== undefined) {
    const storedModel = context.state.session(chatId)?.settings?.model;
    if (typeof storedModel === "string") register(storedModel);
  }
  for (const id of context.config.agy.allowedModels) register(id);
  for (const model of getActiveModels()) {
    if (!byId.has(model.id)) byId.set(model.id, model);
  }
  return [...byId.values()].filter((model) => isModelAllowed(context, model.id));
}

export function settingsFor(context: AppContext, chatId: ChatId): SessionSettings {
  const config = context.config;
  const defaults: SessionSettings = {
    model: config.agy.model || null,
    effort: config.agy.effort,
    orchestratorPlanner: config.agy.orchestratorPlanner || null,
    orchestratorExecutor: config.agy.orchestratorExecutor || null,
    mode: config.agy.mode,
    sandbox: config.agy.sandbox,
    menuProfile: config.telegram.menuProfile || "mixed",
    agent: config.agy.agent || null, project: config.agy.project || null, addDirs: [], continueSession: false,
    newProject: false, disableSlashCommands: false, jsonSchema: null, logFile: null, outputFormat: "stream-json",
    printTimeout: null, verbose: config.telegram.verbose || "detailed",
    workspace: null,
    sttProvider: config.stt?.provider ?? "none",
    sttWhisperModel: config.stt?.whisperModel ?? "base",
    sttAgyModel: config.stt?.agyModel ?? "gemini-4-hydrogen-low",
    sttGeminiModel: config.stt?.geminiModel ?? "gemini-2.5-flash",
    sttLang: config.stt?.language ?? "en",
    ttsMode: config.tts?.mode ?? "off",
    ttsVoice: config.tts?.voice ?? "en-US-AndrewMultilingualNeural",
    autoTopicRename: config.telegram.autoTopicRename ?? false,
  };
  const stored = context.state.session(chatId)?.settings || {};
  const defaultPlanner = defaults.orchestratorPlanner && isModelAllowed(context, defaults.orchestratorPlanner)
    ? defaults.orchestratorPlanner
    : null;
  const defaultExecutor = defaults.orchestratorExecutor && isModelAllowed(context, defaults.orchestratorExecutor)
    ? defaults.orchestratorExecutor
    : null;
  const resolveOrchestratorRole = (hasKey: boolean, raw: unknown, fallback: string | null): string | null => {
    if (hasKey) {
      if (raw === null) return null;
      if (typeof raw === "string" && raw.trim() && isModelAllowed(context, raw.trim())) {
        return raw.trim();
      }
    }
    return fallback;
  };
  const settings: SessionSettings = {
    model: typeof stored.model === "string" && isModelAllowed(context, stored.model) ? stored.model : defaults.model,
    effort: typeof stored.effort === "string" && isEffort(stored.effort) ? stored.effort : defaults.effort,
    orchestratorPlanner: resolveOrchestratorRole(
      Object.prototype.hasOwnProperty.call(stored, "orchestratorPlanner"),
      stored.orchestratorPlanner,
      defaultPlanner
    ),
    orchestratorExecutor: resolveOrchestratorRole(
      Object.prototype.hasOwnProperty.call(stored, "orchestratorExecutor"),
      stored.orchestratorExecutor,
      defaultExecutor
    ),
    mode: typeof stored.mode === "string" && isMode(stored.mode) ? stored.mode : defaults.mode,
    sandbox: typeof stored.sandbox === "boolean" ? stored.sandbox : defaults.sandbox,
    menuProfile: typeof stored.menuProfile === "string" && isMenuProfile(stored.menuProfile) ? stored.menuProfile : defaults.menuProfile,
    agent: typeof stored.agent === "string" && stored.agent.trim() ? stored.agent.trim() : defaults.agent,
    project: typeof stored.project === "string" && stored.project.trim() ? stored.project.trim() : defaults.project,
    addDirs: Array.isArray(stored.addDirs) ? stored.addDirs.filter((value): value is string => typeof value === "string" && !!value.trim()).map((value) => value.trim()) : [],
    continueSession: stored.continueSession === true,
    newProject: stored.newProject === true,
    disableSlashCommands: stored.disableSlashCommands === true,
    jsonSchema: typeof stored.jsonSchema === "string" && stored.jsonSchema.trim() ? stored.jsonSchema : null,
    logFile: typeof stored.logFile === "string" && stored.logFile.trim() ? stored.logFile : null,
    outputFormat: stored.outputFormat === "text" || stored.outputFormat === "json" || stored.outputFormat === "stream-json" ? stored.outputFormat : defaults.outputFormat,
    printTimeout: typeof stored.printTimeout === "string" && stored.printTimeout.trim() ? stored.printTimeout.trim() : null,
    verbose: typeof stored.verbose === "string" && isVerbose(stored.verbose) ? stored.verbose : defaults.verbose,
    workspace: typeof stored.workspace === "string" && stored.workspace.trim() ? stored.workspace.trim() : defaults.workspace,
    sttProvider: stored.sttProvider === "agy" || stored.sttProvider === "whisper-local" || stored.sttProvider === "gemini" || stored.sttProvider === "none" ? stored.sttProvider : defaults.sttProvider,
    sttWhisperModel: typeof stored.sttWhisperModel === "string" && stored.sttWhisperModel.trim() ? stored.sttWhisperModel.trim() : defaults.sttWhisperModel,
    sttAgyModel: typeof stored.sttAgyModel === "string" && stored.sttAgyModel.trim() ? stored.sttAgyModel.trim() : defaults.sttAgyModel,
    sttGeminiModel: typeof stored.sttGeminiModel === "string" && stored.sttGeminiModel.trim() ? stored.sttGeminiModel.trim() : defaults.sttGeminiModel,
    sttLang: typeof stored.sttLang === "string" && stored.sttLang.trim() ? stored.sttLang.trim() : defaults.sttLang,
    ttsMode: stored.ttsMode === "off" || stored.ttsMode === "voice-only" || stored.ttsMode === "voice-and-text" || stored.ttsMode === "auto" ? stored.ttsMode : defaults.ttsMode,
    ttsVoice: typeof stored.ttsVoice === "string" && stored.ttsVoice.trim() ? stored.ttsVoice.trim() : defaults.ttsVoice,
    autoTopicRename: typeof stored.autoTopicRename === "boolean" ? stored.autoTopicRename : defaults.autoTopicRename,
  };
  if (config.agy.sandbox && !config.agy.allowSandboxDisable) settings.sandbox = true;
  return settings;
}

export function effectiveWorkspaceFor(context: AppContext, chatId: ChatId): string {
  const custom = settingsFor(context, chatId).workspace;
  return custom || context.config.agy.workspace;
}

export async function saveSettings(context: AppContext, chatId: ChatId, settings: SessionSettings): Promise<void> {
  await context.state.setSession(chatId, { settings, updatedAt: new Date().toISOString() });
}
