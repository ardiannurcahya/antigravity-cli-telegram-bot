import test from "node:test";
import assert from "node:assert/strict";
import { formatTokenCount } from "../src/domain/usage-math.js";
import { contextButtonLabel, contextActionsKeyboard, mainInlineKeyboard, usageActionsKeyboard } from "../src/ui/inline-keyboards.js";
import { createHarness } from "./helpers/fixtures.js";
import { runCompactionJob } from "../src/usecases/compaction.js";
import type { AgyResult } from "../src/types.js";

test("formatTokenCount correctly formats tokens across ranges", () => {
  assert.equal(formatTokenCount(null), "");
  assert.equal(formatTokenCount(undefined), "");
  assert.equal(formatTokenCount(0), "");
  assert.equal(formatTokenCount(533), "533");
  assert.equal(formatTokenCount(4100), "4.1k");
  assert.equal(formatTokenCount(146300), "146k");
  assert.equal(formatTokenCount(1000000), "1M");
  assert.equal(formatTokenCount(1200000), "1.2M");
});

test("contextButtonLabel renders dynamic labels based on session telemetry", () => {
  assert.equal(contextButtonLabel(null), "🧠 Active Context");
  assert.equal(contextButtonLabel({}), "🧠 Active Context");
  assert.equal(contextButtonLabel({ contextTokens: "142k" }), "🧠 142k");
  assert.equal(contextButtonLabel({ contextTokens: "142k", contextPercentage: 14 }), "🧠 142k (14%)");
});

test("contextActionsKeyboard generates compact, refresh, fork, rewind, and auto-compact toggle buttons", () => {
  const keyboard = contextActionsKeyboard();
  assert.equal(keyboard.inline_keyboard.length, 3);
  assert.equal(keyboard.inline_keyboard[0].length, 2);
  assert.equal(keyboard.inline_keyboard[0][0].text, "🗜️ Compact Context");
  assert.equal(keyboard.inline_keyboard[0][0].callback_data, "action:compact:context");
  assert.equal(keyboard.inline_keyboard[0][1].text, "🔄 Refresh");
  assert.equal(keyboard.inline_keyboard[0][1].callback_data, "action:context");
  assert.equal(keyboard.inline_keyboard[1].length, 2);
  assert.equal(keyboard.inline_keyboard[1][0].text, "🔀 Fork Session");
  assert.equal(keyboard.inline_keyboard[1][0].callback_data, "action:fork");
  assert.equal(keyboard.inline_keyboard[1][1].text, "⏪ Rewind 1 Turn");
  assert.equal(keyboard.inline_keyboard[1][1].callback_data, "action:rewind");
  assert.equal(keyboard.inline_keyboard[2].length, 1);
  assert.equal(keyboard.inline_keyboard[2][0].text, "🗜️ Auto-Compact: Off");
  assert.equal(keyboard.inline_keyboard[2][0].callback_data, "toggle:autocompact:context");

  const enabledKeyboard = contextActionsKeyboard(true);
  assert.equal(enabledKeyboard.inline_keyboard[2][0].text, "🗜️ Auto-Compact: On");
});

test("usageActionsKeyboard shows compact and refresh buttons when a conversation is active", () => {
  const withConv = usageActionsKeyboard(true);
  assert.equal(withConv.inline_keyboard.length, 1);
  assert.deepEqual(withConv.inline_keyboard[0], [
    { text: "🗜️ Compact Context", callback_data: "action:compact:usage" },
    { text: "🔄 Refresh", callback_data: "action:usage" },
  ]);

  const withoutConv = usageActionsKeyboard(false);
  assert.equal(withoutConv.inline_keyboard.length, 1);
  assert.deepEqual(withoutConv.inline_keyboard[0], [
    { text: "🔄 Refresh", callback_data: "action:usage" },
  ]);
});

