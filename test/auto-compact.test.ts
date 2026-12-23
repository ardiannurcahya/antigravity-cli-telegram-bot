import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { asAppContext, createHarness } from "./helpers/fixtures.js";
import { loadConfig } from "../src/config.js";
import { createAppServices, shutdownAutoCompact } from "../src/bot.js";
import { controllerKey } from "../src/context.js";
import { JobQueue } from "../src/queue.js";
import { handleCommand } from "../src/router/commands.js";
import { handleCallback } from "../src/router/callbacks.js";
import { resolveSettingsWithSources, settingsFor } from "../src/domain/settings.js";
import { StateStore } from "../src/state.js";
import { AUTO_COMPACT_FAILURE_ALERT_COOLDOWN_MS, runCompactionJob } from "../src/usecases/compaction.js";
import {
  AUTO_COMPACT_COOLDOWN_MS,
  AutoCompactSweeper,
  evaluateAutoCompactEligibility,
  maybeEnqueueAutoCompact,
  runIdleAutoCompactSweep,
} from "../src/usecases/auto-compact.js";
import { enqueueJob } from "../src/usecases/enqueue.js";
import { runPromptJob } from "../src/usecases/prompt-job.js";
import type { TelegramMessage, TelegramCallbackQuery } from "../src/types.js";

function topicMessage(chatId: number, threadId: number | undefined, text: string, userId = 111): TelegramMessage {
  return {
    message_id: Math.floor(Math.random() * 100000),
    message_thread_id: threadId,
    chat: { id: chatId, type: threadId !== undefined ? "supergroup" : "private" },
    from: { id: userId },
    text,
  };
}

function topicCallback(data: string, chatId: number, threadId: number | undefined, messageId = 77, userId = 111): TelegramCallbackQuery {
  return {
    id: `cb-${Math.random()}`,
    from: { id: userId },
    data,
    message: {
      message_id: messageId,
      message_thread_id: threadId,
      chat: { id: chatId, type: threadId !== undefined ? "supergroup" : "private" },
    },
  };
}

