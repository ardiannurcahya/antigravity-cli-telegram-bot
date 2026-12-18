import {
  clampAutoCompactIdleMinPct,
  clampAutoCompactIdleMinutes,
  clampAutoCompactThresholdPct,
  DEFAULT_AUTO_COMPACT_IDLE_MIN_PCT,
  DEFAULT_AUTO_COMPACT_IDLE_MINUTES,
  DEFAULT_AUTO_COMPACT_THRESHOLD_PCT,
  isEffort,
  isMode,
  isVerbose,
  isMenuProfile,
  normalizeTelemetryPostPrompt,
} from "../config.js";
import { getActiveModels, getModelMaxContext, modelLabel } from "../models.js";
import { resolveEffectiveForumThreadId } from "./topic-namer.js";
import type { AppContext } from "../context.js";
import type {
  ChatId,
  ModelOption,
  ResolvedSettingSources,
  SessionSettings,
  SettingSource,
} from "../types.js";

export type SettingsOutputFormat = NonNullable<SessionSettings["outputFormat"]>;

export function isTopicSession(context: Pick<AppContext, "config">, chatId: ChatId): boolean {
  return resolveEffectiveForumThreadId(chatId, context.config?.telegram?.enableTopics).threadId !== undefined;
}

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
    const topicModel = context.state.topicDefaults?.(chatId)?.model;
    if (typeof topicModel === "string") register(topicModel);
    const storedModel = context.state.session(chatId)?.settings?.model;
    if (typeof storedModel === "string") register(storedModel);
  }
  for (const id of context.config.agy.allowedModels) register(id);
  for (const model of getActiveModels()) {
    if (!byId.has(model.id)) byId.set(model.id, model);
  }
  return [...byId.values()].filter((model) => isModelAllowed(context, model.id));
}

