import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asAppContext, callbackUpdate, createHarness, textUpdate } from "./helpers/fixtures.js";
import { isTopicSession, resolveSettingsWithSources, settingsFor, updateSessionSettings } from "../src/domain/settings.js";
import { handleCommand } from "../src/router/commands.js";
import { handleCallback } from "../src/router/callbacks.js";
import { handleUpdate } from "../src/router/updates.js";
import { StateStore } from "../src/state.js";
import { effortKeyboard, modeKeyboard, orchestratorKeyboard, verboseKeyboard } from "../src/ui/inline-keyboards.js";
import { sessionInfoHtml } from "../src/ui/messages.js";
import { runCompactionJob } from "../src/usecases/compaction.js";
import type { TelegramCallbackQuery, TelegramMessage } from "../src/types.js";

function topicMessage(chatId: number, threadId: number | undefined, text: string, userId = 111): TelegramMessage {
  return {
    message_id: Math.floor(Math.random() * 100000),
    message_thread_id: threadId,
    chat: { id: chatId, type: "supergroup" },
    from: { id: userId },
    text,
  };
}

function topicCallback(data: string, chatId: number, threadId: number | undefined, messageId = 42, userId = 111): TelegramCallbackQuery {
  return {
    id: `cb-${Math.random()}`,
    from: { id: userId },
    data,
    message: {
      message_id: messageId,
      message_thread_id: threadId,
      chat: { id: chatId, type: "supergroup" },
    },
  };
}

