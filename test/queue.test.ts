import test from "node:test";
import assert from "node:assert/strict";
import { JobQueue, type QueueJob } from "../src/queue.js";
import { enqueueJob } from "../src/usecases/enqueue.js";
import type { AppContext } from "../src/context.js";

test("processes one job at a time and preserves queue order", async () => {
  const seen: string[] = []; let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
  const queue = new JobQueue(2, async (job) => { seen.push(job.prompt); if (job.prompt === "first") await gate; });
  assert.equal(queue.enqueue({ chatId: 1, prompt: "first" }).accepted, true); assert.equal(queue.enqueue({ chatId: 1, prompt: "second" }).accepted, true); assert.equal(queue.enqueue({ chatId: 1, prompt: "third" }).accepted, true); assert.equal(queue.enqueue({ chatId: 1, prompt: "fourth" }).accepted, false);
  await new Promise((resolve) => setImmediate(resolve)); assert.deepEqual(seen, ["first"]); release(); await new Promise((resolve) => setTimeout(resolve, 20)); assert.deepEqual(seen, ["first", "second", "third"]);
});

test("cancels queued jobs for one chat without touching another", () => { const queue = new JobQueue(4, async () => undefined); queue.enqueue({ chatId: 1, prompt: "one" }); queue.enqueue({ chatId: 2, prompt: "two" }); queue.enqueue({ chatId: 1, prompt: "three" }); const result = queue.cancelForChat(1); assert.equal(result.removed, 1); assert.equal(queue.statusForChat(1).queued, 0); assert.equal(queue.statusForChat(2).queued, 1); });

test("prioritizes manual prompts over queued low-priority cron jobs", async () => {
  const order: string[] = [];
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  const queue = new JobQueue(6, async (job) => {
    order.push(job.prompt || job.cronJobId || "");
    if (job.prompt === "blocker") await gate;
  }, { maxConcurrent: 1, maxCronConcurrent: 1, maxCronQueued: 2 });

  assert.equal(queue.enqueue({ chatId: 1, prompt: "blocker" }).accepted, true);
  await new Promise((resolve) => setImmediate(resolve));

  // With blocker active, 1 manual slot is occupied so a cron job is rejected as cron_busy.
  const busyCron = queue.enqueue({ chatId: 1, kind: "cron", priority: "low", queueKey: "cron:c1", cronJobId: "c1" });
  assert.equal(busyCron.accepted, false);
  assert.equal(busyCron.reason, "cron_busy");

  releaseFirst();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ["blocker"]);
});

test("cron jobs with dedicated queueKey do not block manual prompts on same chat and respect priority", async () => {
  const order: string[] = [];
  let releaseManual1!: () => void;
  const gate1 = new Promise<void>((resolve) => { releaseManual1 = resolve; });
  let releaseCron!: () => void;
  const gateCron = new Promise<void>((resolve) => { releaseCron = resolve; });

  const queue = new JobQueue(8, async (job) => {
    order.push(job.cronJobId || job.prompt || "");
    if (job.prompt === "manual-1") await gate1;
    if (job.cronJobId === "job-a") await gateCron;
  }, { maxConcurrent: 2, maxCronConcurrent: 1, maxCronQueued: 2 });

  // Cron starts on slot 1 with queueKey cron:job-a
  assert.equal(queue.enqueue({ chatId: 10, kind: "cron", priority: "low", queueKey: "cron:job-a", cronJobId: "job-a" }).accepted, true);
  await new Promise((resolve) => setImmediate(resolve));

  // Manual prompt on the exact same chat 10 runs concurrently on slot 2 without waiting for cron.
  assert.equal(queue.statusForChat(10).active, null);
  assert.equal(queue.enqueue({ chatId: 10, prompt: "manual-1" }).accepted, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["job-a", "manual-1"]);

  // Release both and verify manual priority ahead of cron when queued simultaneously.
  releaseCron();
  releaseManual1();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test("cancelForChat preserves cron jobs while cancelByKey drops them and calls onDrop", async () => {
  let dropped = false;
  let releaseBlocker!: () => void;
  const gate = new Promise<void>((resolve) => { releaseBlocker = resolve; });

  const queue = new JobQueue(6, async (job) => {
    if (job.cronJobId === "active-cron") await gate;
  }, { maxConcurrent: 2, maxCronConcurrent: 1, maxCronQueued: 2 });

  assert.equal(queue.enqueue({ chatId: 1, kind: "cron", priority: "low", queueKey: "cron:active-cron", cronJobId: "active-cron" }).accepted, true);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    queue.enqueue({
      chatId: 1,
      kind: "cron",
      priority: "low",
      queueKey: "cron:queued-cron",
      cronJobId: "queued-cron",
      onDrop: () => { dropped = true; },
    }).accepted,
    true
  );

  // Manual cancel for chat 1 must not drop cron jobs.
  const chatCancel = queue.cancelForChat(1);
  assert.equal(chatCancel.removed, 0);
  assert.equal(dropped, false);

  // Keyed cancel removes queued cron and invokes onDrop.
  const cronCancel = queue.cancelByKey("cron:queued-cron");
  assert.equal(cronCancel.removed, 1);
  assert.equal(dropped, true);

  releaseBlocker();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test("cancelByPrefix drops queued cron jobs, cancels active cron jobs, and preserves manual jobs", async () => {
  let droppedQueuedCron = false;
  let droppedManual = false;
  let releaseManual!: () => void;
  const manualGate = new Promise<void>((resolve) => { releaseManual = resolve; });
  let releaseCron!: () => void;
  const cronGate = new Promise<void>((resolve) => { releaseCron = resolve; });

  const queue = new JobQueue(8, async (job) => {
    if (job.prompt === "manual-active") await manualGate;
    if (job.cronJobId === "cron-active") await cronGate;
  }, { maxConcurrent: 3, maxCronConcurrent: 1, maxCronQueued: 2 });

  assert.equal(queue.enqueue({ chatId: 2, kind: "cron", priority: "low", queueKey: "cron:cron-active", cronJobId: "cron-active" }).accepted, true);
  assert.equal(queue.enqueue({ chatId: 1, prompt: "manual-active" }).accepted, true);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    queue.enqueue({
      chatId: 2,
      kind: "cron",
      priority: "low",
      queueKey: "cron:cron-queued",
      cronJobId: "cron-queued",
      onDrop: () => { droppedQueuedCron = true; },
    }).accepted,
    true
  );
  assert.equal(queue.enqueue({ chatId: 1, prompt: "manual-queued", onDrop: () => { droppedManual = true; } }).accepted, true);

  const cancelled = queue.cancelByPrefix("cron:");
  assert.equal(cancelled.removed, 1);
  assert.equal(cancelled.activeCancelled, 1);
  assert.equal(droppedQueuedCron, true);
  assert.equal(droppedManual, false);
  assert.equal(queue.statusForChat(1).queued, 1);
  assert.ok(queue.statusForChat(1).active);

  releaseCron();
  releaseManual();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test("enqueueJob preserves followUp on queued jobs", async () => {
  const enqueued: QueueJob[] = [];
  const queue = new JobQueue(4, async (job) => { enqueued.push(job); });
  const fakeContext = {
    queue,
    config: { telegram: { autoInterrupt: false } },
  } as unknown as AppContext;

  enqueueJob(fakeContext, 123, { kind: "compact", followUp: "usage" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0]?.kind, "compact");
  assert.equal(enqueued[0]?.followUp, "usage");
});