export function resolveSettingsWithSources(
  context: AppContext,
  chatId: ChatId
): { settings: SessionSettings; sources: ResolvedSettingSources } {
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
    telemetryPostPrompt: normalizeTelemetryPostPrompt(config.telegram.telemetryPostPrompt || "message") || "message",
    workspace: null,
    sttProvider: config.stt?.provider ?? "none",
    sttWhisperModel: config.stt?.whisperModel ?? "base",
    sttAgyModel: config.stt?.agyModel ?? "gemini-4-hydrogen-low",
    sttGeminiModel: config.stt?.geminiModel ?? "gemini-2.5-flash",
    sttLang: config.stt?.language ?? "en",
    ttsMode: config.tts?.mode ?? "off",
    ttsVoice: config.tts?.voice ?? "en-US-AndrewMultilingualNeural",
    autoTopicRename: config.telegram.autoTopicRename ?? false,
    autoCompact: config.telegram.autoCompactDefault ?? false,
    autoCompactThresholdPct: clampAutoCompactThresholdPct(
      config.telegram.autoCompactThresholdPct ?? DEFAULT_AUTO_COMPACT_THRESHOLD_PCT
    ),
    autoCompactIdleMinutes: clampAutoCompactIdleMinutes(
      config.telegram.autoCompactIdleMinutes ?? DEFAULT_AUTO_COMPACT_IDLE_MINUTES
    ),
    autoCompactIdleMinPct: clampAutoCompactIdleMinPct(
      config.telegram.autoCompactIdleMinPct ?? DEFAULT_AUTO_COMPACT_IDLE_MIN_PCT
    ),
  };

  const defaultPlanner = defaults.orchestratorPlanner && isModelAllowed(context, defaults.orchestratorPlanner)
    ? defaults.orchestratorPlanner
    : null;
  const defaultExecutor = defaults.orchestratorExecutor && isModelAllowed(context, defaults.orchestratorExecutor)
    ? defaults.orchestratorExecutor
    : null;

  const sources: ResolvedSettingSources = {
    model: "global",
    effort: "global",
    orchestratorPlanner: "global",
    orchestratorExecutor: "global",
    mode: "global",
    verbose: "global",
    telemetryPostPrompt: "global",
    autoCompact: "global",
  };

  const resolveOrchestratorLayer = (
    layer: Record<string, unknown>,
    key: "orchestratorPlanner" | "orchestratorExecutor",
    current: string | null,
    currentSource: SettingSource,
    layerSource: SettingSource
  ): { value: string | null; source: SettingSource } => {
    if (Object.prototype.hasOwnProperty.call(layer, key)) {
      const raw = layer[key];
      if (raw === null) return { value: null, source: layerSource };
      if (typeof raw === "string" && raw.trim() && isModelAllowed(context, raw.trim())) {
        return { value: raw.trim(), source: layerSource };
      }
    }
    return { value: current, source: currentSource };
  };

  let model = defaults.model;
  let effort = defaults.effort;
  let orchestratorPlanner = defaultPlanner;
  let orchestratorExecutor = defaultExecutor;
  let mode = defaults.mode;
  let verbose = defaults.verbose;
  let telemetryPostPrompt = defaults.telemetryPostPrompt;
  let autoCompact = defaults.autoCompact ?? false;
  let autoCompactThresholdPct = defaults.autoCompactThresholdPct ?? DEFAULT_AUTO_COMPACT_THRESHOLD_PCT;
  let autoCompactIdleMinutes = defaults.autoCompactIdleMinutes ?? DEFAULT_AUTO_COMPACT_IDLE_MINUTES;
  let autoCompactIdleMinPct = defaults.autoCompactIdleMinPct ?? DEFAULT_AUTO_COMPACT_IDLE_MIN_PCT;

  // Tier 2: Per-topic defaults (state.json topicDefaults)
  const topic = context.state.topicDefaults?.(chatId) || {};
  if (typeof topic.model === "string" && isModelAllowed(context, topic.model)) {
    model = topic.model;
    sources.model = "topic";
  }
  if (typeof topic.effort === "string" && isEffort(topic.effort)) {
    effort = topic.effort;
    sources.effort = "topic";
  }
  const topicPlanner = resolveOrchestratorLayer(topic as Record<string, unknown>, "orchestratorPlanner", orchestratorPlanner, sources.orchestratorPlanner, "topic");
  orchestratorPlanner = topicPlanner.value;
  sources.orchestratorPlanner = topicPlanner.source;
  const topicExecutor = resolveOrchestratorLayer(topic as Record<string, unknown>, "orchestratorExecutor", orchestratorExecutor, sources.orchestratorExecutor, "topic");
  orchestratorExecutor = topicExecutor.value;
  sources.orchestratorExecutor = topicExecutor.source;
  if (typeof topic.mode === "string" && isMode(topic.mode)) {
    mode = topic.mode;
    sources.mode = "topic";
  }
  if (typeof topic.verbose === "string" && isVerbose(topic.verbose)) {
    verbose = topic.verbose;
    sources.verbose = "topic";
  }
  const topicTelemetry = typeof topic.telemetryPostPrompt === "string"
    ? normalizeTelemetryPostPrompt(topic.telemetryPostPrompt)
    : null;
  if (topicTelemetry) {
    telemetryPostPrompt = topicTelemetry;
    sources.telemetryPostPrompt = "topic";
  }
  if (typeof topic.autoCompact === "boolean") {
    autoCompact = topic.autoCompact;
    sources.autoCompact = "topic";
  }
  if (typeof topic.autoCompactThresholdPct === "number" && Number.isFinite(topic.autoCompactThresholdPct)) {
    autoCompactThresholdPct = clampAutoCompactThresholdPct(topic.autoCompactThresholdPct);
  }
  if (typeof topic.autoCompactIdleMinutes === "number" && Number.isFinite(topic.autoCompactIdleMinutes)) {
    autoCompactIdleMinutes = clampAutoCompactIdleMinutes(topic.autoCompactIdleMinutes);
  }
  if (typeof topic.autoCompactIdleMinPct === "number" && Number.isFinite(topic.autoCompactIdleMinPct)) {
    autoCompactIdleMinPct = clampAutoCompactIdleMinPct(topic.autoCompactIdleMinPct);
  }

  // Tier 3: Active session overrides (state.json sessions[chatId].settings)
  const stored = context.state.session(chatId)?.settings || {};
  if (typeof stored.model === "string" && isModelAllowed(context, stored.model)) {
    model = stored.model;
    sources.model = "session";
  }
  if (typeof stored.effort === "string" && isEffort(stored.effort)) {
    effort = stored.effort;
    sources.effort = "session";
  }
  const sessionPlanner = resolveOrchestratorLayer(stored as Record<string, unknown>, "orchestratorPlanner", orchestratorPlanner, sources.orchestratorPlanner, "session");
  orchestratorPlanner = sessionPlanner.value;
  sources.orchestratorPlanner = sessionPlanner.source;
  const sessionExecutor = resolveOrchestratorLayer(stored as Record<string, unknown>, "orchestratorExecutor", orchestratorExecutor, sources.orchestratorExecutor, "session");
  orchestratorExecutor = sessionExecutor.value;
  sources.orchestratorExecutor = sessionExecutor.source;
  if (typeof stored.mode === "string" && isMode(stored.mode)) {
    mode = stored.mode;
    sources.mode = "session";
  }
  if (typeof stored.verbose === "string" && isVerbose(stored.verbose)) {
    verbose = stored.verbose;
    sources.verbose = "session";
  }
  const sessionTelemetry = typeof stored.telemetryPostPrompt === "string"
    ? normalizeTelemetryPostPrompt(stored.telemetryPostPrompt)
    : null;
  if (sessionTelemetry) {
    telemetryPostPrompt = sessionTelemetry;
    sources.telemetryPostPrompt = "session";
  }
  if (typeof stored.autoCompact === "boolean") {
    autoCompact = stored.autoCompact;
    sources.autoCompact = "session";
  }
  if (typeof stored.autoCompactThresholdPct === "number" && Number.isFinite(stored.autoCompactThresholdPct)) {
    autoCompactThresholdPct = clampAutoCompactThresholdPct(stored.autoCompactThresholdPct);
  }
  if (typeof stored.autoCompactIdleMinutes === "number" && Number.isFinite(stored.autoCompactIdleMinutes)) {
    autoCompactIdleMinutes = clampAutoCompactIdleMinutes(stored.autoCompactIdleMinutes);
  }
  if (typeof stored.autoCompactIdleMinPct === "number" && Number.isFinite(stored.autoCompactIdleMinPct)) {
    autoCompactIdleMinPct = clampAutoCompactIdleMinPct(stored.autoCompactIdleMinPct);
  }

  const settings: SessionSettings = {
    model,
    effort,
    orchestratorPlanner,
    orchestratorExecutor,
    mode,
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
    verbose,
    telemetryPostPrompt,
    workspace: typeof stored.workspace === "string" && stored.workspace.trim() ? stored.workspace.trim() : defaults.workspace,
    sttProvider: stored.sttProvider === "agy" || stored.sttProvider === "whisper-local" || stored.sttProvider === "gemini" || stored.sttProvider === "none" ? stored.sttProvider : defaults.sttProvider,
    sttWhisperModel: typeof stored.sttWhisperModel === "string" && stored.sttWhisperModel.trim() ? stored.sttWhisperModel.trim() : defaults.sttWhisperModel,
    sttAgyModel: typeof stored.sttAgyModel === "string" && stored.sttAgyModel.trim() ? stored.sttAgyModel.trim() : defaults.sttAgyModel,
    sttGeminiModel: typeof stored.sttGeminiModel === "string" && stored.sttGeminiModel.trim() ? stored.sttGeminiModel.trim() : defaults.sttGeminiModel,
    sttLang: typeof stored.sttLang === "string" && stored.sttLang.trim() ? stored.sttLang.trim() : defaults.sttLang,
    ttsMode: stored.ttsMode === "off" || stored.ttsMode === "voice-only" || stored.ttsMode === "voice-and-text" || stored.ttsMode === "auto" ? stored.ttsMode : defaults.ttsMode,
    ttsVoice: typeof stored.ttsVoice === "string" && stored.ttsVoice.trim() ? stored.ttsVoice.trim() : defaults.ttsVoice,
    autoTopicRename: typeof stored.autoTopicRename === "boolean" ? stored.autoTopicRename : defaults.autoTopicRename,
    autoCompact,
    autoCompactThresholdPct,
    autoCompactIdleMinutes,
    autoCompactIdleMinPct,
  };
  if (config.agy.sandbox && !config.agy.allowSandboxDisable) settings.sandbox = true;
  return { settings, sources };
}

export function settingsFor(context: AppContext, chatId: ChatId): SessionSettings {
  return resolveSettingsWithSources(context, chatId).settings;
}

export function effectiveWorkspaceFor(context: AppContext, chatId: ChatId): string {
  const custom = settingsFor(context, chatId).workspace;
  return custom || context.config.agy.workspace;
}

export async function updateSessionSettings(
  context: AppContext,
  chatId: ChatId,
  patch: Partial<SessionSettings>
): Promise<SessionSettings> {
  const existing: Partial<SessionSettings> = { ...(context.state.session(chatId)?.settings || {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete existing[key as keyof SessionSettings];
    } else {
      (existing as Record<string, unknown>)[key] = value;
    }
  }
  await context.state.setSession(chatId, { settings: existing, updatedAt: new Date().toISOString() });
  return settingsFor(context, chatId);
}

export async function saveSettings(context: AppContext, chatId: ChatId, settings: SessionSettings): Promise<void> {
  await context.state.setSession(chatId, { settings, updatedAt: new Date().toISOString() });
}
