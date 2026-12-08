import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CRON_SILENT_TOKEN,
  CronScheduler,
  CronStore,
  MAX_TIMEOUT_MS,
  computeNextRunAt,
  isSilentCronOutput,
  parseDurationMs,
  parseSchedule,
  type CronClock,
  type CronJob,
  type CronTriggerResult,
} from "../src/cron/index.js";

interface FakeTimer {
  id: number;
  runAt: number;
  delay: number;
  fn: () => void;
}

class FakeClock implements CronClock {
  private currentMs: number;
  private nextId = 1;
  private readonly timers = new Map<number, FakeTimer>();
  public readonly armedDelays: number[] = [];

  public constructor(initialMs: number) {
    this.currentMs = initialMs;
  }

  public now = (): number => this.currentMs;

  public setTimeout = (fn: () => void, ms: number): number => {
    const id = this.nextId++;
    const delay = Math.max(0, ms);
    this.armedDelays.push(delay);
    this.timers.set(id, { id, runAt: this.currentMs + delay, delay, fn });
    return id;
  };

  public clearTimeout = (handle: unknown): void => {
    if (typeof handle === "number") {
      this.timers.delete(handle);
    }
  };

  public pendingTimerCount(): number {
    return this.timers.size;
  }

  public async flushAsync(): Promise<void> {
    for (let i = 0; i < 8; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  public async advanceBy(ms: number): Promise<void> {
    const target = this.currentMs + ms;
    while (true) {
      let earliest: FakeTimer | null = null;
      for (const timer of this.timers.values()) {
        if (timer.runAt <= target && (!earliest || timer.runAt < earliest.runAt)) {
          earliest = timer;
        }
      }
      if (!earliest) break;
      this.timers.delete(earliest.id);
      this.currentMs = earliest.runAt;
      earliest.fn();
      await this.flushAsync();
    }
    this.currentMs = target;
    await this.flushAsync();
  }
}

async function makeTempCronFile(name = "cron.json"): Promise<{ dir: string; file: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-cron-test-"));
  return { dir, file: path.join(dir, name) };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
    }
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 5));
  }
}

test("parseDurationMs and parseSchedule parse valid shortcuts and reject invalid ones", () => {
  assert.equal(parseDurationMs("45m"), 45 * 60_000);
  assert.equal(parseDurationMs("1h30m"), 90 * 60_000);
  assert.equal(parseDurationMs("2d"), 2 * 86_400_000);
  assert.equal(parseDurationMs("0m"), null);
  assert.equal(parseDurationMs("10m10m"), null);
  assert.equal(parseDurationMs("abc"), null);

  const now = Date.UTC(2026, 4, 1, 10, 0, 0);
  const once = parseSchedule("in 45m", { nowMs: now });
  assert.deepEqual(once, { kind: "once", runAt: now + 45 * 60_000, raw: "in 45m" });

  const interval = parseSchedule("every 15m", { nowMs: now });
  assert.deepEqual(interval, { kind: "interval", intervalMs: 15 * 60_000, raw: "every 15m" });

  const longOnce = parseSchedule("in 30d", { nowMs: now });
  assert.equal(longOnce.kind, "once");

  const daily = parseSchedule("daily 08:30", { timezone: "Europe/Paris" });
  assert.deepEqual(daily, { kind: "daily", hour: 8, minute: 30, timezone: "Europe/Paris", raw: "daily 08:30" });

  const weekdays = parseSchedule("weekdays 09:00", { timezone: "UTC" });
  assert.deepEqual(weekdays, { kind: "weekdays", hour: 9, minute: 0, timezone: "UTC", raw: "weekdays 09:00" });

  assert.throws(() => parseSchedule("every 10s"), /minimum allowed interval/);
  assert.throws(() => parseSchedule("in 1m"), /minimum allowed interval/);
  assert.throws(() => parseSchedule("daily 25:00", { timezone: "UTC" }), /Invalid time/);
  assert.throws(() => parseSchedule("daily 12:60", { timezone: "UTC" }), /Invalid time/);
  assert.throws(() => parseSchedule("daily 08:00", { timezone: "Invalid/Zone" }), /Invalid timezone/);
  assert.throws(() => parseSchedule("monthly 01 08:00"), /Unsupported schedule/);
});

