import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { DEFAULT_MODELS, getActiveModels, getModelMaxContext, parseAgyModelsOutput, renderContextProgressBar, setActiveModels } from "../src/models.js";

const base = { TELEGRAM_BOT_TOKEN: "token", TELEGRAM_ALLOWED_USER_IDS: "123,456", AGY_WORKSPACE: "/srv/workspace" };
test("loads full-control defaults and allowlist", () => { const config = loadConfig(base); assert.deepEqual(config.telegram.allowedUserIds, ["123", "456"]); assert.equal(config.telegram.privateOnly, true); assert.equal(config.agy.mode, "plan"); assert.equal(config.agy.sandbox, false); assert.equal(config.agy.allowSandboxDisable, true); assert.equal(config.agy.allowDangerouslySkipPermissions, false); assert.equal(config.agy.effort, "high"); assert.ok(config.agy.allowedModels.includes("gemini-4-hydrogen-high")); assert.ok(config.agy.allowedModels.includes("claude-sonnet-5-5-high")); });
test("rejects invalid configuration", () => { assert.throws(() => loadConfig({ ...base, TELEGRAM_ALLOWED_USER_IDS: "" }), /at least one ID/); assert.throws(() => loadConfig({ ...base, AGY_WORKSPACE: "workspace" }), /absolute/); assert.throws(() => loadConfig({ ...base, AGY_MODE: "dangerously-skip-permissions" }), /AGY_MODE/); assert.throws(() => loadConfig({ ...base, AGY_EFFORT: "extreme" }), /AGY_EFFORT/); assert.throws(() => loadConfig({ ...base, AGY_ALLOWED_MODELS: "custom-model", AGY_MODEL: "other-model" }), /AGY_MODEL is not in AGY_ALLOWED_MODELS/); });
test("accepts custom AGY_MODEL and AGY_ALLOWED_MODELS without requiring DEFAULT_MODELS update", () => {
  assert.deepEqual(loadConfig({ ...base, AGY_ALLOWED_MODELS: "future-model-1,future-model-2", AGY_MODEL: "future-model-1" }).agy.allowedModels, ["future-model-1", "future-model-2"]);
  assert.ok(loadConfig({ ...base, AGY_MODEL: "future-model-1" }).agy.allowedModels.includes("future-model-1"));
});
test("allows sandbox disable", () => { assert.equal(loadConfig({ ...base, AGY_ALLOW_SANDBOX_DISABLE: "0" }).agy.allowSandboxDisable, false); });
test("allows the dangerous permission flag to be enabled via env", () => { assert.equal(loadConfig({ ...base, AGY_ALLOW_DANGEROUSLY_SKIP_PERMISSIONS: "1" }).agy.allowDangerouslySkipPermissions, true); });
test("allows the dangerous permission flag to be disabled", () => { assert.equal(loadConfig({ ...base, AGY_ALLOW_DANGEROUSLY_SKIP_PERMISSIONS: "0" }).agy.allowDangerouslySkipPermissions, false); });
test("loads and resolves AGY_DB_PATH with home directory expansion", () => {
  const config = loadConfig({ ...base, AGY_DB_PATH: "~/custom_conv.db" });
  assert.ok(!config.agy.dbPath.startsWith("~"));
  assert.ok(config.agy.dbPath.endsWith("custom_conv.db"));
});

test("supports configurable telegram progressMode", () => {
  assert.equal(loadConfig(base).telegram.progressMode, "full");
  assert.equal(loadConfig({ ...base, TELEGRAM_PROGRESS_MODE: "delete" }).telegram.progressMode, "delete");
  assert.equal(loadConfig({ ...base, TELEGRAM_PROGRESS_MODE: "compact" }).telegram.progressMode, "compact");
  assert.equal(loadConfig({ ...base, TELEGRAM_PROGRESS_MODE: "full" }).telegram.progressMode, "full");
});

