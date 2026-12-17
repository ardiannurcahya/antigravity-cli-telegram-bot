import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppServices, shutdownCronServices } from "../src/bot.js";
import { CRON_SILENT_TOKEN, CronScheduler, CronStore } from "../src/cron/index.js";
import { ConversationDatabase } from "../src/db.js";
import { handleUpdate } from "../src/router/updates.js";
import { StateStore } from "../src/state.js";
import { loadConfig } from "../src/config.js";
import { parseCronAddInput } from "../src/usecases/cron-command.js";
import { buildCronConversationTitle, buildCronExecutionPrompt, triggerCronJob, validateCronTriggerAccess } from "../src/usecases/cron-runner.js";
import { runPromptJob } from "../src/usecases/prompt-job.js";
import type { AgyConfig, AgyResult, RunnerOptions } from "../src/types.js";
import { asAppContext, callbackUpdate, createHarness, textUpdate } from "./helpers/fixtures.js";
import { FakeTelegramClient } from "./helpers/fake-telegram.js";

function createRealQueueHarness(env: Record<string, string> = {}) {
  const harness = createHarness({ ALLOW_CRON: "1", ...env });
  // Swap queue worker to real runPromptJob while keeping fake Telegram & isolated temp paths.
  const ctx = asAppContext(harness);
  const { JobQueue } = awaitOrSyncQueue();
  harness.queue = new JobQueue(
    harness.config.queue.maxSize,
    (job, isCancelled) => runPromptJob(ctx, job, isCancelled),
    {
      maxConcurrent: 4,
      maxCronConcurrent: harness.config.cron?.maxConcurrent ?? 1,
      maxCronQueued: harness.config.cron?.maxQueueSize ?? 2,
    }
  );
  return harness;
}

// Re-export JobQueue synchronously for helper
import { JobQueue } from "../src/queue.js";
function awaitOrSyncQueue() {
  return { JobQueue };
}

test("cron is opt-in: ALLOW_CRON=0 leaves services.cron unset and /cron informs user", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cron-disabled-"));
  try {
    fs.mkdirSync(path.join(dir, "workspace"), { recursive: true });
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_ALLOWED_USER_IDS: "111",
      AGY_WORKSPACE: path.join(dir, "workspace"),
      AGY_DB_PATH: path.join(dir, "conv.db"),
      STATE_FILE: path.join(dir, "state.json"),
      TEMP_DIR: path.join(dir, "tmp"),
    });
    const services = createAppServices({
      config,
      state: new StateStore(config.stateFile),
      convDb: new ConversationDatabase(config.agy.dbPath),
      telegram: new FakeTelegramClient() as unknown as AppContext["telegram"],
    });
    assert.equal(services.cron, undefined);

    await handleUpdate(services, textUpdate(500, "/cron"));
    const sent = (services.telegram as unknown as FakeTelegramClient).sentTexts();
    assert.ok(sent.some((t) => t.includes("ALLOW_CRON=1") && t.includes("disabled")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type AppContext = import("../src/context.js").AppContext;

test("parseCronAddInput supports pipe, shorthand, and --accept-edits flag", () => {
  const piped = parseCronAddInput("daily 08:30 | Summarize open PRs");
  assert.deepEqual(piped, { scheduleRaw: "daily 08:30", prompt: "Summarize open PRs", mode: "plan" });

  const short = parseCronAddInput("every 2h Check CI status\nInclude failures");
  assert.deepEqual(short, {
    scheduleRaw: "every 2h",
    prompt: "Check CI status\nInclude failures",
    mode: "plan",
  });

  const acceptEdits = parseCronAddInput("--accept-edits weekdays 09:00 | Fix lint errors");
  assert.deepEqual(acceptEdits, {
    scheduleRaw: "weekdays 09:00",
    prompt: "Fix lint errors",
    mode: "accept-edits",
  });

  const invalid = parseCronAddInput("daily 08:30 |");
  assert.ok("error" in invalid);
});

test("/cron add, list, topic scoping, and /cron all manage scheduled jobs", async () => {
  const harness = createHarness({ ALLOW_CRON: "1", TELEGRAM_PRIVATE_ONLY: "0" });
  try {
    const ctx = asAppContext(harness);

    // Add job in topic -100123:45
    await handleUpdate(ctx, {
      update_id: 1,
      message: {
        message_id: 10,
        message_thread_id: 45,
        is_topic_message: true,
        chat: { id: -100123, type: "supergroup" },
        from: { id: 111 },
        text: "/cron add every 1h | Topic digest",
      },
    });
    // Add job in DM 777
    await handleUpdate(ctx, textUpdate(777, "/cron add daily 08:30 | Morning check"));

    assert.equal(harness.cron?.listJobs().length, 2);
    assert.equal(harness.cron?.listJobs("-100123:45").length, 1);

    // /cron in DM 777 shows only DM 777 job
    harness.telegram.calls = [];
    await handleUpdate(ctx, textUpdate(777, "/cron"));
    const chatHtml = harness.telegram.sentTexts().at(-1) || "";
    assert.ok(chatHtml.includes("Morning check"));
    assert.ok(!chatHtml.includes("Topic digest"));

    // /cron all shows both jobs
    harness.telegram.calls = [];
    await handleUpdate(ctx, textUpdate(777, "/cron all"));
    const allHtml = harness.telegram.sentTexts().at(-1) || "";
    assert.ok(allHtml.includes("Morning check"));
    assert.ok(allHtml.includes("Topic digest"));
  } finally {
    harness.cleanup();
  }
});

test("/cron add --accept-edits requires /agy-confirm and can be aborted with /cancel", async () => {
  const harness = createHarness({ ALLOW_CRON: "1" });
  try {
    const ctx = asAppContext(harness);

    await handleUpdate(ctx, textUpdate(777, "/cron add --accept-edits every 1h | Apply lint fixes"));
    assert.equal(harness.cron?.listJobs().length, 0);
    assert.ok(harness.pendingCronConfirmations.has("777"));

    // /cancel discards pending confirmation
    await handleUpdate(ctx, textUpdate(777, "/cancel"));
    assert.equal(harness.pendingCronConfirmations.has("777"), false);
    assert.equal(harness.cron?.listJobs().length, 0);

    // Re-stage and confirm via /agy-confirm
    await handleUpdate(ctx, textUpdate(777, "/cron add every 1h --accept-edits | Apply lint fixes"));
    assert.ok(harness.pendingCronConfirmations.has("777"));

    await handleUpdate(ctx, textUpdate(777, "/agy-confirm"));
    assert.equal(harness.pendingCronConfirmations.has("777"), false);
    const jobs = harness.cron?.listJobs() ?? [];
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].mode, "accept-edits");
  } finally {
    harness.cleanup();
  }
});