test("computeNextRunAt handles spring-forward and fall-back DST transitions and weekdays", () => {
  // Spring-forward in Europe/Paris: 2026-03-29 02:00 CET -> 03:00 CEST (02:30 local does not exist)
  const springDaily = parseSchedule("daily 02:30", { timezone: "Europe/Paris" });
  const beforeSpring = Date.UTC(2026, 2, 29, 0, 30, 0); // 01:30 CET
  const springNext = computeNextRunAt(springDaily, beforeSpring);
  assert.equal(springNext, Date.UTC(2026, 2, 29, 1, 30, 0)); // 03:30 CEST on same civil day
  const afterSpring = computeNextRunAt(springDaily, springNext!);
  assert.equal(afterSpring, Date.UTC(2026, 2, 30, 0, 30, 0)); // 2026-03-30 02:30 CEST

  // Fall-back in Europe/Paris: 2026-10-25 03:00 CEST -> 02:00 CET (02:30 occurs at 00:30Z and 01:30Z)
  const fallDaily = parseSchedule("daily 02:30", { timezone: "Europe/Paris" });
  const beforeFall = Date.UTC(2026, 9, 25, 0, 0, 0); // 02:00 CEST
  const fallFirst = computeNextRunAt(fallDaily, beforeFall);
  assert.equal(fallFirst, Date.UTC(2026, 9, 25, 0, 30, 0)); // First occurrence only (02:30 CEST)
  const betweenFold = Date.UTC(2026, 9, 25, 0, 45, 0); // 02:45 CEST (before 02:30 CET)
  const fallNext = computeNextRunAt(fallDaily, betweenFold);
  assert.equal(fallNext, Date.UTC(2026, 9, 26, 1, 30, 0)); // Skips to next day (no double run)

  // Weekdays: Friday 2026-05-01 10:00 UTC -> Monday 2026-05-04 09:00 UTC
  const weekdays = parseSchedule("weekdays 09:00", { timezone: "UTC" });
  const fridayMorning = Date.UTC(2026, 4, 1, 10, 0, 0);
  assert.equal(computeNextRunAt(weekdays, fridayMorning), Date.UTC(2026, 4, 4, 9, 0, 0));
});

test("CronScheduler caps timers at MAX_TIMEOUT_MS and fires accurately beyond 24.8 days", async () => {
  const { file } = await makeTempCronFile();
  const startMs = Date.UTC(2026, 4, 1, 0, 0, 0);
  const clock = new FakeClock(startMs);
  const store = new CronStore(file);
  const triggered: string[] = [];

  const scheduler = new CronScheduler({
    store,
    clock,
    onTrigger: async (job) => {
      triggered.push(job.id);
      return { outcome: "success" };
    },
  });

  await scheduler.start();
  const thirtyDaysMs = 30 * 86_400_000;
  await scheduler.addJob({
    id: "long-once",
    chatId: 100,
    userId: 1,
    prompt: "Check monthly report",
    schedule: "in 30d",
  });

  assert.equal(clock.armedDelays[0], MAX_TIMEOUT_MS);
  await clock.advanceBy(MAX_TIMEOUT_MS);
  assert.deepEqual(triggered, []);

  const remaining = thirtyDaysMs - MAX_TIMEOUT_MS;
  assert.equal(clock.armedDelays[1], remaining);
  await clock.advanceBy(remaining);
  await waitFor(() => scheduler.getJob("long-once")?.status === "completed" && !scheduler.isRunningJob("long-once"));
  assert.deepEqual(triggered, ["long-once"]);
  assert.equal(scheduler.getJob("long-once")?.status, "completed");
  assert.equal(scheduler.getJob("long-once")?.nextRunAt, null);
  scheduler.stop();
});