test("mainInlineKeyboard in dev profile adapts label to session context telemetry", async () => {
  const harness = createHarness();
  const chatId = 12345;

  // Set profile to dev
  await harness.state.setSession(chatId, {
    settings: { menuProfile: "dev" },
  });

  const keyboardDefault = mainInlineKeyboard(harness as any, chatId);
  const devRowDefault = keyboardDefault.inline_keyboard.find((row) => row.some((b) => b.callback_data === "action:context"));
  assert.ok(devRowDefault);
  const contextBtnDefault = devRowDefault.find((b) => b.callback_data === "action:context");
  assert.equal(contextBtnDefault?.text, "🧠 Active Context");

  // Update session with context telemetry
  await harness.state.setSession(chatId, {
    contextTokens: "142k",
    contextPercentage: 14,
  });

  const keyboardWithTelemetry = mainInlineKeyboard(harness as any, chatId);
  const devRowWithTelemetry = keyboardWithTelemetry.inline_keyboard.find((row) => row.some((b) => b.callback_data === "action:context"));
  assert.ok(devRowWithTelemetry);
  const contextBtnWithTelemetry = devRowWithTelemetry.find((b) => b.callback_data === "action:context");
  assert.equal(contextBtnWithTelemetry?.text, "🧠 142k (14%)");

  harness.cleanup();
});

test("runCompactionJob aborts safely when no conversation is active", async () => {
  const harness = createHarness();
  const chatId = 999;
  const controller = new AbortController();

  await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => false);

  const sent = harness.telegram.sentTexts();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /No active AGY conversation to compact/);

  harness.cleanup();
});

test("runCompactionJob fail-safe abort preserves session when synthesis fails", async () => {
  const harness = createHarness();
  const chatId = 1001;
  const controller = new AbortController();

  // Create mock script that fails on synthesis
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const mockScript = path.join(os.tmpdir(), `mock-fail-${Date.now()}.sh`);
  fs.writeFileSync(mockScript, '#!/bin/sh\necho "Simulated model failure" >&2\nexit 1\n', { mode: 0o755 });

  harness.config.agy.bin = mockScript;

  await harness.state.setSession(chatId, {
    conversationId: "original-conv-id",
    settings: { model: "gemini-3.8-flash-high", workspace: harness.config.agy.workspace },
    contextTokens: "150k",
  });

  await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => false);

  // Verify session is still intact (NOT reset)
  const sessionAfter = harness.state.session(chatId);
  assert.equal(sessionAfter?.conversationId, "original-conv-id");
  assert.equal(sessionAfter?.settings?.workspace, harness.config.agy.workspace);

  // Verify failure notification was sent/edited
  const edited = harness.telegram.editedTexts();
  const progressEdit = edited.find((text) => /Compaction aborted/i.test(text));
  assert.ok(progressEdit, "Should have edited progress message with abort notice");

  fs.unlinkSync(mockScript);
  harness.cleanup();
});

