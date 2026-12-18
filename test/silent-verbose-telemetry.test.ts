import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHarness } from "./helpers/fixtures.js";
import { handleCommand } from "../src/router/commands.js";
import { handleCallback } from "../src/router/callbacks.js";
import { resolveSettingsWithSources, settingsFor, updateSessionSettings } from "../src/domain/settings.js";
import { runPromptJob } from "../src/usecases/prompt-job.js";
import { sessionInfoHtml, topicProfileHtml } from "../src/ui/messages.js";
import type { AppContext } from "../src/context.js";
import type { TelegramUpdate } from "../src/types.js";

function textUpdate(chatId: number, text: string, threadId?: number): TelegramUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 42,
      chat: { id: chatId, type: threadId ? "supergroup" : "private" },
      from: { id: 111 },
      text,
      ...(threadId !== undefined ? { message_thread_id: threadId, is_topic_message: true } : {}),
    },
  };
}

function callbackUpdate(chatId: number, data: string, threadId?: number): TelegramUpdate {
  return {
    update_id: 2,
    callback_query: {
      id: "cb-1",
      from: { id: 111 },
      data,
      message: {
        message_id: 99,
        chat: { id: chatId, type: threadId ? "supergroup" : "private" },
        ...(threadId !== undefined ? { message_thread_id: threadId, is_topic_message: true } : {}),
      },
    },
  };
}

function createFakeAgyBin(dir: string): string {
  const scriptPath = path.join(dir, "fake-agy.mjs");
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--print")) {
  if (args.some((arg) => arg.includes("__FAIL__"))) {
    process.stderr.write("Simulated AGY CLI failure\\n");
    process.exit(1);
  }
  const events = [
    { event: "init", conversation_id: "conv-silent-1", init: { model: "gemini-4-hydrogen-low" } },
    { event: "step_update", step_update: { type: "thinking", status: "done" } },
    {
      event: "result",
      conversation_id: "conv-silent-1",
      result: {
        response: "Clean assistant reply.",
        model: "gemini-4-hydrogen-low",
        status: "SUCCESS",
        duration_ms: 120,
        num_turns: 1,
        tool_calls: 0,
        usage: { input_tokens: 1500, output_tokens: 120, cache_read_tokens: 500, total_tokens: 2120 }
      }
    }
  ];
  for (const ev of events) {
    process.stdout.write(JSON.stringify(ev) + "\\n");
  }
  process.exit(0);
}
// Fast exit for PTY /context probe
process.stdout.write("Active Context: 2.0k / 1.0M (0%)\\n");
process.exit(0);
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