test("CronScheduler skips missed ticks on restart without catch-up storm", async () => {
  const { file } = await makeTempCronFile();
  const bootNow = Date.UTC(2026, 4, 1, 12, 0, 0);
  const threeHoursAgo = bootNow - 3 * 3_600_000;

  const seedStore = new CronStore(file);
  await seedStore.load();
  await seedStore.add({
    id: "recurring-missed",
    chatId: 200,
    userId: 1,
    prompt: "Check PRs",
    mode: "plan",
    schedule: { kind: "interval", intervalMs: 15 * 60_000, raw: "every 15m" },
    status: "active",
    createdAt: threeHoursAgo,
    updatedAt: threeHoursAgo,
    nextRunAt: threeHoursAgo + 15 * 60_000,
    lastRunAt: null,
    lastOutcome: null,
    lastError: null,
    runCount: 0,
  });
  await seedStore.add({
    id: "once-expired",
    chatId: 200,
    userId: 1,
    prompt: "Old reminder",
    mode: "plan",
    schedule: { kind: "once", runAt: threeHoursAgo, raw: "in 10m" },
    status: "active",
    createdAt: threeHoursAgo - 10 * 60_000,
    updatedAt: threeHoursAgo - 10 * 60_000,
    nextRunAt: threeHoursAgo,
    lastRunAt: null,
    lastOutcome: null,
    lastError: null,
    runCount: 0,
  });

  const clock = new FakeClock(bootNow);
  const triggered: string[] = [];
  const scheduler = new CronScheduler({
    store: new CronStore(file),
    clock,
    onTrigger: async (job) => {
      triggered.push(job.id);
      return { outcome: "success" };
    },
  });

  await scheduler.start();
  await clock.flushAsync();

  assert.deepEqual(triggered, []);
  const recurring = scheduler.getJob("recurring-missed");
  assert.equal(recurring?.status, "active");
  assert.equal(recurring?.nextRunAt, bootNow + 15 * 60_000);

  const expiredOnce = scheduler.getJob("once-expired");
  assert.equal(expiredOnce?.status, "completed");
  assert.equal(expiredOnce?.nextRunAt, null);

  await clock.advanceBy(15 * 60_000);
  await waitFor(() => scheduler.getJob("recurring-missed")?.runCount === 1);
  assert.deepEqual(triggered, ["recurring-missed"]);
  scheduler.stop();
});

test("CronScheduler enforces no-overlap guard, pause/resume, stop, and default plan mode", async () => {
  const { file } = await makeTempCronFile();
  const clock = new FakeClock(Date.UTC(2026, 4, 1, 9, 0, 0));
  let releaseFirstRun: (() => void) | null = null;
  let triggerCount = 0;

  const scheduler = new CronScheduler({
    store: new CronStore(file),
    clock,
    onTrigger: async (): Promise<CronTriggerResult> => {
      triggerCount++;
      if (triggerCount === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstRun = resolve;
        });
      }
      return { outcome: "success" };
    },
  });

  await scheduler.start();
  const created = await scheduler.addJob({
    id: "slow-job",
    chatId: "300:42",
    userId: 7,
    prompt: "  Run health check  ",
    schedule: "every 5m",
  });
  assert.equal(created.mode, "plan");
  assert.equal(created.prompt, "Run health check");

  // First tick at +5m stays in-flight
  await clock.advanceBy(5 * 60_000);
  await waitFor(() => triggerCount === 1 && clock.pendingTimerCount() === 1);
  assert.equal(triggerCount, 1);
  assert.equal(scheduler.isRunningJob("slow-job"), true);

  // Second tick at +10m must be skipped due to overlap
  await clock.advanceBy(5 * 60_000);
  await waitFor(() => scheduler.getJob("slow-job")?.lastOutcome === "skipped_overlap" && clock.pendingTimerCount() === 1);
  assert.equal(triggerCount, 1);
  assert.equal(scheduler.getJob("slow-job")?.lastOutcome, "skipped_overlap");

  // Release first run and confirm next tick at +15m runs normally
  releaseFirstRun!();
  await waitFor(() => !scheduler.isRunningJob("slow-job") && scheduler.getJob("slow-job")?.runCount === 1);
  assert.equal(scheduler.isRunningJob("slow-job"), false);
  assert.equal(scheduler.getJob("slow-job")?.runCount, 1);

  await clock.advanceBy(5 * 60_000);
  await waitFor(() => triggerCount === 2 && !scheduler.isRunningJob("slow-job"));
  assert.equal(triggerCount, 2);

  // Pause & resume
  await scheduler.pauseJob("slow-job");
  assert.equal(scheduler.getJob("slow-job")?.status, "paused");
  await clock.advanceBy(10 * 60_000);
  assert.equal(triggerCount, 2);

  await scheduler.resumeJob("slow-job");
  assert.equal(scheduler.getJob("slow-job")?.status, "active");
  await clock.advanceBy(5 * 60_000);
  await waitFor(() => triggerCount === 3 && !scheduler.isRunningJob("slow-job"));
  assert.equal(triggerCount, 3);

  // Stop clears all pending timers
  assert.ok(clock.pendingTimerCount() > 0);
  scheduler.stop();
  assert.equal(clock.pendingTimerCount(), 0);
  await assert.rejects(() => scheduler.addJob({ chatId: 1, userId: 1, prompt: "   ", schedule: "every 5m" }), /empty/);
});