test("/agy-confirm rejects expired pending --accept-edits cron confirmations", async () => {
  const harness = createHarness({ ALLOW_CRON: "1" });
  try {
    const ctx = asAppContext(harness);
    harness.pendingCronConfirmations.set("777", {
      chatId: 777,
      userId: 111,
      scheduleRaw: "every 1h",
      prompt: "Apply lint fixes",
      mode: "accept-edits",
      workspace: null,
      createdAt: Date.now() - 6 * 60_000,
    });

    await handleUpdate(ctx, textUpdate(777, "/agy-confirm"));
    assert.equal(harness.pendingCronConfirmations.has("777"), false);
    assert.equal(harness.cron?.listJobs().length, 0);
    assert.ok(harness.telegram.sentTexts().at(-1)?.toLowerCase().includes("expired"));
  } finally {
    harness.cleanup();
  }
});

test("triggerCronJob re-validates allowlist, privateOnly, and workspace boundary at trigger time", async () => {
  const harness = createHarness({
    ALLOW_CRON: "1",
    TELEGRAM_PRIVATE_ONLY: "1",
    TELEGRAM_ALLOWED_USER_IDS: "111",
    TELEGRAM_ALLOWED_CHAT_IDS: "777",
  });
  try {
    const ctx = asAppContext(harness);
    const job = await harness.cron!.addJob({
      chatId: 777,
      userId: 111,
      prompt: "Check repo",
      schedule: "every 1h",
      workspace: harness.config.agy.workspace,
    });

    // Valid initially
    assert.equal(validateCronTriggerAccess(ctx, job).allowed, true);

    // Removed user
    const removedUserJob = { ...job, userId: 999 };
    let invoked = false;
    const res1 = await triggerCronJob(ctx, removedUserJob, {
      runAgyFn: async () => {
        invoked = true;
        throw new Error("should not run");
      },
    });
    assert.equal(res1.outcome, "skipped_unauthorized");
    assert.equal(invoked, false);

    // Disallowed chat
    const badChatJob = { ...job, chatId: 888 };
    const res2 = await triggerCronJob(ctx, badChatJob);
    assert.equal(res2.outcome, "skipped_unauthorized");

    // Topic rejected when privateOnly=true
    const topicJob = { ...job, chatId: "-100123:42" };
    const res3 = await triggerCronJob(ctx, topicJob);
    assert.equal(res3.outcome, "skipped_unauthorized");

    // Outside workspace boundary
    const escapeWsJob = { ...job, workspace: "/etc" };
    const res4 = await triggerCronJob(ctx, escapeWsJob);
    assert.equal(res4.outcome, "skipped_unauthorized");
  } finally {
    harness.cleanup();
  }
});