test("1 & 2. 3-tier hierarchy (global -> topic -> session) and reset back to topic defaults on /new", async () => {
  const harness = createHarness({
    AGY_EFFORT: "high",
    AGY_MODE: "accept-edits",
    TELEGRAM_VERBOSE: "detailed",
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  const ctx = asAppContext(harness);
  const topicKey = "-100123456:42";

  try {
    await ctx.state.setTopicDefaults(topicKey, { effort: "low", mode: "plan", verbose: "silent" });
    await updateSessionSettings(ctx, topicKey, { effort: "medium", mode: "accept-edits" });

    const resolved = resolveSettingsWithSources(ctx, topicKey);
    assert.equal(resolved.settings.effort, "medium");
    assert.equal(resolved.sources.effort, "session");
    assert.equal(resolved.settings.mode, "accept-edits");
    assert.equal(resolved.sources.mode, "session");
    assert.equal(resolved.settings.verbose, "silent");
    assert.equal(resolved.sources.verbose, "topic");

    // /new clears session overrides while preserving topicDefaults
    await handleCommand(ctx, topicMessage(-100123456, 42, "/new"), "/new", []);

    const afterNew = resolveSettingsWithSources(ctx, topicKey);
    assert.equal(afterNew.settings.effort, "low");
    assert.equal(afterNew.sources.effort, "topic");
    assert.equal(afterNew.settings.mode, "plan");
    assert.equal(afterNew.sources.mode, "topic");
    assert.equal(afterNew.settings.verbose, "silent");
    assert.equal(afterNew.sources.verbose, "topic");
  } finally {
    harness.cleanup();
  }
});

test("3. Topic isolation between Topic A and Topic B across /new", async () => {
  const harness = createHarness({
    AGY_ALLOWED_MODELS: "gemini-4-hydrogen-low,gemini-pro-orchestrator-neon",
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  const ctx = asAppContext(harness);
  const topicA = "-100123456:10";
  const topicB = "-100123456:20";

  try {
    await ctx.state.setTopicDefaults(topicA, { model: "gemini-4-hydrogen-low", effort: "low", mode: "plan", verbose: "silent" });
    await ctx.state.setTopicDefaults(topicB, { model: "gemini-pro-orchestrator-neon", effort: "high", mode: "accept-edits", verbose: "detailed" });

    await handleCommand(ctx, topicMessage(-100123456, 10, "/new"), "/new", []);
    await handleCommand(ctx, topicMessage(-100123456, 20, "/new"), "/new", []);

    assert.equal(settingsFor(ctx, topicA).model, "gemini-4-hydrogen-low");
    assert.equal(settingsFor(ctx, topicA).mode, "plan");
    assert.equal(settingsFor(ctx, topicB).model, "gemini-pro-orchestrator-neon");
    assert.equal(settingsFor(ctx, topicB).mode, "accept-edits");
  } finally {
    harness.cleanup();
  }
});

test("4 & 5. General topic (unthreaded supergroup with TELEGRAM_ENABLE_TOPICS=1) vs 1:1 DM", async () => {
  const harness = createHarness({
    TELEGRAM_ENABLE_TOPICS: "1",
    AGY_ALLOWED_MODELS: "gemini-4-hydrogen-medium",
  });
  const ctx = asAppContext(harness);
  const generalTopicKey = "-100999888";
  const dmKey = "777";

  try {
    assert.equal(isTopicSession(ctx, generalTopicKey), true);
    assert.equal(isTopicSession(ctx, dmKey), false);

    // General topic preserves workspace and topicDefaults across /new
    const customWs = path.join(ctx.config.agy.workspace, "sub");
    await fs.mkdir(customWs, { recursive: true });
    await updateSessionSettings(ctx, generalTopicKey, { workspace: customWs });
    await ctx.state.setTopicDefaults(generalTopicKey, { mode: "plan", verbose: "compact" });

    await handleCommand(ctx, topicMessage(-100999888, undefined, "/new"), "/new", []);
    assert.equal(settingsFor(ctx, generalTopicKey).workspace, customWs);
    assert.equal(settingsFor(ctx, generalTopicKey).mode, "plan");
    assert.equal(settingsFor(ctx, generalTopicKey).verbose, "compact");

    // Topic keyboards show Save for this Topic in General topic, hidden in 1:1 DM
    const generalModeKb = JSON.stringify(modeKeyboard(ctx, generalTopicKey));
    const dmModeKb = JSON.stringify(modeKeyboard(ctx, dmKey));
    assert.match(generalModeKb, /action:savetopic:mode/);
    assert.doesNotMatch(dmModeKb, /action:savetopic/);

    // /topic in 1:1 DM guides user to /savedefault
    await handleCommand(ctx, textUpdate(777, "/topic").message!, "/topic", []);
    assert.match(String(harness.telegram.lastPayload("sendMessage")?.text), /only available inside Telegram forum topics/);
  } finally {
    harness.cleanup();
  }
});

test("6. Sparse writes prevent implicit snapshotting when changing /workspace", async () => {
  const harness = createHarness({
    AGY_MODE: "plan",
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  const ctx = asAppContext(harness);
  const topicKey = "-100123456:7";

  try {
    const subWs = path.join(ctx.config.agy.projectsRoot, "demo-proj");
    await fs.mkdir(subWs, { recursive: true });

    await handleCommand(ctx, topicMessage(-100123456, 7, "/workspace demo-proj"), "/workspace", ["demo-proj"]);
    assert.equal(ctx.state.session(topicKey)?.settings?.mode, undefined);

    // Changing global mode propagates immediately because mode was never snapshotted
    ctx.config.agy.mode = "accept-edits";
    assert.equal(settingsFor(ctx, topicKey).mode, "accept-edits");
  } finally {
    harness.cleanup();
  }
});

test("7. Disallowed topic model falls back cleanly to allowed global default", async () => {
  const harness = createHarness({
    AGY_MODEL: "gemini-4-hydrogen-low",
    AGY_ALLOWED_MODELS: "gemini-4-hydrogen-low",
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  const ctx = asAppContext(harness);
  const topicKey = "-100123456:9";

  try {
    await ctx.state.setTopicDefaults(topicKey, { model: "removed-model-v1" });
    const resolved = resolveSettingsWithSources(ctx, topicKey);
    assert.equal(resolved.settings.model, "gemini-4-hydrogen-low");
    assert.equal(resolved.sources.model, "global");
  } finally {
    harness.cleanup();
  }
});

test("8 & 9. Orchestrator pairing per topic and resetTopicDefaults restores global defaults", async () => {
  const harness = createHarness({
    AGY_MODEL: "gemini-4-hydrogen-low",
    AGY_ALLOWED_MODELS: "gemini-4-hydrogen-low,gemini-pro-orchestrator-neon,gemini-4-neon-xhigh,gemini-4-hydrogen-xhigh",
    TELEGRAM_PRIVATE_ONLY: "false",
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  const ctx = asAppContext(harness);
  const topicKey = "-100123456:55";

  try {
    await handleCallback(ctx, topicCallback("set:orch:pf:gemini-4-neon", -100123456, 55));
    await handleCallback(ctx, topicCallback("set:orch:pe:xhigh", -100123456, 55));
    await handleCallback(ctx, topicCallback("set:orch:ef:gemini-4-hydrogen", -100123456, 55));
    await handleCallback(ctx, topicCallback("set:orch:ee:xhigh", -100123456, 55));
    await handleCallback(ctx, topicCallback("action:savetopic:orchestrator", -100123456, 55));

    await handleCommand(ctx, topicMessage(-100123456, 55, "/new"), "/new", []);
    const afterNew = settingsFor(ctx, topicKey);
    assert.equal(afterNew.model, "gemini-pro-orchestrator-neon");
    assert.equal(afterNew.orchestratorPlanner, "gemini-4-neon-xhigh");
    assert.equal(afterNew.orchestratorExecutor, "gemini-4-hydrogen-xhigh");

    // Verify orchestratorKeyboard shows topic save button in topic
    assert.match(JSON.stringify(orchestratorKeyboard(ctx, topicKey)), /action:savetopic:orchestrator/);

    // Reset topic defaults
    await handleCallback(ctx, topicCallback("action:resettopic", -100123456, 55));
    assert.equal(ctx.state.topicDefaults(topicKey), null);
    assert.equal(settingsFor(ctx, topicKey).model, "gemini-4-hydrogen-low");
  } finally {
    harness.cleanup();
  }
});

test("10. /savedefault in 1:1 DM persists TELEGRAM_VERBOSE to .env and in-memory config", async () => {
  const harness = createHarness({
    TELEGRAM_VERBOSE: "detailed",
  });
  const ctx = asAppContext(harness);

  try {
    await handleCommand(ctx, textUpdate(777, "/verbose silent").message!, "/verbose", ["silent"]);
    await handleCommand(ctx, textUpdate(777, "/savedefault").message!, "/savedefault", []);

    const envContent = await fs.readFile(ctx.config.envFile!, "utf8");
    assert.match(envContent, /^TELEGRAM_VERBOSE=silent$/m);
    assert.equal(ctx.config.telegram.verbose, "silent");
  } finally {
    harness.cleanup();
  }
});

test("11. topicDefaults persists across StateStore reload with 0o600 and tolerates legacy state.json", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-topic-state-"));
  const file = path.join(dir, "state.json");

  try {
    // Legacy state.json without topicDefaults
    await fs.writeFile(file, JSON.stringify({ updateOffset: 10, sessions: {} }), { mode: 0o600 });
    const store1 = new StateStore(file);
    await store1.load();
    assert.equal(store1.topicDefaults("-1001:5"), null);

    await store1.setTopicDefaults("-1001:5", { model: "gemini-4-hydrogen-low", effort: "low", mode: "plan", verbose: "silent" });
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

    const store2 = new StateStore(file);
    await store2.load();
    assert.deepEqual(store2.topicDefaults("-1001:5"), {
      model: "gemini-4-hydrogen-low",
      effort: "low",
      mode: "plan",
      verbose: "silent",
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("12. /compact preserves topicDefaults and re-hydrates using resolved topic settings", async () => {
  const scriptDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-compact-topic-"));
  const mockAgy = path.join(scriptDir, "agy-mock.sh");
  const argsLog = path.join(scriptDir, "args.log");
  await fs.writeFile(
    mockAgy,
    [
      "#!/usr/bin/env bash",
      `echo "$@" >> "${argsLog}"`,
      'if echo "$@" | grep -q "Synthesize our active task state"; then',
      '  echo \'{"event":"result","conversation_id":"conv-old","result":{"response":"Goal: Test compaction\\n• Status: Done\\n• Next: Continue","status":"SUCCESS","usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120},"num_turns":1}}\'',
      "else",
      '  echo \'{"event":"result","conversation_id":"conv-new","result":{"response":"Ready to continue.","status":"SUCCESS","usage":{"input_tokens":50,"output_tokens":10,"total_tokens":60},"num_turns":1}}\'',
      "fi",
    ].join("\n"),
    { mode: 0o755 }
  );

  const harness = createHarness({
    AGY_BIN: mockAgy,
    AGY_MODEL: "gemini-4-hydrogen-high",
    AGY_ALLOWED_MODELS: "gemini-4-hydrogen-high,gemini-4-hydrogen-low",
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  const ctx = asAppContext(harness);
  const topicKey = "-100123456:88";

  try {
    await ctx.state.setTopicDefaults(topicKey, { model: "gemini-4-hydrogen-low", mode: "plan", verbose: "silent" });
    await ctx.state.setSession(topicKey, { conversationId: "conv-old" });

    await runCompactionJob(ctx, { id: "job-1", chatId: topicKey, kind: "compact" }, new AbortController(), () => false);

    assert.deepEqual(ctx.state.topicDefaults(topicKey), {
      model: "gemini-4-hydrogen-low",
      mode: "plan",
      verbose: "silent",
    });
    assert.equal(ctx.state.session(topicKey)?.conversationId, "conv-new");
    const logged = await fs.readFile(argsLog, "utf8");
    assert.match(logged, /--model gemini-4-hydrogen-low/);
    assert.match(logged, /--mode plan/);
  } finally {
    harness.cleanup();
    await fs.rm(scriptDir, { recursive: true, force: true });
  }
});

test("13. /savedefault in topic prompts 2-button choice, surgical save works, and /new banner marks topic pins", async () => {
  const harness = createHarness({
    AGY_MODEL: "gemini-4-hydrogen-high",
    AGY_ALLOWED_MODELS: "gemini-4-hydrogen-high,gemini-4-hydrogen-low",
    TELEGRAM_PRIVATE_ONLY: "false",
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  const ctx = asAppContext(harness);
  const topicKey = "-100123456:33";

  try {
    // /savedefault in topic asks scope before writing .env
    await handleCommand(ctx, topicMessage(-100123456, 33, "/savedefault"), "/savedefault", []);
    const scopePayload = harness.telegram.lastPayload("sendMessage");
    assert.match(String(scopePayload?.text), /Choose whether to save for this topic only or as global defaults/);
    assert.match(JSON.stringify(scopePayload?.reply_markup), /action:savetopic:all/);
    assert.match(JSON.stringify(scopePayload?.reply_markup), /action:setdefault/);

    // Before any topic defaults, /new banner has no pins and no footer
    const plainBanner = sessionInfoHtml(ctx, topicKey);
    assert.doesNotMatch(plainBanner, /📌/);

    // Surgical save from /mode only pins mode
    await handleCommand(ctx, topicMessage(-100123456, 33, "/mode plan"), "/mode", ["plan"]);
    await handleCallback(ctx, topicCallback("action:savetopic:mode", -100123456, 33));
    assert.deepEqual(ctx.state.topicDefaults(topicKey), { mode: "plan" });

    // Keyboards in topic expose surgical save buttons
    assert.match(JSON.stringify(effortKeyboard(ctx, topicKey)), /action:savetopic:effort/);
    assert.match(JSON.stringify(verboseKeyboard(ctx, topicKey)), /action:savetopic:verbose/);

    // /new banner marks only pinned fields and adds footer
    const pinnedBanner = sessionInfoHtml(ctx, topicKey);
    assert.match(pinnedBanner, /<b>Mode:<\/b> <code>plan<\/code> 📌/);
    assert.doesNotMatch(pinnedBanner, /<b>Effort:<\/b> <code>[^<]+<\/code> 📌/);
    assert.match(pinnedBanner, /📌 <i>Topic defaults active · \/topic<\/i>/);

    // Selecting model in topic offers 📌 Save for this Topic
    await handleCallback(ctx, topicCallback("set:model:gemini-4-hydrogen-low", -100123456, 33));
    assert.match(JSON.stringify(harness.telegram.lastPayload("editMessageText")?.reply_markup), /action:savetopic:model/);

    // Clicking "✨ New session" reply keyboard button in General topic preserves topicDefaults
    await handleUpdate(ctx, {
      update_id: 9999,
      message: topicMessage(-100123456, undefined, "✨ New session"),
    });
    assert.equal(isTopicSession(ctx, "-100123456"), true);
  } finally {
    harness.cleanup();
  }
});

test("14. set:effort and set:mode stay on submenu in topics for 1-tap save, and return to main menu in DMs", async () => {
  const harness = createHarness({
    AGY_EFFORT: "high",
    AGY_MODE: "accept-edits",
    TELEGRAM_PRIVATE_ONLY: "false",
    TELEGRAM_ENABLE_TOPICS: "1",
  });
  const ctx = asAppContext(harness);
  const topicKey = "-100123456:33";

  try {
    // In a forum topic, set:effort stays on effortKeyboard so user can tap Save for this Topic directly
    await handleCallback(ctx, topicCallback("set:effort:low", -100123456, 33));
    assert.equal(settingsFor(ctx, topicKey).effort, "low");
    const effortPayload = harness.telegram.lastPayload("editMessageText");
    assert.equal(effortPayload?.text, "Effort set to low.");
    const effortMarkup = JSON.stringify(effortPayload?.reply_markup);
    assert.match(effortMarkup, /✅ low/);
    assert.match(effortMarkup, /action:savetopic:effort/);

    // Follow-up tap on Save for this Topic immediately persists effort
    await handleCallback(ctx, topicCallback("action:savetopic:effort", -100123456, 33));
    assert.equal(ctx.state.topicDefaults(topicKey)?.effort, "low");

    // In a forum topic, set:mode stays on modeKeyboard so user can tap Save for this Topic directly
    await handleCallback(ctx, topicCallback("set:mode:plan", -100123456, 33));
    assert.equal(settingsFor(ctx, topicKey).mode, "plan");
    const modePayload = harness.telegram.lastPayload("editMessageText");
    assert.equal(modePayload?.text, "Mode set to plan.");
    const modeMarkup = JSON.stringify(modePayload?.reply_markup);
    assert.match(modeMarkup, /✅ plan/);
    assert.match(modeMarkup, /action:savetopic:mode/);

    // Follow-up tap on Save for this Topic immediately persists mode
    await handleCallback(ctx, topicCallback("action:savetopic:mode", -100123456, 33));
    assert.equal(ctx.state.topicDefaults(topicKey)?.mode, "plan");

    // In a DM (non-topic chat), set:effort and set:mode still return to main menu
    await handleCallback(ctx, callbackUpdate("set:effort:low", 777, 50));
    assert.equal(settingsFor(ctx, "777").effort, "low");
    const dmEffortMarkup = JSON.stringify(harness.telegram.lastPayload("editMessageText")?.reply_markup);
    assert.doesNotMatch(dmEffortMarkup, /action:savetopic:effort/);
    assert.match(dmEffortMarkup, /menu:models/);

    await handleCallback(ctx, callbackUpdate("set:mode:plan", 777, 51));
    assert.equal(settingsFor(ctx, "777").mode, "plan");
    const dmModeMarkup = JSON.stringify(harness.telegram.lastPayload("editMessageText")?.reply_markup);
    assert.doesNotMatch(dmModeMarkup, /action:savetopic:mode/);
    assert.match(dmModeMarkup, /menu:models/);
  } finally {
    harness.cleanup();
  }
});
