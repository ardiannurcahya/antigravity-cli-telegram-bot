import crypto from "node:crypto";
import type { ChatId } from "../types.js";
import { computeNextRunAt, parseSchedule } from "./schedule.js";
import { CronStore } from "./store.js";
import {
  DEFAULT_MAX_INTERVAL_MS,
  MAX_TIMEOUT_MS,
  type CronClock,
  type CronJob,
  type CronJobInput,
  type CronLimits,
  type CronRunOutcome,
  type CronTriggerResult,
} from "./types.js";

const SYSTEM_CLOCK: CronClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export interface CronSchedulerOptions {
  store: CronStore;
  onTrigger: (job: CronJob) => Promise<CronTriggerResult>;
  clock?: CronClock;
  limits?: Partial<CronLimits>;
  maxTimeoutMs?: number;
  timezone?: string;
  onError?: (error: unknown, job?: CronJob) => void;
}

function shouldIncrementRunCount(outcome: CronRunOutcome): boolean {
  return outcome === "success" || outcome === "silent" || outcome === "error" || outcome === "timeout";
}

export class CronScheduler {
  private readonly store: CronStore;
  private readonly onTrigger: (job: CronJob) => Promise<CronTriggerResult>;
  private readonly clock: CronClock;
  private readonly maxTimeoutMs: number;
  private readonly defaultTimezone?: string;
  private readonly onError?: (error: unknown, job?: CronJob) => void;
  private readonly inFlightIds = new Set<string>();
  private timerHandle: unknown = null;
  private running = false;

  public constructor(options: CronSchedulerOptions) {
    this.store = options.store;
    this.onTrigger = options.onTrigger;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.maxTimeoutMs = Math.min(options.maxTimeoutMs ?? MAX_TIMEOUT_MS, MAX_TIMEOUT_MS);
    this.defaultTimezone = options.timezone;
    this.onError = options.onError;
  }

  public async start(): Promise<void> {
    await this.store.load();
    const now = this.clock.now();
    const jobs = this.store.list();
    let changed = false;

    // Skip missed ticks on restart to avoid a catch-up storm.
    for (const job of jobs) {
      if (job.status !== "active") continue;
      if (job.nextRunAt === null || job.nextRunAt <= now) {
        if (job.schedule.kind === "once") {
          job.status = "completed";
          job.nextRunAt = null;
        } else {
          job.nextRunAt = computeNextRunAt(job.schedule, now);
        }
        job.updatedAt = now;
        changed = true;
      }
    }

    if (changed) {
      await this.store.replaceAll(jobs);
    }

    this.running = true;
    this.armNextTimer();
  }

  public stop(): void {
    this.running = false;
    if (this.timerHandle !== null) {
      this.clock.clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
  }

  public listJobs(chatId?: ChatId): CronJob[] {
    return this.store.list(chatId);
  }

  public getJob(id: string): CronJob | null {
    return this.store.get(id);
  }

  public isRunningJob(id: string): boolean {
    return this.inFlightIds.has(id);
  }

  public async addJob(input: CronJobInput): Promise<CronJob> {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error("Cron prompt cannot be empty.");
    }

    const now = this.clock.now();
    const schedule =
      typeof input.schedule === "string"
        ? parseSchedule(input.schedule, {
            nowMs: now,
            timezone: input.timezone ?? this.defaultTimezone,
            minIntervalMs: this.store.limits.minIntervalMs,
            maxIntervalMs: DEFAULT_MAX_INTERVAL_MS,
          })
        : input.schedule;

    const nextRunAt = computeNextRunAt(schedule, now);
    if (nextRunAt === null) {
      throw new Error("Schedule resolves to the past; cannot create an active cron job.");
    }

    const job: CronJob = {
      id: input.id ?? crypto.randomUUID().slice(0, 8),
      chatId: input.chatId,
      userId: input.userId,
      workspace: input.workspace ?? null,
      prompt,
      mode: input.mode ?? "plan",
      schedule,
      status: "active",
      createdAt: now,
      updatedAt: now,
      nextRunAt,
      lastRunAt: null,
      lastOutcome: null,
      lastError: null,
      runCount: 0,
    };

    const created = await this.store.add(job);
    if (this.running) {
      this.armNextTimer();
    }
    return created;
  }

  public async pauseJob(id: string): Promise<CronJob | null> {
    const existing = this.store.get(id);
    if (!existing) return null;
    const updated = await this.store.update(id, {
      status: "paused",
      nextRunAt: null,
      updatedAt: this.clock.now(),
    });
    if (this.running) {
      this.armNextTimer();
    }
    return updated;
  }