test("triggerCronJob runs isolated ephemeral session, forbids silent permission escalation, and attaches Continue button", async () => {
  const harness = createRealQueueHarness({
    AGY_ALLOW_DANGEROUSLY_SKIP_PERMISSIONS: "1",
  });
  try {
    const ctx = asAppContext(harness);
    const activeConvId = "11111111-1111-4111-8111-111111111111";
    const cronConvId = "22222222-2222-4222-8222-222222222222";
    await harness.state.setSession(777, { conversationId: activeConvId, conversationTitle: "Active chat" });

    const job = await harness.cron!.addJob({
      chatId: 777,
      userId: 111,
      prompt: "Summarize PRs",
      schedule: "every 1h",
    });

    let capturedPrompt: string | undefined;
    let capturedConvArg: string | null | undefined;
    let capturedOptions: RunnerOptions | undefined;
    let capturedConfig: AgyConfig | undefined;

    let capturedTitleUpdate: { id: string; title: string } | undefined;
    const origUpdateTitle = harness.convDb.updateConversationTitle.bind(harness.convDb);
    harness.convDb.updateConversationTitle = (id: string, title: string) => {
      capturedTitleUpdate = { id, title };
      return origUpdateTitle(id, title);
    };

    const res = await triggerCronJob(ctx, job, {
      runAgyFn: async (cfg, prompt, convId, opts) => {
        capturedConfig = cfg;
        capturedPrompt = prompt;
        capturedConvArg = convId;
        capturedOptions = opts;
        return {
          text: "2 PRs opened today.",
          parsed: null,
          events: [],
          conversationId: cronConvId,
          model: "gemini-3.8-flash-high",
          usage: null,
          durationMs: 120,
          numTurns: 1,
          toolCalls: 1,
          status: "SUCCESS",
        } satisfies AgyResult;
      },
    });

    assert.equal(res.outcome, "success");
    assert.ok(capturedPrompt?.includes("[Scheduled autonomous task"));
    assert.ok(capturedPrompt?.includes("Current time:"));
    assert.ok(capturedPrompt?.includes("do not create an implementation_plan.md"));
    assert.ok(capturedPrompt?.includes("do not run shell commands"));
    assert.ok(capturedPrompt?.includes(CRON_SILENT_TOKEN));
    assert.ok(capturedPrompt?.endsWith("Summarize PRs"));
    assert.equal(capturedConvArg, null);
    assert.equal(capturedOptions?.mode, "plan");
    assert.equal(capturedOptions?.continueSession, false);
    assert.equal(capturedOptions?.dangerouslySkipPermissions, false);
    assert.ok(capturedConfig?.workspace);

    // Main session must remain completely untouched
    assert.equal(harness.state.session(777)?.conversationId, activeConvId);

    const lastSend = harness.telegram.lastPayload("sendMessage");
    assert.ok(String(lastSend?.text).includes("2 PRs opened today."));
    const markup = lastSend?.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    assert.equal(markup.inline_keyboard[0][0].text, "💬 Continue this session");
    assert.equal(markup.inline_keyboard[0][0].callback_data, `resume:keep:${cronConvId}`);
    assert.deepEqual(capturedTitleUpdate, { id: cronConvId, title: "⏰ Summarize PRs" });
    assert.equal(buildCronConversationTitle("  Line1\n  Line2  "), "⏰ Line1 Line2");
    assert.equal(buildCronConversationTitle(""), "⏰ Scheduled task");
    const longTitle = buildCronConversationTitle("A".repeat(120), 20);
    assert.equal(longTitle.length, 20);
    assert.ok(longTitle.endsWith("…"));
  } finally {
    harness.cleanup();
  }
});