test("runCompactionJob successfully executes 3-phase compaction pipeline", async () => {
  const harness = createHarness();
  const chatId = 1002;
  const controller = new AbortController();

  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const mockScript = path.join(os.tmpdir(), `mock-compaction-${Date.now()}.js`);

  const scriptContent = `#!/usr/bin/env node
const args = process.argv.slice(2);
const printIndex = args.indexOf("--print");
const prompt = printIndex >= 0 ? args[printIndex + 1] : "";

if (prompt.includes("Synthesize our active task state")) {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-synth-123",
      response: "1. Objective: Refactor parser\\n2. Modified: src/types.ts\\n3. Next: run tests",
      usage: { input_tokens: 150000, total_tokens: 150500 },
    },
  }));
} else if (prompt.includes("Resuming task from handover snapshot")) {
  if (!prompt.includes("Do not include any token metrics")) {
    console.error("Re-hydration prompt missing anti-hallucination constraint");
    process.exit(1);
  }
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-fresh-999",
      response: "State restored. Resuming next step.",
      usage: { input_tokens: 3500, total_tokens: 3800 },
    },
  }));
} else {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-default",
      response: "default response",
    },
  }));
}
`;
  fs.writeFileSync(mockScript, scriptContent, { mode: 0o755 });
  harness.config.agy.bin = mockScript;

  await harness.state.setSession(chatId, {
    conversationId: "old-saturated-conv-id",
    settings: { model: "gemini-3.8-flash-high", effort: "high", workspace: harness.config.agy.workspace },
    contextTokens: "150k",
    contextPercentage: 15,
  });

  await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => false);

  // Check state after compaction
  const sessionAfter = harness.state.session(chatId);
  assert.equal(sessionAfter?.conversationId, "conv-fresh-999", "Conversation ID must be updated to the fresh session");
  assert.equal(sessionAfter?.settings?.workspace, harness.config.agy.workspace, "Workspace must be preserved");
  assert.equal(sessionAfter?.settings?.model, "gemini-3.8-flash-high", "Model must be preserved");
  assert.equal(sessionAfter?.settings?.effort, "high", "Effort must be preserved");
  assert.equal(sessionAfter?.contextTokens, "3.5k", "Context tokens must reflect new compacted size");

  // Check messages sent to user
  const edited = harness.telegram.editedTexts();
  const successEdit = edited.find((text) => /Context compacted successfully/i.test(text));
  assert.ok(successEdit, "Should have announced successful compaction");
  assert.match(successEdit, /Reduced from ~150k to 3\.5k tokens/i);

  const sent = harness.telegram.sentTexts();
  const modelAck = sent.find((text) => /State restored\. Resuming next step\./i.test(text));
  assert.equal(modelAck, undefined, "Should not deliver redundant separate model acknowledgement to avoid chat clutter");

  fs.unlinkSync(mockScript);
  harness.cleanup();
});

test("runCompactionJob preserves session and delivers handover note when re-hydration fails", async () => {
  const harness = createHarness();
  const chatId = 1003;
  const controller = new AbortController();

  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const mockScript = path.join(os.tmpdir(), `mock-rehydration-fail-${Date.now()}.js`);

  const scriptContent = `#!/usr/bin/env node
const args = process.argv.slice(2);
const printIndex = args.indexOf("--print");
const prompt = printIndex >= 0 ? args[printIndex + 1] : "";

if (prompt.includes("Synthesize our active task state")) {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-synth-1003",
      response: "Synthesized snapshot content for handover",
      usage: { input_tokens: 80000, total_tokens: 80500 },
    },
  }));
} else if (prompt.includes("Resuming task from handover snapshot")) {
  console.error("Simulated re-hydration failure: model API unavailable");
  process.exit(1);
}
`;
  fs.writeFileSync(mockScript, scriptContent, { mode: 0o755 });
  harness.config.agy.bin = mockScript;

  await harness.state.setSession(chatId, {
    conversationId: "original-conv-1003",
    settings: { model: "gemini-3.8-flash-high", workspace: harness.config.agy.workspace },
    contextTokens: "80k",
  });

  await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => false);

  // Verify session remains intact and attached to the original conversation
  const sessionAfter = harness.state.session(chatId);
  assert.equal(sessionAfter?.conversationId, "original-conv-1003", "Session conversation ID must remain intact on failure");
  assert.equal(sessionAfter?.contextTokens, "80k");

  // Verify progress message notified user with bounded message indicating session is preserved
  const edited = harness.telegram.editedTexts();
  const abortEdit = edited.find((text) => /Compaction aborted.*re-hydration failed/i.test(text));
  assert.ok(abortEdit, "Progress message must contain abort notification");
  assert.match(abortEdit, /Original session preserved intact/i);

  // Verify handover snapshot note was delivered via formatted reply
  const sent = harness.telegram.sentTexts();
  const snapshotFallback = sent.find((text) => /Handover snapshot note/i.test(text));
  assert.ok(snapshotFallback, "Snapshot fallback note must be delivered to chat");
  assert.doesNotMatch(snapshotFallback, /&lt;b&gt;/, "Snapshot note must not leak escaped HTML tags");
  assert.match(snapshotFallback, /<b>Handover snapshot note:<\/b>/, "Snapshot note must render bold HTML tag cleanly");

  fs.unlinkSync(mockScript);
  harness.cleanup();
});