test("verbose=silent with telemetryPostPrompt=inline skips startup bubble, keeps typing, and edits inline telemetry", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-silent-inline-"));
  const fakeBin = createFakeAgyBin(tempDir);
  const h = createHarness({
    AGY_BIN: fakeBin,
    TELEGRAM_VERBOSE: "silent",
    TELEMETRY_POST_PROMPT: "inline",
  });
  try {
    await h.state.load();
    await runPromptJob(h as unknown as AppContext, { id: "j1", chatId: 500, kind: "prompt", prompt: "Hi" }, () => false);

    const sent = h.telegram.sentTexts();
    assert.equal(sent.some((t) => t.includes("AGY is starting")), false, "startup bubble must not be sent");
    assert.ok(h.telegram.calls.some((c) => c.method === "sendChatAction"), "typing indicator must be sent");
    assert.ok(sent.some((t) => t.includes("Clean assistant reply.")), "final reply must be sent");

    const replyCall = h.telegram.calls.find(
      (c) => c.method === "sendMessage" && String(c.payload.text).includes("Clean assistant reply.")
    );
    assert.equal(replyCall?.payload.reply_markup, undefined, "inline telemetry reply must omit ReplyKeyboardMarkup so Telegram allows editMessageText");

    const edited = h.telegram.editedTexts();
    assert.ok(edited.some((t) => t.includes("blockquote expandable")), "inline telemetry quote must be appended via edit");
  } finally {
    h.cleanup();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("telemetryPostPrompt=inline falls back to follow-up message when editMessageText fails", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-inline-fallback-"));
  const fakeBin = createFakeAgyBin(tempDir);
  const h = createHarness({
    AGY_BIN: fakeBin,
    TELEGRAM_VERBOSE: "silent",
    TELEMETRY_POST_PROMPT: "inline",
  });
  try {
    await h.state.load();
    h.telegram.failNext("editMessageText", new Error("Bad Request: message can't be edited"));
    await runPromptJob(h as unknown as AppContext, { id: "j1b", chatId: 504, kind: "prompt", prompt: "Hi" }, () => false);

    const sent = h.telegram.sentTexts();
    assert.ok(sent.some((t) => t.includes("Clean assistant reply.")), "final reply must be sent");
    assert.ok(
      sent.some((t) => t.includes("blockquote expandable") || t.includes("Run:")),
      "telemetry must fall back to a follow-up message when in-place edit fails"
    );
  } finally {
    h.cleanup();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("verbose=silent with telemetryPostPrompt=progress still creates startup bubble for in-place telemetry", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-silent-progress-"));
  const fakeBin = createFakeAgyBin(tempDir);
  const h = createHarness({
    AGY_BIN: fakeBin,
    TELEGRAM_VERBOSE: "silent",
    TELEMETRY_POST_PROMPT: "progress",
  });
  try {
    await h.state.load();
    await runPromptJob(h as unknown as AppContext, { id: "j2", chatId: 501, kind: "prompt", prompt: "Hi" }, () => false);

    const sent = h.telegram.sentTexts();
    assert.ok(sent[0]?.includes("AGY is starting"), "startup bubble must be created when telemetry mode is progress");
    const edited = h.telegram.editedTexts();
    assert.ok(edited.some((t) => t.includes("blockquote expandable")), "progress bubble must be updated with telemetry");
  } finally {
    h.cleanup();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("verbose=silent with telemetryPostPrompt=off sends only the clean final answer", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-silent-off-"));
  const fakeBin = createFakeAgyBin(tempDir);
  const h = createHarness({
    AGY_BIN: fakeBin,
    TELEGRAM_VERBOSE: "silent",
    TELEMETRY_POST_PROMPT: "off",
  });
  try {
    await h.state.load();
    await runPromptJob(h as unknown as AppContext, { id: "j3", chatId: 502, kind: "prompt", prompt: "Hi" }, () => false);

    const sent = h.telegram.sentTexts();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Clean assistant reply\./);
    assert.equal(h.telegram.editedTexts().length, 0);
  } finally {
    h.cleanup();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("verbose=silent with AGY CLI failure reports error via reply without startup bubble", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-silent-err-"));
  const fakeBin = createFakeAgyBin(tempDir);
  const h = createHarness({
    AGY_BIN: fakeBin,
    TELEGRAM_VERBOSE: "silent",
    TELEMETRY_POST_PROMPT: "inline",
  });
  try {
    await h.state.load();
    await runPromptJob(h as unknown as AppContext, { id: "j4", chatId: 503, kind: "prompt", prompt: "__FAIL__" }, () => false);

    const sent = h.telegram.sentTexts();
    assert.equal(sent.some((t) => t.includes("AGY is starting")), false);
    assert.ok(sent.some((t) => t.includes("AGY failed:")), "CLI failure must be surfaced to user via reply");
  } finally {
    h.cleanup();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("per-topic telemetryPostPrompt isolation, /telemetry command UX, /new preservation, and /savedefault", async () => {
  const h = createHarness({
    TELEGRAM_PRIVATE_ONLY: "false",
    TELEGRAM_ENABLE_TOPICS: "1",
    TELEMETRY_POST_PROMPT: "message",
  });
  try {
    await h.state.load();
    const ctx = h as unknown as AppContext;
    const topicA = "-10010:11";
    const topicB = "-10010:22";

    // /telemetry invalid + separate alias
    await handleCommand(ctx, textUpdate(-10010, "/telemetry bogus", 11).message!, "/telemetry", ["bogus"]);
    assert.match(h.telegram.sentTexts().at(-1) || "", /Invalid telemetry mode/);

    await handleCommand(ctx, textUpdate(-10010, "/telemetry separate", 11).message!, "/telemetry", ["separate"]);
    assert.equal(settingsFor(ctx, topicA).telemetryPostPrompt, "message");

    // Save inline for Topic A and off for Topic B
    await handleCommand(ctx, textUpdate(-10010, "/telemetry inline", 11).message!, "/telemetry", ["inline"]);
    await handleCallback(ctx, callbackUpdate(-10010, "action:savetopic:telemetry", 11).callback_query!);
    await handleCommand(ctx, textUpdate(-10010, "/telemetry off", 22).message!, "/telemetry", ["off"]);
    await handleCallback(ctx, callbackUpdate(-10010, "action:savetopic:telemetry", 22).callback_query!);

    assert.equal(settingsFor(ctx, topicA).telemetryPostPrompt, "inline");
    assert.equal(settingsFor(ctx, topicB).telemetryPostPrompt, "off");

    // Temporary session override cleared on /new while topic default survives
    await updateSessionSettings(ctx, topicA, { telemetryPostPrompt: "progress" });
    assert.equal(resolveSettingsWithSources(ctx, topicA).sources.telemetryPostPrompt, "session");
    await handleCommand(ctx, textUpdate(-10010, "/new", 11).message!, "/new", []);
    const afterNew = resolveSettingsWithSources(ctx, topicA);
    assert.equal(afterNew.settings.telemetryPostPrompt, "inline");
    assert.equal(afterNew.sources.telemetryPostPrompt, "topic");
    assert.match(sessionInfoHtml(ctx, topicA), /Telemetry:.*inline.*📌/);
    assert.match(topicProfileHtml(ctx, topicA), /Telemetry:.*inline.*\(topic\)/);

    // Reset topic defaults restores global
    await handleCallback(ctx, callbackUpdate(-10010, "action:resettopic", 11).callback_query!);
    assert.equal(resolveSettingsWithSources(ctx, topicA).sources.telemetryPostPrompt, "global");
    assert.equal(settingsFor(ctx, topicA).telemetryPostPrompt, "message");

    // 1:1 DM /savedefault writes TELEMETRY_POST_PROMPT to .env
    await handleCommand(ctx, textUpdate(777, "/telemetry inline").message!, "/telemetry", ["inline"]);
    await handleCommand(ctx, textUpdate(777, "/savedefault").message!, "/savedefault", []);
    const envContent = fs.readFileSync(ctx.config.envFile!, "utf8");
    assert.match(envContent, /TELEMETRY_POST_PROMPT=inline/);
    assert.equal(ctx.config.telegram.telemetryPostPrompt, "inline");
  } finally {
    h.cleanup();
  }
});