test("triggerCronJob suppresses exact [CRON_SILENT] and falls back to sending non-exact output", async () => {
  const harness = createRealQueueHarness();
  try {
    const ctx = asAppContext(harness);
    const job = await harness.cron!.addJob({
      chatId: 777,
      userId: 111,
      prompt: "Check alerts",
      schedule: "every 1h",
    });

    const deletedIds: string[] = [];
    const origDelete = harness.convDb.deleteConversation.bind(harness.convDb);
    harness.convDb.deleteConversation = (id: string) => {
      deletedIds.push(id);
      return origDelete(id);
    };

    const ephemeralSilentId = "33333333-3333-4333-8333-333333333333";
    const silentRes = await triggerCronJob(ctx, job, {
      runAgyFn: async () => ({
        text: `  ${CRON_SILENT_TOKEN}  `,
        parsed: null,
        events: [],
        conversationId: ephemeralSilentId,
        model: null,
        usage: null,
        durationMs: 50,
        numTurns: 1,
        toolCalls: 0,
        status: "SUCCESS",
      }),
    });

    assert.equal(silentRes.outcome, "silent");
    assert.equal(harness.telegram.sentTexts().length, 0);
    assert.deepEqual(deletedIds, [ephemeralSilentId]);

    // Non-exact match containing token must still be delivered
    const nonExactRes = await triggerCronJob(ctx, job, {
      runAgyFn: async () => ({
        text: `Alert found! (note: did not return ${CRON_SILENT_TOKEN})`,
        parsed: null,
        events: [],
        conversationId: null,
        model: null,
        usage: null,
        durationMs: 50,
        numTurns: 1,
        toolCalls: 0,
        status: "SUCCESS",
      }),
    });

    assert.equal(nonExactRes.outcome, "success");
    assert.equal(harness.telegram.sentTexts().length, 1);
  } finally {
    harness.cleanup();
  }
});

test("triggerCronJob handles per-job timeout and skipped_busy when queue is occupied", async () => {
  const harness = createRealQueueHarness({ CRON_JOB_TIMEOUT_MS: "50" });
  try {
    const ctx = asAppContext(harness);
    const job = await harness.cron!.addJob({
      chatId: 777,
      userId: 111,
      prompt: "Slow task",
      schedule: "every 1h",
    });

    const timeoutRes = await triggerCronJob(ctx, job, {
      runAgyFn: async (_cfg, _prompt, _convId, opts) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
        }),
    });

    assert.equal(timeoutRes.outcome, "timeout");
    assert.ok(harness.telegram.sentTexts().some((t) => t.includes("timed out")));

    // Simulate queue full/busy on a 1-slot queue
    const busyHarness = createHarness({ ALLOW_CRON: "1" });
    try {
      const busyCtx = asAppContext(busyHarness);
      busyHarness.queue.enqueue({ chatId: 777, prompt: "manual active" });
      await new Promise((resolve) => setImmediate(resolve));
      const busyRes = await triggerCronJob(busyCtx, job);
      assert.equal(busyRes.outcome, "skipped_busy");
    } finally {
      busyHarness.cleanup();
    }
  } finally {
    harness.cleanup();
  }
});

test("buildCronExecutionPrompt formats timestamp, trims prompt, and adapts guidance by mode", () => {
  const fixedNow = new Date("2026-12-13T16:15:00.000Z");
  const planPrompt = buildCronExecutionPrompt("  Check open PRs  \n", {
    mode: "plan",
    timezone: "Europe/Paris",
    now: fixedNow,
  });
  assert.ok(planPrompt.includes("17:15 (Europe/Paris)"));
  assert.ok(planPrompt.includes("implementation_plan.md"));
  assert.ok(planPrompt.includes("do not run shell commands"));
  assert.ok(planPrompt.includes(CRON_SILENT_TOKEN));
  assert.ok(planPrompt.endsWith("Check open PRs"));

  const editPrompt = buildCronExecutionPrompt("Fix lint", {
    mode: "accept-edits",
    timezone: "Europe/Paris",
    now: fixedNow,
  });
  assert.ok(editPrompt.includes("execute allowed edits directly"));
  assert.ok(!editPrompt.includes("do not run shell commands"));
});