test("runCompactionJob preserves session when re-hydration returns no conversation ID", async () => {
  const harness = createHarness();
  const chatId = 1004;
  const controller = new AbortController();

  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const mockScript = path.join(os.tmpdir(), `mock-missing-conv-${Date.now()}.js`);

  const scriptContent = `#!/usr/bin/env node
const args = process.argv.slice(2);
const printIndex = args.indexOf("--print");
const prompt = printIndex >= 0 ? args[printIndex + 1] : "";

if (prompt.includes("Synthesize our active task state")) {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-synth-1004",
      response: "Synthesized snapshot content",
      usage: { input_tokens: 50000, total_tokens: 50200 },
    },
  }));
} else if (prompt.includes("Resuming task from handover snapshot")) {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: null,
      response: "Restored but missing ID",
      usage: { input_tokens: 2000, total_tokens: 2100 },
    },
  }));
}
`;
  fs.writeFileSync(mockScript, scriptContent, { mode: 0o755 });
  harness.config.agy.bin = mockScript;

  await harness.state.setSession(chatId, {
    conversationId: "original-conv-1004",
    settings: { model: "gemini-3.8-flash-high", workspace: harness.config.agy.workspace },
    contextTokens: "50k",
  });

  await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => false);

  // Verify original session is preserved
  const sessionAfter = harness.state.session(chatId);
  assert.equal(sessionAfter?.conversationId, "original-conv-1004", "Session must remain intact if no conversation ID is produced");

  const edited = harness.telegram.editedTexts();
  const abortEdit = edited.find((text) => /did not return a valid conversation ID/i.test(text));
  assert.ok(abortEdit, "Progress message must indicate missing conversation ID");
  assert.match(abortEdit, /Original session preserved intact/i);

  fs.unlinkSync(mockScript);
  harness.cleanup();
});

test("runCompactionJob preserves session when re-hydration is cancelled", async () => {
  const harness = createHarness();
  const chatId = 1005;
  const controller = new AbortController();

  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const mockScript = path.join(os.tmpdir(), `mock-cancelled-${Date.now()}.js`);

  const scriptContent = `#!/usr/bin/env node
const args = process.argv.slice(2);
const printIndex = args.indexOf("--print");
const prompt = printIndex >= 0 ? args[printIndex + 1] : "";

if (prompt.includes("Synthesize our active task state")) {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-synth-1005",
      response: "Snapshot ready",
      usage: { input_tokens: 40000, total_tokens: 40200 },
    },
  }));
} else {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-cancelled",
      response: "Cancelled run",
    },
  }));
}
`;
  fs.writeFileSync(mockScript, scriptContent, { mode: 0o755 });
  harness.config.agy.bin = mockScript;

  await harness.state.setSession(chatId, {
    conversationId: "original-conv-1005",
    settings: { model: "gemini-3.8-flash-high", workspace: harness.config.agy.workspace },
    contextTokens: "40k",
  });

  // Let cancellation trigger when checking after re-hydration
  await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => {
    return true;
  });

  // Verify session remains intact
  const sessionAfter = harness.state.session(chatId);
  assert.equal(sessionAfter?.conversationId, "original-conv-1005", "Session must remain intact if compaction is cancelled");

  fs.unlinkSync(mockScript);
  harness.cleanup();
});

