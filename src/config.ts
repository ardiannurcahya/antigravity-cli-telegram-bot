import os from "node:os";
import path from "node:path";
import { resolveEffectiveDbPath } from "./db.js";
import {
  DEFAULT_JOB_TIMEOUT_MS,
  DEFAULT_MAX_JOBS_GLOBAL,
  DEFAULT_MAX_JOBS_PER_CHAT,
  DEFAULT_MIN_INTERVAL_MS,
} from "./cron/types.js";
import { isValidTimeZone } from "./cron/schedule.js";
import { DEFAULT_MODELS } from "./models.js";
import type { AppConfig } from "./types.js";

function resolvePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~" || trimmed.startsWith("~/")) {
    return path.join(os.homedir() || process.env.HOME || "/var/lib/agybot", trimmed.slice(trimmed === "~" ? 1 : 2));
  }
  return trimmed;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const allowedUserIds = numericCsvFrom(env, "TELEGRAM_ALLOWED_USER_IDS");
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required");
  if (allowedUserIds.length === 0) throw new Error("TELEGRAM_ALLOWED_USER_IDS must contain at least one ID");
  const workspace = (env.AGY_WORKSPACE || "/srv/agy-workspaces/default").trim();
  if (!path.isAbsolute(workspace)) throw new Error("AGY_WORKSPACE must be absolute");
  const mode = (env.AGY_MODE || "plan").trim();
  if (!isMode(mode)) throw new Error("AGY_MODE must be plan or accept-edits");
  const effort = (env.AGY_EFFORT || "high").trim();
  if (!isEffort(effort)) throw new Error("AGY_EFFORT must be low, medium, or high");
  const allowedModelsExplicit = Boolean((env.AGY_ALLOWED_MODELS || "").split(",").map((value) => value.trim()).filter(Boolean).length);
  const allowedModels = modelsFrom(env);
  const model = (env.AGY_MODEL || "").trim();
  if (model && !allowedModels.includes(model)) throw new Error(`AGY_MODEL is not in AGY_ALLOWED_MODELS: ${model}`);
  const orchestratorPlanner = (env.AGY_ORCHESTRATOR_PLANNER || "").trim() || undefined;
  const orchestratorExecutor = (env.AGY_ORCHESTRATOR_EXECUTOR || "").trim() || undefined;
  const projectsRootRaw = env.AGY_PROJECTS_ROOT?.trim();
  const projectsRoot = projectsRootRaw ? path.resolve(projectsRootRaw) : path.dirname(workspace);
  const dbPath = resolveEffectiveDbPath(env.AGY_DB_PATH);
  const stateFile = (env.STATE_FILE || "/var/lib/agy-telegram/state.json").trim();
  const cronTimezone = (env.CRON_TIMEZONE || "").trim() || undefined;
  if (cronTimezone && !isValidTimeZone(cronTimezone)) {
    throw new Error(`CRON_TIMEZONE is not a valid IANA timezone: ${cronTimezone}`);
  }
  const cronModel = (env.CRON_MODEL || "").trim() || undefined;
  if (cronModel && allowedModelsExplicit && !allowedModels.includes(cronModel)) {
    throw new Error(`CRON_MODEL is not in AGY_ALLOWED_MODELS: ${cronModel}`);
  }
  const cronStoreFileRaw = (env.CRON_STORE_FILE || "").trim();
  const cronStoreFile = cronStoreFileRaw
    ? resolvePath(cronStoreFileRaw)
    : path.join(path.dirname(stateFile), "cron.json");
  return {
    telegram: {
      token, allowedUserIds, allowedChatIds: numericCsvFrom(env, "TELEGRAM_ALLOWED_CHAT_IDS"),
      privateOnly: booleanFrom(env, "TELEGRAM_PRIVATE_ONLY", true),
      maxMessageChars: positiveIntegerFrom(env, "TELEGRAM_MAX_MESSAGE_CHARS", 3900),
      progressMode: progressModeFrom(env),
      verbose: verboseFrom(env),
      menuProfile: menuProfileFrom(env),
      allowBotUpdate: booleanFrom(env, "ALLOW_BOT_UPDATE", booleanFrom(env, "TELEGRAM_ALLOW_BOT_UPDATE", false)),
      autoInterrupt: booleanFrom(env, "TELEGRAM_AUTO_INTERRUPT", false),
      telemetryPostPrompt: telemetryPostPromptFrom(env),
      autoTopicRename: booleanFrom(env, "TELEGRAM_AUTO_TOPIC_RENAME", false),
      autoTopicModel: (env.TELEGRAM_AUTO_TOPIC_MODEL || "").trim() || undefined,
      topicResetPrefix: (env.TELEGRAM_TOPIC_RESET_PREFIX || "").trim() || undefined,
      enableTopics: booleanFrom(env, "TELEGRAM_ENABLE_TOPICS", false),
      autoCompactDefault: booleanFrom(env, "AUTO_COMPACT_DEFAULT", false),
      autoCompactThresholdPct: clampAutoCompactThresholdPct(
        positiveIntegerFrom(env, "AUTO_COMPACT_THRESHOLD_PCT", DEFAULT_AUTO_COMPACT_THRESHOLD_PCT)
      ),
      autoCompactIdleMinutes: clampAutoCompactIdleMinutes(
        nonNegativeIntegerFrom(env, "AUTO_COMPACT_IDLE_MINUTES", DEFAULT_AUTO_COMPACT_IDLE_MINUTES)
      ),
      autoCompactIdleMinPct: clampAutoCompactIdleMinPct(
        positiveIntegerFrom(env, "AUTO_COMPACT_IDLE_MIN_PCT", DEFAULT_AUTO_COMPACT_IDLE_MIN_PCT)
      ),
      autoCompactSweepIntervalMin: positiveIntegerFrom(
        env,
        "AUTO_COMPACT_SWEEP_INTERVAL_MIN",
        DEFAULT_AUTO_COMPACT_SWEEP_INTERVAL_MIN
      ),
    },
    agy: {
      bin: (env.AGY_BIN || "/root/.local/bin/agy").trim(), workspace, project: (env.AGY_PROJECT || "").trim(), mode,
      sandbox: booleanFrom(env, "AGY_SANDBOX", false), allowSandboxDisable: booleanFrom(env, "AGY_ALLOW_SANDBOX_DISABLE", true),
      model, effort, orchestratorPlanner, orchestratorExecutor, allowedModels, allowedModelsExplicit, timeoutMs: positiveIntegerFrom(env, "AGY_TIMEOUT_MS", 1_800_000),
      maxOutputBytes: positiveIntegerFrom(env, "AGY_MAX_OUTPUT_BYTES", 20_000_000),
      agent: (env.AGY_AGENT || "").trim() || undefined,
      allowDangerouslySkipPermissions: booleanFrom(env, "AGY_ALLOW_DANGEROUSLY_SKIP_PERMISSIONS", false),
      dbPath,
      projectsRoot,
    },
    stt: {
      provider: sttProviderFrom(env),
      agyModel: (env.STT_AGY_MODEL || "gemini-4-hydrogen-low").trim(),
      whisperModel: (env.STT_WHISPER_MODEL || "base").trim(),
      whisperBin: (env.STT_WHISPER_BIN || "whisper").trim(),
      geminiApiKey: (env.GEMINI_API_KEY || env.STT_GEMINI_API_KEY || "").trim() || undefined,
      geminiModel: (env.STT_GEMINI_MODEL || "gemini-2.5-flash").trim(),
      language: (env.STT_LANGUAGE || "en").trim(),
      timeoutMs: positiveIntegerFrom(env, "STT_TIMEOUT_MS", 15_000),
      showTranscript: booleanFrom(env, "TELEGRAM_STT_SHOW_TRANSCRIPT", true),
    },
    tts: {
      mode: ttsModeFrom(env),
      voice: (env.TTS_VOICE || "en-US-AndrewMultilingualNeural").trim(),
      bin: (env.TTS_BIN || "/home/ubuntu/.local/bin/edge-tts").trim(),
      timeoutMs: positiveIntegerFrom(env, "TTS_TIMEOUT_MS", 60_000),
    },
    queue: { maxSize: positiveIntegerFrom(env, "MAX_QUEUE_SIZE", 8) },
    cron: {
      enabled: booleanFrom(env, "ALLOW_CRON", false),
      storeFile: cronStoreFile,
      timezone: cronTimezone,
      model: cronModel,
      minIntervalMs: positiveIntegerFrom(env, "CRON_MIN_INTERVAL_MS", DEFAULT_MIN_INTERVAL_MS),
      maxJobsPerChat: positiveIntegerFrom(env, "CRON_MAX_JOBS_PER_CHAT", DEFAULT_MAX_JOBS_PER_CHAT),
      maxJobsGlobal: positiveIntegerFrom(env, "CRON_MAX_JOBS_GLOBAL", DEFAULT_MAX_JOBS_GLOBAL),
      jobTimeoutMs: positiveIntegerFrom(env, "CRON_JOB_TIMEOUT_MS", DEFAULT_JOB_TIMEOUT_MS),
      maxConcurrent: positiveIntegerFrom(env, "CRON_MAX_CONCURRENT", 1),
      maxQueueSize: positiveIntegerFrom(env, "CRON_MAX_QUEUE_SIZE", 2),
    },
    stateFile,
    tempDir: (env.TEMP_DIR || "/var/lib/agy-telegram/tmp").trim(), logLevel: (env.LOG_LEVEL || "info").trim(),
    envFile: (env.ENV_FILE || env.AGY_ENV_FILE || path.join(os.homedir() || process.env.HOME || "/var/lib/agybot", ".config/agy-telegram/.env")).trim(),
  };
}