  public async resumeJob(id: string): Promise<CronJob | null> {
    const existing = this.store.get(id);
    if (!existing) return null;
    const now = this.clock.now();
    const nextRunAt = computeNextRunAt(existing.schedule, now);
    if (nextRunAt === null) {
      throw new Error("Cannot resume an expired one-shot cron job.");
    }
    const updated = await this.store.update(id, {
      status: "active",
      nextRunAt,
      updatedAt: now,
    });
    if (this.running) {
      this.armNextTimer();
    }
    return updated;
  }

  public async removeJob(id: string): Promise<boolean> {
    const removed = await this.store.remove(id);
    if (removed && this.running) {
      this.armNextTimer();
    }
    return removed;
  }

  public async runNow(id: string): Promise<CronTriggerResult | null> {
    const job = this.store.get(id);
    if (!job) return null;
    return this.triggerJob(job, this.clock.now(), true);
  }

  private armNextTimer(): void {
    if (this.timerHandle !== null) {
      this.clock.clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
    if (!this.running) return;

    let earliest: number | null = null;
    for (const job of this.store.list()) {
      if (job.status !== "active" || job.nextRunAt === null) continue;
      if (earliest === null || job.nextRunAt < earliest) {
        earliest = job.nextRunAt;
      }
    }
    if (earliest === null) return;

    const delay = Math.max(0, earliest - this.clock.now());
    const cappedDelay = Math.min(delay, this.maxTimeoutMs);
    this.timerHandle = this.clock.setTimeout(() => {
      this.timerHandle = null;
      void this.onTick().catch((error) => {
        this.onError?.(error);
      });
    }, cappedDelay);
  }

  private async onTick(): Promise<void> {
    if (!this.running) return;
    const now = this.clock.now();
    const dueJobs = this.store
      .list()
      .filter((job) => job.status === "active" && job.nextRunAt !== null && job.nextRunAt <= now);

    if (dueJobs.length === 0) {
      // Intermediate wake-up caused by MAX_TIMEOUT_MS capping; re-arm until real due time.
      this.armNextTimer();
      return;
    }

    const runs = dueJobs.map((job) => this.triggerJob(job, now, false));
    await Promise.all(runs);
    if (this.running) {
      this.armNextTimer();
    }
  }

  private async triggerJob(job: CronJob, now: number, isManual: boolean): Promise<CronTriggerResult> {
    // No-overlap guard: skip if a previous run of this job is still executing.
    if (this.inFlightIds.has(job.id)) {
      if (!isManual) {
        const nextPatch =
          job.schedule.kind === "once"
            ? { status: "completed" as const, nextRunAt: null }
            : { nextRunAt: computeNextRunAt(job.schedule, now) };
        await this.store.update(job.id, {
          ...nextPatch,
          lastOutcome: "skipped_overlap",
          updatedAt: now,
        });
        if (this.running) {
          this.armNextTimer();
        }
      }
      return { outcome: "skipped_overlap" };
    }

    this.inFlightIds.add(job.id);
    try {
      // Advance schedule before awaiting execution so long runs can detect overlapping ticks.
      if (!isManual) {
        const nextPatch =
          job.schedule.kind === "once"
            ? { nextRunAt: null }
            : { nextRunAt: computeNextRunAt(job.schedule, now) };
        await this.store.update(job.id, {
          ...nextPatch,
          updatedAt: now,
        });
        if (this.running) {
          this.armNextTimer();
        }
      }

      const snapshot = this.store.get(job.id) ?? job;
      let result: CronTriggerResult;
      try {
        result = await this.onTrigger(snapshot);
      } catch (error) {
        this.onError?.(error, snapshot);
        result = {
          outcome: "error",
          error: error instanceof Error ? error.message : String(error),
        };
      }

      const latest = this.store.get(job.id);
      if (latest) {
        await this.store.update(job.id, {
          ...(!isManual && latest.schedule.kind === "once" ? { status: "completed" as const, nextRunAt: null } : {}),
          lastRunAt: now,
          lastOutcome: result.outcome,
          lastError: result.outcome === "error" || result.outcome === "timeout" ? (result.error ?? null) : null,
          runCount: shouldIncrementRunCount(result.outcome) ? latest.runCount + 1 : latest.runCount,
          updatedAt: this.clock.now(),
        });
      }

      return result;
    } finally {
      this.inFlightIds.delete(job.id);
      if (this.running) {
        this.armNextTimer();
      }
    }
  }
}