test("runCompactionJob clears continueSession and newProject flags during re-hydration and session commit", async () => {
  const harness = createHarness();
  const chatId = 1006;
  const controller = new AbortController();

  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const mockScript = path.join(os.tmpdir(), `mock-flags-${Date.now()}.js`);

  const scriptContent = `#!/usr/bin/env node
const args = process.argv.slice(2);
const printIndex = args.indexOf("--print");
const prompt = printIndex >= 0 ? args[printIndex + 1] : "";

if (prompt.includes("Synthesize our active task state")) {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-synth-1006",
      response: "Snapshot for flag check",
      usage: { input_tokens: 45000, total_tokens: 45200 },
    },
  }));
} else if (prompt.includes("Resuming task from handover snapshot")) {
  if (args.includes("--continue") || args.includes("--new-project")) {
    console.error("Re-hydration invocation must not inherit --continue or --new-project flags");
    process.exit(1);
  }
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "fresh-conv-1006",
      response: "Fresh compacted session active",
      usage: { input_tokens: 1800, total_tokens: 1900 },
    },
  }));
}
`;
  fs.writeFileSync(mockScript, scriptContent, { mode: 0o755 });
  harness.config.agy.bin = mockScript;

  await harness.state.setSession(chatId, {
    conversationId: "original-conv-1006",
    settings: {
      model: "gemini-3.8-flash-high",
      workspace: harness.config.agy.workspace,
      continueSession: true,
      newProject: true,
    },
    contextTokens: "45k",
  });

  await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => false);

  const sessionAfter = harness.state.session(chatId);
  assert.equal(sessionAfter?.conversationId, "fresh-conv-1006", "Compacted session must be activated");
  assert.equal(sessionAfter?.settings?.continueSession, false, "continueSession must be reset to false");
  assert.equal(sessionAfter?.settings?.newProject, false, "newProject must be reset to false");

  fs.unlinkSync(mockScript);
  harness.cleanup();
});

test("refreshActiveMenu updates open control panel inline keyboard in place", async () => {
  const harness = createHarness();
  const chatId = 1007;

  // Simulate user opening the menu in dev profile
  await harness.state.setSession(chatId, {
    settings: { menuProfile: "dev" },
    lastMenuMessageId: 8888,
    activeMenuScreen: "main",
    contextTokens: "10k",
    contextPercentage: 1,
  });

  const { refreshActiveMenu } = await import("../src/ui/screens.js");
  await refreshActiveMenu(harness as any, chatId);

  const editCalls = harness.telegram.calls.filter((c) => c.method === "editMessageReplyMarkup");
  assert.equal(editCalls.length, 1);
  assert.equal(editCalls[0].payload.message_id, 8888);
  const markup = editCalls[0].payload.reply_markup as any;
  const contextBtn = markup.inline_keyboard.flat().find((b: any) => b.callback_data === "action:context");
  assert.equal(contextBtn?.text, "🧠 10k (1%)");

  harness.cleanup();
});

test("refreshActiveMenu updates clitools screen inline keyboard in place", async () => {
  const harness = createHarness();
  const chatId = 1008;

  // Simulate user opening the clitools submenu
  await harness.state.setSession(chatId, {
    lastMenuMessageId: 9999,
    activeMenuScreen: "clitools",
    contextTokens: "12k",
    contextPercentage: 2,
  });

  const { refreshActiveMenu } = await import("../src/ui/screens.js");
  await refreshActiveMenu(harness as any, chatId);

  const editCalls = harness.telegram.calls.filter((c) => c.method === "editMessageReplyMarkup");
  assert.equal(editCalls.length, 1);
  assert.equal(editCalls[0].payload.message_id, 9999);
  const markup = editCalls[0].payload.reply_markup as any;
  const contextBtn = markup.inline_keyboard.flat().find((b: any) => b.callback_data === "action:context");
  assert.equal(contextBtn?.text, "🧠 12k (2%)");

  harness.cleanup();
});