test("supports configurable telegram verbose level", () => {
  assert.equal(loadConfig(base).telegram.verbose, "detailed");
  assert.equal(loadConfig({ ...base, TELEGRAM_VERBOSE: "silent" }).telegram.verbose, "silent");
  assert.equal(loadConfig({ ...base, TELEGRAM_VERBOSE: "compact" }).telegram.verbose, "compact");
  assert.equal(loadConfig({ ...base, TELEGRAM_VERBOSE: "detailed" }).telegram.verbose, "detailed");
});

test("calculates max context limits and renders progress bar", () => {
  assert.equal(getModelMaxContext("gemini-3.8-flash-high"), 1_000_000);
  assert.equal(getModelMaxContext("gemini-3.7-flash-high"), 1_000_000);
  assert.equal(getModelMaxContext("gemini-3.6-flash-high"), 1_000_000);
  assert.equal(getModelMaxContext("claude-sonnet-4-6"), 200_000);
  const bar = renderContextProgressBar(150000, 1000000);
  assert.ok(bar.includes("15.0%"));
  assert.ok(bar.includes("150,000 / 1M"));
});

test("parseAgyModelsOutput parses raw CLI models output and updates active models", () => {
  const sampleOutput = `
⠋ Fetching available models...⠙ Fetching available models...
gemini-3.8-flash-high     Gemini 3.8 Flash (High)
gemini-3.8-flash-medium   Gemini 3.8 Flash (Medium)
gemini-3.8-flash-low      Gemini 3.8 Flash (Low)
gemini-3.7-flash-high     Gemini 3.7 Flash (High)
gemini-3.7-flash-medium   Gemini 3.7 Flash (Medium)
gemini-3.7-flash-low      Gemini 3.7 Flash (Low)
gemini-3.1-pro-high       Gemini 3.1 Pro (High)
claude-sonnet-4-6         Claude Sonnet 4.6 (Thinking)
`;
  const parsed = parseAgyModelsOutput(sampleOutput);
  assert.equal(parsed.length, 8);
  assert.equal(parsed[0].id, "gemini-3.8-flash-high");
  assert.equal(parsed[0].label, "Gemini 3.8 Flash (High)");
  assert.equal(parsed[1].id, "gemini-3.8-flash-medium");
  assert.equal(parsed[2].id, "gemini-3.8-flash-low");
  assert.equal(parsed[3].id, "gemini-3.7-flash-high");
  assert.equal(parsed[6].id, "gemini-3.1-pro-high");
  assert.equal(parsed[6].maxContextWindow, 2_000_000);
  assert.equal(parsed[7].id, "claude-sonnet-4-6");
  assert.equal(parsed[7].maxContextWindow, 200_000);

  setActiveModels(parsed);
  assert.equal(getActiveModels().length, 8);
  assert.equal(getModelMaxContext("gemini-3.8-flash-medium"), 1_000_000);
});

test("DEFAULT_MODELS contains supported Gemini, Claude, and Orchestrator models without obsolete 3.x models", () => {
  const ids = DEFAULT_MODELS.map((m) => m.id);
  assert.ok(!ids.some((id) => id.includes("gemini-3.")), "obsolete gemini-3.x models must not be in DEFAULT_MODELS");
  assert.ok(ids.includes("gemini-4-neon-xhigh"));
  assert.ok(ids.includes("gemini-4-neon-high"));
  assert.ok(ids.includes("gemini-4-neon-medium"));
  assert.ok(ids.includes("gemini-4-neon-low"));
  assert.ok(ids.includes("gemini-4-carbon-high"));
  assert.ok(ids.includes("gemini-4-carbon-medium"));
  assert.ok(ids.includes("gemini-4-carbon-low"));
  assert.ok(ids.includes("gemini-helium-xhigh"));
  assert.ok(ids.includes("gemini-helium-high"));
  assert.ok(ids.includes("gemini-helium-medium"));
  assert.ok(ids.includes("gemini-helium-low"));
  assert.ok(ids.includes("gemini-4-hydrogen-xhigh"));
  assert.ok(ids.includes("gemini-4-hydrogen-high"));
  assert.ok(ids.includes("gemini-4-hydrogen-medium"));
  assert.ok(ids.includes("gemini-4-hydrogen-low"));
  assert.ok(ids.includes("gemini-pro-orchestrator-neon"));
  assert.ok(ids.includes("gemini-pro-orchestrator"));
  assert.ok(ids.includes("gemini-pro-orchestrator-argon"));
  assert.ok(ids.includes("claude-opus-5-5-high"));
  assert.ok(ids.includes("claude-opus-5-5-medium"));
  assert.ok(ids.includes("claude-opus-5-5-low"));
  assert.ok(ids.includes("claude-sonnet-5-5-high"));
  assert.ok(ids.includes("claude-sonnet-5-5-medium"));
  assert.ok(ids.includes("claude-sonnet-5-5-low"));
  assert.equal(ids.length, 24);
});