export const DEFAULT_AUTO_COMPACT_THRESHOLD_PCT = 65;
export const DEFAULT_AUTO_COMPACT_IDLE_MINUTES = 180;
export const DEFAULT_AUTO_COMPACT_IDLE_MIN_PCT = 30;
export const DEFAULT_AUTO_COMPACT_SWEEP_INTERVAL_MIN = 15;

export function clampAutoCompactThresholdPct(value: number): number {
  return Math.min(90, Math.max(40, Math.round(value)));
}

export function clampAutoCompactIdleMinutes(value: number): number {
  return value <= 0 ? 0 : Math.min(1440, Math.max(15, Math.round(value)));
}

export function clampAutoCompactIdleMinPct(value: number): number {
  return Math.min(80, Math.max(15, Math.round(value)));
}

export function isMode(value: string): value is "plan" | "accept-edits" { return value === "plan" || value === "accept-edits"; }
export function isEffort(value: string): value is "low" | "medium" | "high" { return value === "low" || value === "medium" || value === "high"; }
export function isVerbose(value: string): value is "silent" | "compact" | "detailed" { return value === "silent" || value === "compact" || value === "detailed"; }
export function isMenuProfile(value: string): value is import("./types.js").MenuProfile {
  return value === "daily" || value === "dev" || value === "mixed";
}
export function isTtsMode(value: string): value is "off" | "voice-only" | "voice-and-text" | "auto" {
  return value === "off" || value === "voice-only" || value === "voice-and-text" || value === "auto";
}
export function normalizeTelemetryPostPrompt(value: string): "inline" | "message" | "progress" | "off" | null {
  const raw = value.trim().toLowerCase();
  if (raw === "inline") return "inline";
  if (raw === "message" || raw === "separate") return "message";
  if (raw === "progress") return "progress";
  if (raw === "off") return "off";
  return null;
}
export function isTelemetryPostPrompt(value: string): value is import("./types.js").TelemetryPostPromptMode {
  return normalizeTelemetryPostPrompt(value) !== null;
}