test("extractCompactionSummary extracts structured goal and bullet points cleanly", async () => {
  const { extractCompactionSummary } = await import("../src/usecases/compaction.js");

  const structuredSnapshot = `Goal: Synchronize live active context metrics
• Status: Validated PTY parser with real token counts
• Next: Implement silent post-response probe
`;
  const res1 = extractCompactionSummary(structuredSnapshot);
  assert.equal(res1.activeGoal, "Synchronize live active context metrics");
  assert.equal(res1.bulletPoints.length, 2);
  assert.equal(res1.bulletPoints[0], "Status: Validated PTY parser with real token counts");
  assert.equal(res1.bulletPoints[1], "Next: Implement silent post-response probe");

  // Conversational snapshot with preamble
  const conversationalSnapshot = `Voici la synthèse de l'état d'avancement pour la reprise de contexte.
---
# Objectif : Mise à niveau de la télémétrie active
• Status: 188 tests au vert
• Next: Déploiement en test
`;
  const res2 = extractCompactionSummary(conversationalSnapshot);
  assert.equal(res2.activeGoal, "Mise à niveau de la télémétrie active");
  assert.equal(res2.bulletPoints.length, 2);
});

async function writeMockCompactionBin(name: string): Promise<string> {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const mockScript = path.join(os.tmpdir(), `${name}-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
  const scriptContent = `#!/usr/bin/env node
const args = process.argv.slice(2);
const printIndex = args.indexOf("--print");
const prompt = printIndex >= 0 ? args[printIndex + 1] : "";

if (prompt.includes("Synthesize our active task state")) {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-synth-1",
      response: "Goal: Resume work\\n• Next: check report",
      usage: { input_tokens: 150000, total_tokens: 150500 },
    },
  }));
} else if (prompt.includes("Resuming task from handover snapshot")) {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-fresh-1",
      response: "Restored.",
      usage: { input_tokens: 4000, total_tokens: 4200 },
    },
  }));
} else {
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-default",
      response: "ok",
    },
  }));
}
`;
  fs.writeFileSync(mockScript, scriptContent, { mode: 0o755 });
  return mockScript;
}

test("runCompactionJob returns false when missing conversation or synthesis fails", async () => {
  const harness = createHarness();
  const chatId = 2001;
  const controller = new AbortController();

  const missingResult = await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => false);
  assert.equal(missingResult, false);

  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const failScript = path.join(os.tmpdir(), `mock-ret-fail-${Date.now()}.sh`);
  fs.writeFileSync(failScript, '#!/bin/sh\necho "boom" >&2\nexit 1\n', { mode: 0o755 });
  harness.config.agy.bin = failScript;

  await harness.state.setSession(chatId, {
    conversationId: "conv-fail",
    settings: { workspace: harness.config.agy.workspace },
  });
  const failResult = await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => false);
  assert.equal(failResult, false);

  fs.unlinkSync(failScript);
  harness.cleanup();
});

test("runCompactionJob ignores 'message is not modified' without duplicate replyWithHtml fallback", async () => {
  const harness = createHarness();
  const chatId = 2002;
  const controller = new AbortController();
  const fs = await import("node:fs");
  const mockScript = await writeMockCompactionBin("mock-not-modified");
  harness.config.agy.bin = mockScript;

  const origEdit = harness.telegram.editMessageText.bind(harness.telegram);
  harness.telegram.editMessageText = async (cId: any, msgId: number, text: string, markup?: any, parseMode?: string) => {
    if (text.includes("Context compacted successfully")) {
      throw new Error("Bad Request: message is not modified");
    }
    return origEdit(cId, msgId, text, markup, parseMode);
  };

  await harness.state.setSession(chatId, {
    conversationId: "conv-orig",
    settings: { model: "gemini-2.5-pro", workspace: harness.config.agy.workspace },
    contextTokens: "150k",
  });

  const ok = await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => false);
  assert.equal(ok, true);

  const summaryReplies = harness.telegram.sentTexts().filter((t) => t.includes("Context compacted successfully"));
  assert.equal(summaryReplies.length, 0, "Should not send a duplicate reply on 'message is not modified'");

  fs.unlinkSync(mockScript);
  harness.cleanup();
});

test("runCompactionJob falls back to replyWithHtml when final editMessageText fails", async () => {
  const harness = createHarness();
  const chatId = 2003;
  const controller = new AbortController();
  const fs = await import("node:fs");
  const mockScript = await writeMockCompactionBin("mock-edit-fallback");
  harness.config.agy.bin = mockScript;

  const origEdit = harness.telegram.editMessageText.bind(harness.telegram);
  harness.telegram.editMessageText = async (cId: any, msgId: number, text: string, markup?: any, parseMode?: string) => {
    if (text.includes("Context compacted successfully")) {
      throw new Error("Bad Request: message to edit not found");
    }
    return origEdit(cId, msgId, text, markup, parseMode);
  };

  await harness.state.setSession(chatId, {
    conversationId: "conv-orig",
    settings: { model: "gemini-2.5-pro", workspace: harness.config.agy.workspace },
    contextTokens: "150k",
  });

  const ok = await runCompactionJob(harness as any, { chatId, kind: "compact" }, controller, () => false);
  assert.equal(ok, true);

  const summaryReplies = harness.telegram.sentTexts().filter((t) => t.includes("Context compacted successfully"));
  assert.equal(summaryReplies.length, 1, "Should fall back to replyWithHtml when edit fails");

  fs.unlinkSync(mockScript);
  harness.cleanup();
});

test("runPromptJob skips followUp when compaction fails and always cleans up controller", async () => {
  const harness = createHarness();
  const { runPromptJob } = await import("../src/usecases/prompt-job.js");
  const chatId = 2004;

  // Missing conversation -> compaction returns false -> followUp must not run
  await runPromptJob(harness as any, { chatId, kind: "compact", followUp: "usage" }, () => false);
  const texts = harness.telegram.sentTexts();
  assert.equal(texts.length, 1);
  assert.match(texts[0], /No active AGY conversation to compact/);
  assert.equal(harness.controllers.size, 0, "Controller must be removed after compact job");

  // Unexpected exception inside compact job -> controller must still be deleted in finally
  const origSession = harness.state.session.bind(harness.state);
  harness.state.session = (() => { throw new Error("state exploded"); }) as any;
  await assert.rejects(
    () => runPromptJob(harness as any, { chatId, kind: "compact", followUp: "usage" }, () => false),
    /state exploded/
  );
  harness.state.session = origSession;
  assert.equal(harness.controllers.size, 0, "Controller must be cleaned up even when runCompactionJob throws");

  harness.cleanup();
});

test("runPromptJob chains followUp report after successful compaction", async () => {
  const harness = createHarness();
  const { runPromptJob } = await import("../src/usecases/prompt-job.js");
  const chatId = 2005;
  const fs = await import("node:fs");
  const mockScript = await writeMockCompactionBin("mock-chain");
  harness.config.agy.bin = mockScript;

  await harness.state.setSession(chatId, {
    conversationId: "conv-chain-orig",
    settings: { model: "gemini-2.5-pro", workspace: harness.config.agy.workspace },
    contextTokens: "150k",
  });

  await runPromptJob(harness as any, { chatId, kind: "compact", followUp: "context" }, () => false);

  const sent = harness.telegram.sentTexts();
  assert.ok(
    sent.some((t) => /Checking active context|Active Context|Context check error/i.test(t)),
    `Expected chained context follow-up activity, got: ${JSON.stringify(sent)}`
  );
  assert.equal(harness.controllers.size, 0, "Controller must be cleaned up after chained followUp");

  fs.unlinkSync(mockScript);
  harness.cleanup();
});