test("CronStore persists atomically with 0o600 permissions, enforces limits, and serializes writes", async () => {
  const { dir, file } = await makeTempCronFile();
  const store = new CronStore(file, { maxJobsPerChat: 2, maxJobsGlobal: 3 });
  await store.load();
  assert.deepEqual(store.list(), []);

  const makeJob = (id: string, chatId: number): CronJob => ({
    id,
    chatId,
    userId: 1,
    prompt: `Prompt ${id}`,
    mode: "plan",
    schedule: { kind: "interval", intervalMs: 5 * 60_000, raw: "every 5m" },
    status: "active",
    createdAt: 1000,
    updatedAt: 1000,
    nextRunAt: 2000,
    lastRunAt: null,
    lastOutcome: null,
    lastError: null,
    runCount: 0,
  });

  // Concurrent writes should serialize without losing any update or leaving .tmp files
  await Promise.all([
    store.add(makeJob("j1", 10)),
    store.add(makeJob("j2", 10)),
    store.add(makeJob("j3", 20)),
  ]);

  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const files = await fs.readdir(dir);
  assert.deepEqual(files, ["cron.json"]);

  // Limits enforcement
  await assert.rejects(() => store.add(makeJob("j4", 10)), /Global cron job limit/);

  const perChatStore = new CronStore(path.join(dir, "chat-limit.json"), {
    maxJobsPerChat: 1,
    maxJobsGlobal: 10,
  });
  await perChatStore.load();
  await perChatStore.add(makeJob("c1", 99));
  await assert.rejects(() => perChatStore.add(makeJob("c2", 99)), /Per-chat cron job limit/);

  // Reload integrity
  const reloaded = new CronStore(file);
  await reloaded.load();
  assert.deepEqual(
    reloaded.list().map((j) => j.id),
    ["j1", "j2", "j3"],
  );

  // Corrupted JSON throws cleanly
  const corruptFile = path.join(dir, "corrupt.json");
  await fs.writeFile(corruptFile, "{not-valid-json", "utf8");
  const corruptStore = new CronStore(corruptFile);
  await assert.rejects(() => corruptStore.load());
});

test("isSilentCronOutput requires an exact match on CRON_SILENT_TOKEN", () => {
  assert.equal(isSilentCronOutput(CRON_SILENT_TOKEN), true);
  assert.equal(isSilentCronOutput("  [CRON_SILENT]\n"), true);
  assert.equal(isSilentCronOutput("[CRON_SILENT] nothing to report"), false);
  assert.equal(isSilentCronOutput("All good [CRON_SILENT]"), false);
  assert.equal(isSilentCronOutput(""), false);
  assert.equal(isSilentCronOutput("OK"), false);
});