function modelsFrom(env: Record<string, string | undefined>): string[] {
  const configured = (env.AGY_ALLOWED_MODELS || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (configured.length) {
    return configured;
  }
  const defaults = DEFAULT_MODELS.map((model) => model.id);
  const model = (env.AGY_MODEL || "").trim();
  if (model && !defaults.includes(model)) {
    return [model, ...defaults];
  }
  return defaults;
}

function numericCsvFrom(env: Record<string, string | undefined>, name: string): string[] {
  return (env[name] || "").split(",").map((value) => value.trim()).filter(Boolean).map((value) => {
    if (!/^-?\d+$/.test(value)) throw new Error(`${name} must contain numeric Telegram IDs`);
    return value;
  });
}

function positiveIntegerFrom(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function nonNegativeIntegerFrom(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}

function booleanFrom(env: Record<string, string | undefined>, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (["1", "true", "yes", "on"].includes(raw.toLowerCase())) return true;
  if (["0", "false", "no", "off"].includes(raw.toLowerCase())) return false;
  throw new Error(`${name} must be a boolean value`);
}

function progressModeFrom(env: Record<string, string | undefined>): "full" | "compact" | "delete" {
  const raw = env.TELEGRAM_PROGRESS_MODE?.trim().toLowerCase();
  if (!raw) return "full";
  if (["delete", "remove", "off", "none", "clean"].includes(raw)) return "delete";
  if (["compact", "short", "simple", "minimal", "1line"].includes(raw)) return "compact";
  if (["full", "verbose", "all", "on"].includes(raw)) return "full";
  throw new Error(`TELEGRAM_PROGRESS_MODE must be 'delete', 'compact', or 'full' (received: ${raw})`);
}

function verboseFrom(env: Record<string, string | undefined>): "silent" | "compact" | "detailed" {
  const raw = (env.TELEGRAM_VERBOSE || env.AGY_VERBOSE)?.trim().toLowerCase();
  if (!raw) return "detailed";
  if (["silent", "quiet", "off", "none", "minimal", "low"].includes(raw)) return "silent";
  if (["compact", "simple", "medium", "normal", "1line"].includes(raw)) return "compact";
  if (["detailed", "verbose", "full", "high", "all", "on"].includes(raw)) return "detailed";
  throw new Error(`TELEGRAM_VERBOSE must be 'silent', 'compact', or 'detailed' (received: ${raw})`);
}

function menuProfileFrom(env: Record<string, string | undefined>): import("./types.js").MenuProfile {
  const raw = (env.MENU_PROFILE || env.TELEGRAM_MENU_PROFILE)?.trim().toLowerCase();
  if (!raw) return "mixed";
  if (["mixed", "default", "standard", "all"].includes(raw)) return "mixed";
  if (["daily", "simple", "casual", "mobile"].includes(raw)) return "daily";
  if (["dev", "developer", "project", "code"].includes(raw)) return "dev";
  throw new Error(`MENU_PROFILE must be 'daily', 'dev', or 'mixed' (received: ${raw})`);
}

function telemetryPostPromptFrom(env: Record<string, string | undefined>): import("./types.js").TelemetryPostPromptMode {
  const raw = (env.TELEMETRY_POST_PROMPT || env.TELEGRAM_TELEMETRY_POST_PROMPT)?.trim().toLowerCase();
  if (!raw) return "message";
  if (["message", "separate", "split", "standalone"].includes(raw)) return "message";
  if (["progress", "bubble", "replace"].includes(raw)) return "progress";
  if (["inline", "footer", "collapsed", "on"].includes(raw)) return "inline";
  if (["off", "none", "disabled", "false", "0"].includes(raw)) return "off";
  throw new Error(`TELEMETRY_POST_PROMPT must be 'message', 'inline', 'progress', or 'off' (received: ${raw})`);
}

function sttProviderFrom(env: Record<string, string | undefined>): "agy" | "whisper-local" | "gemini" | "none" {
  const raw = (env.STT_PROVIDER || env.TELEGRAM_STT_PROVIDER || "none").trim().toLowerCase();
  if (["agy", "antigravity"].includes(raw)) return "agy";
  if (["whisper", "whisper-local", "local-whisper"].includes(raw)) return "whisper-local";
  if (["gemini", "gemini-api", "google"].includes(raw)) return "gemini";
  if (["none", "off", "false", "0", "disabled"].includes(raw)) return "none";
  throw new Error(`STT_PROVIDER must be 'agy', 'whisper-local', 'gemini', or 'none' (received: ${raw})`);
}

function ttsModeFrom(env: Record<string, string | undefined>): "off" | "voice-only" | "voice-and-text" | "auto" {
  const raw = (env.TTS_MODE || env.TELEGRAM_TTS_MODE || "off").trim().toLowerCase();
  if (["off", "false", "0", "disabled", "none"].includes(raw)) return "off";
  if (["voice-only", "voice", "audio", "only"].includes(raw)) return "voice-only";
  if (["voice-and-text", "both", "all", "text-and-voice"].includes(raw)) return "voice-and-text";
  if (["auto", "smart"].includes(raw)) return "auto";
  throw new Error(`TTS_MODE must be 'off', 'voice-only', 'voice-and-text', or 'auto' (received: ${raw})`);
}