test("loads default STT provider as none and TTS mode as off", () => {
  const config = loadConfig(base);
  assert.equal(config.stt.provider, "none");
  assert.equal(config.tts?.mode, "off");
});

test("supports configurable menuProfile with mixed default", () => {
  assert.equal(loadConfig(base).telegram.menuProfile, "mixed");
  assert.equal(loadConfig({ ...base, MENU_PROFILE: "daily" }).telegram.menuProfile, "daily");
  assert.equal(loadConfig({ ...base, MENU_PROFILE: "dev" }).telegram.menuProfile, "dev");
  assert.equal(loadConfig({ ...base, MENU_PROFILE: "mixed" }).telegram.menuProfile, "mixed");
  assert.throws(() => loadConfig({ ...base, MENU_PROFILE: "unknown" }), /MENU_PROFILE must be/);
});

test("loads cron config opt-in defaults, overrides, and rejects invalid timezone", () => {
  const disabled = loadConfig(base);
  assert.equal(disabled.cron?.enabled, false);
  assert.equal(disabled.cron?.maxConcurrent, 1);
  assert.equal(disabled.cron?.maxQueueSize, 2);
  assert.equal(disabled.cron?.minIntervalMs, 300_000);
  assert.equal(disabled.cron?.storeFile, "/var/lib/agy-telegram/cron.json");
  assert.equal(disabled.cron?.model, undefined);

  const enabled = loadConfig({
    ...base,
    ALLOW_CRON: "1",
    STATE_FILE: "/tmp/custom/state.json",
    CRON_TIMEZONE: "Europe/Paris",
    CRON_MODEL: "gemini-4-hydrogen-low",
    CRON_MIN_INTERVAL_MS: "600000",
    CRON_MAX_JOBS_PER_CHAT: "5",
    CRON_MAX_JOBS_GLOBAL: "20",
    CRON_JOB_TIMEOUT_MS: "120000",
    CRON_MAX_CONCURRENT: "2",
    CRON_MAX_QUEUE_SIZE: "3",
  });
  assert.equal(enabled.cron?.enabled, true);
  assert.equal(enabled.cron?.storeFile, "/tmp/custom/cron.json");
  assert.equal(enabled.cron?.timezone, "Europe/Paris");
  assert.equal(enabled.cron?.model, "gemini-4-hydrogen-low");
  assert.equal(enabled.cron?.minIntervalMs, 600_000);
  assert.equal(enabled.cron?.maxJobsPerChat, 5);
  assert.equal(enabled.cron?.maxJobsGlobal, 20);
  assert.equal(enabled.cron?.jobTimeoutMs, 120_000);
  assert.equal(enabled.cron?.maxConcurrent, 2);
  assert.equal(enabled.cron?.maxQueueSize, 3);

  assert.throws(
    () => loadConfig({ ...base, ALLOW_CRON: "1", CRON_TIMEZONE: "Invalid/Zone" }),
    /CRON_TIMEZONE is not a valid IANA timezone/
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        ALLOW_CRON: "1",
        AGY_ALLOWED_MODELS: "gemini-4-hydrogen-medium",
        CRON_MODEL: "gemini-4-hydrogen-low",
      }),
    /CRON_MODEL is not in AGY_ALLOWED_MODELS/
  );
});