function createFakeAgyBin(dir: string, options: {
  contextPct?: number;
  failSynthesis?: boolean;
  failRehydration?: boolean;
  delayMs?: number;
} = {}): string {
  const scriptPath = path.join(dir, `fake-agy-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  const pct = options.contextPct ?? 68;
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
const printIdx = args.indexOf("--print");
const prompt = printIdx >= 0 ? args[printIdx + 1] : "";
const delayMs = ${options.delayMs ?? 0};

const finish = () => {
  if (!args.includes("--print")) {
    process.stdout.write("Context: ${pct}0k/1.0M tokens (${pct}.0%)\\n");
    process.exit(0);
  }
  if (prompt.includes("Synthesize our active task state")) {
    ${options.failSynthesis ? 'process.stderr.write("Simulated synthesis failure\\n"); process.exit(1);' : ""}
    process.stdout.write(JSON.stringify({
      event: "result",
      conversation_id: "conv-old-1",
      result: {
        conversation_id: "conv-old-1",
        response: "Goal: Handle admin inbox\\n• Status: Triaged threads\\n• Next: Send follow-ups",
        usage: { input_tokens: 680000, total_tokens: 680500 }
      }
    }) + "\\n");
    process.exit(0);
  }
  if (prompt.includes("Resuming task from handover snapshot")) {
    ${options.failRehydration ? 'process.stderr.write("Simulated rehydration failure\\n"); process.exit(1);' : ""}
    process.stdout.write(JSON.stringify({
      event: "result",
      conversation_id: "conv-fresh-2",
      result: {
        conversation_id: "conv-fresh-2",
        response: "Ready for next instruction.",
        usage: { input_tokens: 4000, total_tokens: 4200 }
      }
    }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    event: "result",
    conversation_id: "conv-old-1",
    result: {
      conversation_id: "conv-old-1",
      response: "Assistant reply.",
      model: "gemini-4-hydrogen-low",
      status: "SUCCESS",
      duration_ms: 50,
      num_turns: 1,
      tool_calls: 0,
      usage: { input_tokens: 1500, output_tokens: 80, cache_read_tokens: 500, total_tokens: 2080 }
    }
  }) + "\\n");
  process.exit(0);
};

if (delayMs > 0) {
  setTimeout(finish, delayMs);
} else {
  finish();
}
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

test("AUTO_COMPACT_* config parsing, defaults, and clamping", () => {
  const baseEnv = {
    TELEGRAM_BOT_TOKEN: "t",
    TELEGRAM_ALLOWED_USER_IDS: "111",
  };
  const def = loadConfig(baseEnv);
  assert.equal(def.telegram.autoCompactDefault, false);
  assert.equal(def.telegram.autoCompactThresholdPct, 65);
  assert.equal(def.telegram.autoCompactIdleMinutes, 180);
  assert.equal(def.telegram.autoCompactIdleMinPct, 30);
  assert.equal(def.telegram.autoCompactSweepIntervalMin, 15);

  const clamped = loadConfig({
    ...baseEnv,
    AUTO_COMPACT_DEFAULT: "1",
    AUTO_COMPACT_THRESHOLD_PCT: "99",
    AUTO_COMPACT_IDLE_MINUTES: "0",
    AUTO_COMPACT_IDLE_MIN_PCT: "5",
    AUTO_COMPACT_SWEEP_INTERVAL_MIN: "10",
  });
  assert.equal(clamped.telegram.autoCompactDefault, true);
  assert.equal(clamped.telegram.autoCompactThresholdPct, 90);
  assert.equal(clamped.telegram.autoCompactIdleMinutes, 0);
  assert.equal(clamped.telegram.autoCompactIdleMinPct, 15);
  assert.equal(clamped.telegram.autoCompactSweepIntervalMin, 10);
});

test("Scenario 5: auto-compact is strictly opt-in by default even at 80% context", async () => {
  const h = createHarness();
  try {
    await h.state.setSession("-10010:1", { conversationId: "conv-1", contextPercentage: 80 });
    const res = maybeEnqueueAutoCompact({
      context: asAppContext(h),
      chatId: "-10010:1",
      trigger: "threshold",
      contextPercentage: 80,
    });
    assert.equal(res.enqueued, false);
    assert.equal(res.reason, "disabled");
    assert.equal(h.capturedJobs.length, 0);
  } finally {
    h.cleanup();
  }
});

test("Scenario 6: post-turn threshold trigger (>= 65%) probes /context, enqueues silent compact, and sends 0 Telegram messages", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ac-s6-"));
  const fakeBin = createFakeAgyBin(dir, { contextPct: 68 });
  const h = createHarness({
    AGY_BIN: fakeBin,
    TELEGRAM_VERBOSE: "silent",
    TELEMETRY_POST_PROMPT: "off",
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  try {
    await h.state.load();
    const ctx = asAppContext(h);
    const topicKey = "-10010:2";
    await h.state.setTopicDefaults(topicKey, { autoCompact: true });

    await runPromptJob(ctx, { chatId: topicKey, kind: "prompt", prompt: "Check inbox" }, () => false);
    assert.equal(h.capturedJobs.length, 1);
    const compactJob = h.capturedJobs[0];
    assert.equal(compactJob.kind, "compact");
    assert.equal(compactJob.priority, "low");
    assert.equal(compactJob.silent, true);
    assert.equal(compactJob.autoCompactTrigger, "threshold");

    const sentBeforeCompact = h.telegram.sentTexts().length;
    await runCompactionJob(ctx, compactJob, new AbortController(), () => false);
    compactJob.resolve();

    assert.equal(h.telegram.sentTexts().length, sentBeforeCompact, "silent compaction must send 0 Telegram messages");
    assert.equal(h.telegram.editedTexts().length, 0);
    const sessionAfter = h.state.session(topicKey);
    assert.equal(sessionAfter?.conversationId, "conv-fresh-2");
    assert.equal(sessionAfter?.consecutiveAutoCompactFailures, 0);
    assert.equal(sessionAfter?.turnsSinceLastAutoCompact, 0);
  } finally {
    h.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Scenario 7: user prompt immediately preempts active and pending silent compaction even with autoInterrupt=false", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ac-s7-"));
  const fakeBin = createFakeAgyBin(dir, { delayMs: 400 });
  const h = createHarness({
    AGY_BIN: fakeBin,
    TELEGRAM_AUTO_INTERRUPT: "0",
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  try {
    await h.state.load();
    const ctx = asAppContext(h);
    const chatId = "-10010:3";

    await h.state.setTopicDefaults(chatId, { autoCompact: true });
    await h.state.setSession(chatId, {
      conversationId: "conv-original-7",
      contextTokens: "120k",
      contextPercentage: 70,
      consecutiveAutoCompactFailures: 1,
    });

    // Replace queue with real worker running compaction / capturing prompt jobs
    const capturedPrompts: string[] = [];
    let compactDone!: () => void;
    const compactFinished = new Promise<void>((r) => { compactDone = r; });

    ctx.queue = new JobQueue(
      8,
      async (job, isCancelled) => {
        if (job.kind === "compact") {
          const controller = new AbortController();
          ctx.controllers.set(controllerKey("prompt", job.chatId), controller);
          try {
            await runCompactionJob(ctx, job, controller, isCancelled);
          } finally {
            ctx.controllers.delete(controllerKey("prompt", job.chatId));
            compactDone();
          }
          return;
        }
        capturedPrompts.push(job.prompt || "");
      },
      {
        onCancel: (id) => {
          ctx.controllers.get(controllerKey("prompt", id))?.abort();
        },
      }
    );

    // Enqueue and start active silent compaction
    const enq = ctx.queue.enqueue({ chatId, kind: "compact", priority: "low", silent: true, prompt: "ignore-me" });
    assert.equal(enq.accepted, true);
    await new Promise((r) => setTimeout(r, 40));

    // User sends a message while silent compaction is active
    enqueueJob(ctx, chatId, { kind: "prompt", prompt: "Urgent user question" });
    await compactFinished;
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(capturedPrompts, ["Urgent user question"], "must not merge silent compaction prompt");
    const sessionAfter = h.state.session(chatId);
    assert.equal(sessionAfter?.conversationId, "conv-original-7", "original session must remain intact");
    assert.equal(sessionAfter?.consecutiveAutoCompactFailures, 1, "preemption must not count as failure");
    assert.equal(h.telegram.sentTexts().length, 0, "preemption must produce 0 Telegram messages");

    // Also verify pending silent compaction is dropped cleanly when manual job arrives
    let dropped = false;
    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((r) => { releaseBlocker = r; });
    ctx.queue = new JobQueue(8, async (job) => {
      if (job.prompt === "blocker") await blockerGate;
    }, { maxConcurrent: 2 });
    ctx.queue.enqueue({ chatId: 99, kind: "prompt", prompt: "blocker" });
    await new Promise((r) => setImmediate(r));
    const pendingCompact = ctx.queue.enqueue({
      chatId: 99,
      kind: "compact",
      priority: "low",
      silent: true,
      onDrop: () => { dropped = true; },
    });
    assert.equal(pendingCompact.accepted, true);
    enqueueJob(ctx, 99, { kind: "prompt", prompt: "next" });
    assert.equal(dropped, true, "pending silent compaction must be removed on manual enqueue");
    releaseBlocker();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    h.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Scenarios 8 & 9: failures 1-2 are silent with cooldown; 3rd sends single micro-alert; 4th suppresses duplicate; success & /new reset", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ac-s89-"));
  const failBin = createFakeAgyBin(dir, { failRehydration: true });
  const okBin = createFakeAgyBin(dir);
  const h = createHarness({
    AGY_BIN: failBin,
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  try {
    await h.state.load();
    const ctx = asAppContext(h);
    const chatId = "-10010:8";
    await h.state.setTopicDefaults(chatId, { autoCompact: true });
    await h.state.setSession(chatId, { conversationId: "conv-orig-8", contextPercentage: 75 });

    // Failure 1 -> silent
    await runCompactionJob(ctx, { chatId, kind: "compact", silent: true }, new AbortController(), () => false);
    assert.equal(h.telegram.sentTexts().length, 0);
    assert.equal(h.state.session(chatId)?.consecutiveAutoCompactFailures, 1);
    assert.equal(h.state.session(chatId)?.conversationId, "conv-orig-8");

    // Cooldown blocks immediate retry
    const blocked = evaluateAutoCompactEligibility({ context: ctx, chatId, trigger: "threshold", contextPercentage: 75 });
    assert.equal(blocked.eligible, false);
    assert.equal(blocked.reason, "cooldown_active");

    // Failure 2 -> silent
    await runCompactionJob(ctx, { chatId, kind: "compact", silent: true }, new AbortController(), () => false);
    assert.equal(h.telegram.sentTexts().length, 0);
    assert.equal(h.state.session(chatId)?.consecutiveAutoCompactFailures, 2);

    // Failure 3 -> single discrete micro-alert
    await runCompactionJob(ctx, { chatId, kind: "compact", silent: true }, new AbortController(), () => false);
    assert.equal(h.telegram.sentTexts().length, 1);
    assert.match(h.telegram.sentTexts()[0], /Auto-compaction failed 3 times in a row/);
    assert.equal(h.state.session(chatId)?.consecutiveAutoCompactFailures, 3);
    assert.ok(h.state.session(chatId)?.autoCompactFailureNotifiedAt);

    // Failure 4 within 24h -> no duplicate alert
    await runCompactionJob(ctx, { chatId, kind: "compact", silent: true }, new AbortController(), () => false);
    assert.equal(h.telegram.sentTexts().length, 1, "must not re-emit alert within 24h");
    assert.equal(h.state.session(chatId)?.consecutiveAutoCompactFailures, 4);

    // After 24h cooldown, another failure would notify again if not reset; verify success resets counter
    h.config.agy.bin = okBin;
    await runCompactionJob(ctx, { chatId, kind: "compact", silent: true }, new AbortController(), () => false);
    assert.equal(h.state.session(chatId)?.consecutiveAutoCompactFailures, 0);
    assert.equal(h.state.session(chatId)?.autoCompactFailureNotifiedAt, undefined);

    // Verify /new also resets failure counter & alert timestamp
    await h.state.setSession(chatId, {
      consecutiveAutoCompactFailures: 3,
      autoCompactFailureNotifiedAt: Date.now() - AUTO_COMPACT_FAILURE_ALERT_COOLDOWN_MS,
    });
    await handleCommand(ctx, topicMessage(-10010, 8, "/new"), "/new", []);
    assert.equal(h.state.session(chatId)?.consecutiveAutoCompactFailures, undefined);
    assert.equal(h.state.session(chatId)?.autoCompactFailureNotifiedAt, undefined);
  } finally {
    h.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Scenarios 10 & 11: subagent guard and post-compaction anti-loop guard", async () => {
  const h = createHarness({ TELEGRAM_ENABLE_TOPICS: "1" });
  try {
    const ctx = asAppContext(h);
    const chatId = "-10010:10";
    await h.state.setTopicDefaults(chatId, { autoCompact: true });
    await h.state.setSession(chatId, {
      conversationId: "conv-10",
      contextPercentage: 75,
      pendingSubagentPoll: {
        conversationId: "conv-10",
        startedAt: Date.now(),
        lastPollAt: Date.now(),
        attempts: 1,
      },
    });

    const subGuard = evaluateAutoCompactEligibility({ context: ctx, chatId, trigger: "threshold", contextPercentage: 75 });
    assert.equal(subGuard.eligible, false);
    assert.equal(subGuard.reason, "subagent_pending");

    // Clear subagent, test anti-loop guard after cooldown expires
    const past = Date.now() - AUTO_COMPACT_COOLDOWN_MS - 60_000;
    await h.state.setSession(chatId, {
      pendingSubagentPoll: null,
      lastAutoCompactedAt: past,
      lastAutoCompactConvId: "conv-10",
      turnsSinceLastAutoCompact: 0,
    });
    const loopGuard = evaluateAutoCompactEligibility({ context: ctx, chatId, trigger: "threshold", contextPercentage: 75 });
    assert.equal(loopGuard.eligible, false);
    assert.equal(loopGuard.reason, "anti_loop_no_user_turn");

    // After 1 user turn, eligible again
    await h.state.setSession(chatId, { turnsSinceLastAutoCompact: 1 });
    const eligible = evaluateAutoCompactEligibility({ context: ctx, chatId, trigger: "threshold", contextPercentage: 75 });
    assert.equal(eligible.eligible, true);
  } finally {
    h.cleanup();
  }
});

test("Scenario 12: idle sweep triggers at >= 180m & >= 30% when idle, skips busy/young/low-pct sessions", async () => {
  const h = createHarness({ TELEGRAM_ENABLE_TOPICS: "1" });
  try {
    const ctx = asAppContext(h);
    const now = Date.now();
    const idleTs = now - 185 * 60_000;

    await h.state.setTopicDefaults("-10010:12a", { autoCompact: true });
    await h.state.setSession("-10010:12a", {
      conversationId: "conv-12a",
      contextPercentage: 38,
      conversationLastModifiedAt: idleTs,
    });

    // Too low pct (25% < 30%)
    await h.state.setTopicDefaults("-10010:12b", { autoCompact: true });
    await h.state.setSession("-10010:12b", {
      conversationId: "conv-12b",
      contextPercentage: 25,
      conversationLastModifiedAt: idleTs,
    });

    // Not idle enough (60m < 180m)
    await h.state.setTopicDefaults("-10010:12c", { autoCompact: true });
    await h.state.setSession("-10010:12c", {
      conversationId: "conv-12c",
      contextPercentage: 45,
      conversationLastModifiedAt: now - 60 * 60_000,
    });

    // Idle disabled (idleMinutes: 0)
    await h.state.setTopicDefaults("-10010:12d", { autoCompact: true, autoCompactIdleMinutes: 0 });
    await h.state.setSession("-10010:12d", {
      conversationId: "conv-12d",
      contextPercentage: 45,
      conversationLastModifiedAt: idleTs,
    });

    const outcomes = runIdleAutoCompactSweep(ctx, now);
    const byId = new Map(outcomes.map((o) => [o.chatId, o]));
    assert.equal(byId.get("-10010:12a")?.enqueued, true);
    assert.equal(byId.get("-10010:12b")?.reason, "below_idle_min_pct");
    assert.equal(byId.get("-10010:12c")?.reason, "not_idle_enough");
    assert.equal(byId.get("-10010:12d")?.reason, "idle_disabled");
    assert.equal(h.capturedJobs.length, 1);
    assert.equal(h.capturedJobs[0].autoCompactTrigger, "idle");
  } finally {
    h.cleanup();
  }
});

test("Scenario 13: /autocompact command, /context toggle, and topicDefaults persistence across /new and reload", async () => {
  const h = createHarness({ TELEGRAM_PRIVATE_ONLY: "false", TELEGRAM_ENABLE_TOPICS: "1" });
  try {
    await h.state.load();
    const ctx = asAppContext(h);
    const chatId = "-10010:13";

    await handleCommand(ctx, topicMessage(-10010, 13, "/autocompact on 60 120"), "/autocompact", ["on", "60", "120"]);
    let resolved = resolveSettingsWithSources(ctx, chatId);
    assert.equal(resolved.settings.autoCompact, true);
    assert.equal(resolved.settings.autoCompactThresholdPct, 60);
    assert.equal(resolved.settings.autoCompactIdleMinutes, 120);
    assert.equal(resolved.sources.autoCompact, "topic");

    // Survives /new
    await handleCommand(ctx, topicMessage(-10010, 13, "/new"), "/new", []);
    resolved = resolveSettingsWithSources(ctx, chatId);
    assert.equal(resolved.settings.autoCompact, true);
    assert.equal(resolved.settings.autoCompactThresholdPct, 60);
    assert.equal(resolved.sources.autoCompact, "topic");

    // Survives StateStore reload from disk
    const reloaded = new StateStore(ctx.config.stateFile);
    await reloaded.load();
    assert.equal(reloaded.topicDefaults(chatId)?.autoCompact, true);
    assert.equal(reloaded.topicDefaults(chatId)?.autoCompactThresholdPct, 60);
    assert.equal(reloaded.topicDefaults(chatId)?.autoCompactIdleMinutes, 120);

    // Toggle via /context inline button
    await handleCallback(ctx, topicCallback("toggle:autocompact:context", -10010, 13));
    assert.equal(settingsFor(ctx, chatId).autoCompact, false);

    // Toggle via /autocompact inline button
    await handleCallback(ctx, topicCallback("toggle:autocompact", -10010, 13));
    assert.equal(settingsFor(ctx, chatId).autoCompact, true);

    // Turn off via command
    await handleCommand(ctx, topicMessage(-10010, 13, "/autocompact off"), "/autocompact", ["off"]);
    assert.equal(settingsFor(ctx, chatId).autoCompact, false);
  } finally {
    h.cleanup();
  }
});

test("AutoCompactSweeper lifecycle starts and stops cleanly", () => {
  const h = createHarness();
  try {
    const services = createAppServices({
      config: h.config,
      state: h.state,
      convDb: h.convDb,
      telegram: h.telegram as any,
    });
    assert.ok(services.autoCompactSweeper instanceof AutoCompactSweeper);
    services.autoCompactSweeper!.start();
    services.autoCompactSweeper!.start(); // idempotent
    shutdownAutoCompact(services);
    shutdownAutoCompact(services); // idempotent
  } finally {
    h.cleanup();
  }
});

test("evaluateAutoCompactEligibility and idle sweep recompute percentage after model switch", async () => {
  const h = createHarness({ TELEGRAM_ENABLE_TOPICS: "1" });
  try {
    const ctx = asAppContext(h);
    const now = Date.now();
    const idleTs = now - 200 * 60_000;

    // 150k tokens on 1M model (stale 15%) switched to 200k Claude model -> 75% (>= 65% threshold)
    const chatToSmall = "-10010:90";
    await h.state.setTopicDefaults(chatToSmall, { autoCompact: true, model: "claude-sonnet-5-5-high" });
    await h.state.setSession(chatToSmall, {
      conversationId: "conv-model-switch-1",
      contextTokens: "150k",
      contextPercentage: 15,
      conversationLastModifiedAt: idleTs,
    });
    const toSmallRes = evaluateAutoCompactEligibility({ context: ctx, chatId: chatToSmall, trigger: "threshold", now });
    assert.equal(toSmallRes.eligible, true);

    // 150k tokens on 200k model (stale 75%) switched to 1M Gemini model -> 15% (< 65% threshold and < 30% idle min)
    const chatToLarge = "-10010:91";
    await h.state.setTopicDefaults(chatToLarge, { autoCompact: true, model: "gemini-4-neon-high" });
    await h.state.setSession(chatToLarge, {
      conversationId: "conv-model-switch-2",
      contextTokens: "150k",
      contextPercentage: 75,
      conversationLastModifiedAt: idleTs,
    });
    const toLargeThreshold = evaluateAutoCompactEligibility({ context: ctx, chatId: chatToLarge, trigger: "threshold", now });
    assert.equal(toLargeThreshold.eligible, false);
    assert.equal(toLargeThreshold.reason, "below_threshold");

    const toLargeIdle = evaluateAutoCompactEligibility({ context: ctx, chatId: chatToLarge, trigger: "idle", now });
    assert.equal(toLargeIdle.eligible, false);
    assert.equal(toLargeIdle.reason, "below_idle_min_pct");
  } finally {
    h.cleanup();
  }
});

test("runCompactionJob returns boolean in silent mode and never calls replyWithHtml", async () => {
  const h = createHarness();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-silent-ret-"));
  try {
    const ctx = asAppContext(h);
    const chatId = 9091;
    const controller = new AbortController();

    const missing = await runCompactionJob(ctx, { chatId, kind: "compact", silent: true }, controller, () => false);
    assert.equal(missing, false);
    assert.equal(h.telegram.sentTexts().length, 0);

    const mockBin = path.join(dir, "mock-agy.js");
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const pIdx = args.indexOf("--print");
const prompt = pIdx >= 0 ? args[pIdx + 1] : "";
if (prompt.includes("Synthesize our active task state")) {
  console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv-s1", response: "Goal: Test\\n• Status: Ok\\n• Next: Done", usage: { input_tokens: 10000 } } }));
} else {
  console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv-s2", response: "Ready.", usage: { input_tokens: 2000 } } }));
}
`,
      { mode: 0o755 }
    );
    h.config.agy.bin = mockBin;
    await h.state.setSession(chatId, {
      conversationId: "conv-s1",
      settings: { model: "gemini-4-neon-high", workspace: h.config.agy.workspace },
    });

    const ok = await runCompactionJob(ctx, { chatId, kind: "compact", silent: true }, controller, () => false);
    assert.equal(ok, true);
    assert.equal(h.telegram.sentTexts().length, 0);
  } finally {
    h.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