test("inline cron callbacks pause, resume, switch scope, and delete jobs in-place", async () => {
  const harness = createHarness({ ALLOW_CRON: "1" });
  try {
    const ctx = asAppContext(harness);
    const job = await harness.cron!.addJob({
      chatId: 777,
      userId: 111,
      prompt: "Daily digest",
      schedule: "daily 08:30",
    });

    await handleUpdate(ctx, { update_id: 1, callback_query: callbackUpdate(`cron:toggle:${job.id}:chat`, 777, 42) });
    assert.equal(harness.cron?.getJob(job.id)?.status, "paused");
    assert.ok(harness.telegram.editedTexts().at(-1)?.includes("⏸️"));

    await handleUpdate(ctx, { update_id: 2, callback_query: callbackUpdate(`cron:toggle:${job.id}:chat`, 777, 42) });
    assert.equal(harness.cron?.getJob(job.id)?.status, "active");

    await handleUpdate(ctx, { update_id: 3, callback_query: callbackUpdate("cron:list:all", 777, 42) });
    assert.ok(harness.telegram.editedTexts().at(-1)?.includes("all chats"));

    await handleUpdate(ctx, { update_id: 4, callback_query: callbackUpdate(`cron:delete:${job.id}:chat`, 777, 42) });
    assert.equal(harness.cron?.getJob(job.id), null);
    assert.ok(harness.telegram.editedTexts().at(-1)?.includes("No scheduled tasks"));
  } finally {
    harness.cleanup();
  }
});

test("inline cron:run callback shows immediate toast, typing, running notice, and refreshes list on completion", async () => {
  const harness = createHarness({ ALLOW_CRON: "1" });
  try {
    const ctx = asAppContext(harness);
    const job = await harness.cron!.addJob({
      chatId: 777,
      userId: 111,
      prompt: "Check time",
      schedule: "every 1h",
    });

    let resolveRun!: (result: import("../src/cron/index.js").CronTriggerResult) => void;
    harness.cron!.runNow = () =>
      new Promise((resolve) => {
        resolveRun = resolve;
      });

    await handleUpdate(ctx, { update_id: 1, callback_query: callbackUpdate(`cron:run:${job.id}:chat`, 777, 42) });

    const answerPayload = harness.telegram.lastPayload("answerCallbackQuery");
    assert.ok(String(answerPayload?.text).includes(`▶️ Running ${job.id}`));

    const chatActionPayload = harness.telegram.lastPayload("sendChatAction");
    assert.equal(chatActionPayload?.action, "typing");

    const runningEdit = harness.telegram.editedTexts().at(-1) || "";
    assert.ok(runningEdit.includes("⏳"));
    assert.ok(runningEdit.includes("Running"));
    assert.ok(runningEdit.includes(job.id));

    resolveRun({ outcome: "success" });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const refreshedEdit = harness.telegram.editedTexts().at(-1) || "";
    assert.ok(!refreshedEdit.includes("⏳ <i>Running"));
    assert.ok(refreshedEdit.includes(job.id));
  } finally {
    harness.cleanup();
  }
});

test("shutdownCronServices stops scheduler, aborts cron:* jobs, clears pending confirmations, and leaves manual jobs intact", async () => {
  const harness = createHarness({ ALLOW_CRON: "1" });
  try {
    const ctx = asAppContext(harness);
    await harness.cron!.start();

    let cronAborted = false;
    let manualAborted = false;
    let cronDropped = false;

    const cronController = new AbortController();
    cronController.signal.addEventListener("abort", () => { cronAborted = true; }, { once: true });
    const manualController = new AbortController();
    manualController.signal.addEventListener("abort", () => { manualAborted = true; }, { once: true });

    harness.controllers.set("cron:job-1", cronController);
    harness.controllers.set("prompt:777", manualController);

    assert.equal(
      harness.queue.enqueue({
        chatId: 777,
        kind: "cron",
        priority: "low",
        queueKey: "cron:job-active",
        cronJobId: "job-active",
      }).accepted,
      true
    );
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(
      harness.queue.enqueue({
        chatId: 777,
        kind: "cron",
        priority: "low",
        queueKey: "cron:job-queued",
        cronJobId: "job-queued",
        onDrop: () => { cronDropped = true; },
      }).accepted,
      true
    );

    await handleUpdate(ctx, textUpdate(777, "/cron add --accept-edits every 1h | Apply lint fixes"));
    assert.equal(harness.pendingCronConfirmations.has("777"), true);

    shutdownCronServices(ctx);

    assert.equal(cronAborted, true);
    assert.equal(manualAborted, false);
    assert.equal(cronDropped, true);
    assert.equal(harness.pendingCronConfirmations.size, 0);

    await handleUpdate(ctx, textUpdate(777, "/agy-confirm"));
    assert.equal(harness.cron?.listJobs().length, 0);
    const replyText = harness.telegram.sentTexts().at(-1) || "";
    assert.ok(replyText.includes("scheduled task confirmation"));
    assert.ok(replyText.includes("restart"));
  } finally {
    harness.cleanup();
  }
});

