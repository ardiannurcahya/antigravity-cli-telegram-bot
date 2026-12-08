import fs from "node:fs/promises";
import path from "node:path";
import type { ChatId } from "../types.js";
import {
  CRON_STORE_VERSION,
  DEFAULT_MAX_JOBS_GLOBAL,
  DEFAULT_MAX_JOBS_PER_CHAT,
  DEFAULT_MIN_INTERVAL_MS,
  type CronJob,
  type CronLimits,
  type PersistedCronState,
} from "./types.js";

function cloneJob(job: CronJob): CronJob {
  return {
    ...job,
    schedule: { ...job.schedule },
  };
}

export class CronStore {
  private jobs: CronJob[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private tmpSeq = 0;
  public readonly limits: CronLimits;

  public constructor(
    private readonly file: string,
    limits: Partial<CronLimits> = {},
  ) {
    this.limits = {
      minIntervalMs: limits.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
      maxJobsPerChat: limits.maxJobsPerChat ?? DEFAULT_MAX_JOBS_PER_CHAT,
      maxJobsGlobal: limits.maxJobsGlobal ?? DEFAULT_MAX_JOBS_GLOBAL,
    };
  }

  public async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.file, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as Partial<PersistedCronState>).jobs)) {
        throw new Error(`Invalid cron store schema in ${this.file}`);
      }
      const state = parsed as PersistedCronState;
      this.jobs = state.jobs.map((job) => cloneJob(job));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.jobs = [];
        return;
      }
      throw error;
    }
  }

  public list(chatId?: ChatId): CronJob[] {
    if (chatId === undefined) {
      return this.jobs.map(cloneJob);
    }
    const target = String(chatId);
    return this.jobs.filter((job) => String(job.chatId) === target).map(cloneJob);
  }

  public get(id: string): CronJob | null {
    const found = this.jobs.find((job) => job.id === id);
    return found ? cloneJob(found) : null;
  }

  public async add(job: CronJob): Promise<CronJob> {
    if (this.jobs.some((existing) => existing.id === job.id)) {
      throw new Error(`Cron job "${job.id}" already exists.`);
    }

    const activeGlobal = this.jobs.filter((existing) => existing.status !== "completed").length;
    if (job.status !== "completed" && activeGlobal >= this.limits.maxJobsGlobal) {
      throw new Error(`Global cron job limit reached (${this.limits.maxJobsGlobal}).`);
    }

    const targetChat = String(job.chatId);
    const activeForChat = this.jobs.filter(
      (existing) => String(existing.chatId) === targetChat && existing.status !== "completed",
    ).length;
    if (job.status !== "completed" && activeForChat >= this.limits.maxJobsPerChat) {
      throw new Error(`Per-chat cron job limit reached (${this.limits.maxJobsPerChat}).`);
    }

    const stored = cloneJob(job);
    this.jobs.push(stored);
    await this.save();
    return cloneJob(stored);
  }

  public async update(id: string, patch: Partial<CronJob>): Promise<CronJob | null> {
    const index = this.jobs.findIndex((job) => job.id === id);
    if (index === -1) return null;

    const current = this.jobs[index];
    const updated: CronJob = {
      ...current,
      ...patch,
      id: current.id,
      schedule: patch.schedule ? { ...patch.schedule } : { ...current.schedule },
    };
    this.jobs[index] = updated;
    await this.save();
    return cloneJob(updated);
  }

  public async remove(id: string): Promise<boolean> {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((job) => job.id !== id);
    if (this.jobs.length === before) return false;
    await this.save();
    return true;
  }

  public async replaceAll(jobs: CronJob[]): Promise<void> {
    this.jobs = jobs.map(cloneJob);
    await this.save();
  }

  private async save(): Promise<void> {
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        const snapshot: PersistedCronState = {
          version: CRON_STORE_VERSION,
          jobs: this.jobs.map(cloneJob),
        };
        const dir = path.dirname(this.file);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const temporary = `${this.file}.${process.pid}.${++this.tmpSeq}.tmp`;
        try {
          await fs.writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
          await fs.rename(temporary, this.file);
          await fs.chmod(this.file, 0o600);
        } catch (error) {
          await fs.unlink(temporary).catch(() => undefined);
          throw error;
        }
      });
    return this.writeChain;
  }
}