test("CronScheduler marks an interrupted in-flight once job as completed on restart without re-triggering", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cron-restart-"));
  try {
    const storeFile = path.join(dir, "cron.json");
    const store1 = new CronStore(storeFile, { minIntervalMs: 1000 });
    const scheduler1 = new CronScheduler({
      store: store1,
      onTrigger: async () => ({ outcome: "success" }),
    });
    const job = await scheduler1.addJob({
      chatId: 777,
      userId: 111,
      prompt: "One-shot interrupted by SIGTERM",
      schedule: "in 10s",
    });

    // Simulate triggerJob clearing nextRunAt right before SIGTERM interrupts execution.
    await store1.update(job.id, { nextRunAt: null });

    let triggeredAfterRestart = 0;
    const store2 = new CronStore(storeFile, { minIntervalMs: 1000 });
    const scheduler2 = new CronScheduler({
      store: store2,
      onTrigger: async () => {
        triggeredAfterRestart += 1;
        return { outcome: "success" };
      },
    });
    await scheduler2.start();
    try {
      const recovered = scheduler2.getJob(job.id);
      assert.equal(recovered?.status, "completed");
      assert.equal(recovered?.nextRunAt, null);
      assert.equal(triggeredAfterRestart, 0);
    } finally {
      scheduler2.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("/cron help includes prompt-injection and MCP side-effect heads-up for plan mode", async () => {
  const harness = createHarness({ ALLOW_CRON: "1" });
  try {
    const ctx = asAppContext(harness);
    await handleUpdate(ctx, textUpdate(777, "/cron help"));
    const helpText = harness.telegram.sentTexts().at(-1) || "";
    assert.ok(helpText.includes("prompt-injection"));
    assert.ok(helpText.includes("MCP"));
  } finally {
    harness.cleanup();
  }
});

test("triggerCronJob uses CRON_MODEL override without mutating chat session model and falls back when unset", async () => {
  const overrideHarness = createRealQueueHarness({
    AGY_MODEL: "gemini-4-hydrogen-medium",
    CRON_MODEL: "gemini-4-hydrogen-low",
  });
  try {
    const ctx = asAppContext(overrideHarness);
    await overrideHarness.state.setSession(777, {
      settings: { model: "gemini-4-hydrogen-medium" },
    });
    const job = await overrideHarness.cron!.addJob({
      chatId: 777,
      userId: 111,
      prompt: "Check inbox",
      schedule: "every 1h",
    });

    let capturedModel: string | null | undefined;
    const res = await triggerCronJob(ctx, job, {
      runAgyFn: async (_cfg, _prompt, _convId, opts) => {
        capturedModel = opts?.model;
        return {
          text: "[CRON_SILENT]",
          parsed: null,
          events: [],
          conversationId: null,
          model: "gemini-4-hydrogen-low",
          usage: null,
          durationMs: 25,
          numTurns: 1,
          toolCalls: 0,
          status: "SUCCESS",
        } satisfies AgyResult;
      },
    });

    assert.equal(res.outcome, "silent");
    assert.equal(capturedModel, "gemini-4-hydrogen-low");
    assert.equal(overrideHarness.state.session(777)?.settings?.model, "gemini-4-hydrogen-medium");
  } finally {
    overrideHarness.cleanup();
  }

  const fallbackHarness = createRealQueueHarness({
    AGY_MODEL: "gemini-4-hydrogen-medium",
  });
  try {
    const ctx = asAppContext(fallbackHarness);
    await fallbackHarness.state.setSession(777, {
      settings: { model: "gemini-4-hydrogen-medium" },
    });
    const job = await fallbackHarness.cron!.addJob({
      chatId: 777,
      userId: 111,
      prompt: "Check inbox",
      schedule: "every 1h",
    });

    let capturedModel: string | null | undefined;
    const res = await triggerCronJob(ctx, job, {
      runAgyFn: async (_cfg, _prompt, _convId, opts) => {
        capturedModel = opts?.model;
        return {
          text: "[CRON_SILENT]",
          parsed: null,
          events: [],
          conversationId: null,
          model: "gemini-4-hydrogen-medium",
          usage: null,
          durationMs: 25,
          numTurns: 1,
          toolCalls: 0,
          status: "SUCCESS",
        } satisfies AgyResult;
      },
    });

    assert.equal(res.outcome, "silent");
    assert.equal(capturedModel, "gemini-4-hydrogen-medium");
  } finally {
    fallbackHarness.cleanup();
  }
});
