import type { ChatId } from "./types.js";

export interface QueueJob {
  chatId: ChatId;
  prompt?: string;
  kind?: "prompt" | "usage" | "credits" | "context" | "compact" | "btw" | "cron";
  followUp?: "usage" | "context";
  priority?: "normal" | "low";
  silent?: boolean;
  autoCompactTrigger?: "threshold" | "idle";
  queueKey?: string;
  cronJobId?: string;
  cronExecute?: (isCancelled: () => boolean) => Promise<void>;
  onDrop?: () => void;
  id?: string;
  enqueuedAt?: number;
  imagePath?: string;
  imagePaths?: string[];
  documentPath?: string;
  documentPaths?: string[];
  documentName?: string;
  mediaPath?: string;
  mediaPaths?: string[];
  mediaType?: string;
  wasVoiceInput?: boolean;
}
export interface QueueStatus { active: (QueueJob & { cancel: () => boolean }) | null; queued: number; totalQueued: number }
type Worker = (job: QueueJob, isCancelled: () => boolean) => Promise<void>;

export interface JobQueueOptions {
  /** Invoked on every cancelForChat so owners can abort associated work. */
  onCancel?: (chatId: ChatId) => void;
  maxConcurrent?: number;
  maxCronConcurrent?: number;
  maxCronQueued?: number;
}

function jobKey(job: QueueJob): string {
  return job.queueKey ?? String(job.chatId);
}

function isLowPriority(job: QueueJob): boolean {
  return job.kind === "cron" || job.priority === "low";
}

export class JobQueue {
  private readonly pending: QueueJob[] = [];
  private readonly activeJobs: Map<string, QueueJob & { cancel: () => boolean }> = new Map();
  private sequence = 0;
  private isDraining = false;
  private readonly maxConcurrent: number;
  private readonly maxCronConcurrent: number;
  private readonly maxCronQueued: number;

  public constructor(
    private readonly maxSize: number,
    private readonly worker: Worker,
    private readonly options: JobQueueOptions = {}
  ) {
    this.maxConcurrent = options.maxConcurrent ?? 1;
    const requestedCronConcurrent = Math.max(1, options.maxCronConcurrent ?? 1);
    this.maxCronConcurrent =
      this.maxConcurrent > 1
        ? Math.min(requestedCronConcurrent, this.maxConcurrent - 1)
        : requestedCronConcurrent;
    this.maxCronQueued = Math.max(0, options.maxCronQueued ?? Math.max(1, Math.floor(maxSize / 4)));
  }

  public enqueue(job: QueueJob): { accepted: boolean; reason?: string; jobId?: string; position?: number } {
    if (this.pending.length >= this.maxSize) return { accepted: false, reason: "queue_full" };

    if (isLowPriority(job)) {
      const pendingManual = this.pending.filter((item) => !isLowPriority(item)).length;
      const pendingCron = this.pending.length - pendingManual;
      let activeManual = 0;
      let activeCron = 0;
      for (const active of this.activeJobs.values()) {
        if (isLowPriority(active)) activeCron += 1;
        else activeManual += 1;
      }

      if (
        pendingManual > 0 ||
        activeManual >= this.maxConcurrent ||
        pendingCron >= this.maxCronQueued ||
        (activeCron >= this.maxCronConcurrent && this.maxCronQueued === 0)
      ) {
        return { accepted: false, reason: "cron_busy" };
      }
    }

    const queued = { ...job, id: `job-${++this.sequence}`, enqueuedAt: Date.now() };
    this.pending.push(queued);
    void this.drain().catch((err) => console.error("[queue] Drain unhandled error:", err));
    return { accepted: true, jobId: queued.id, position: this.pending.length };
  }

  public cancelForChat(chatId: ChatId): { removed: number; activeCancelled: boolean } {
    const key = String(chatId);
    const before = this.pending.length;
    const kept: QueueJob[] = [];
    for (const job of this.pending) {
      if (jobKey(job) === key) {
        job.onDrop?.();
      } else {
        kept.push(job);
      }
    }
    this.pending.splice(0, this.pending.length, ...kept);
    const active = this.activeJobs.get(key);
    const activeCancelled = active ? active.cancel() : false;
    this.options.onCancel?.(chatId);
    return { removed: before - this.pending.length, activeCancelled };
  }

  public cancelByKey(key: string): { removed: number; activeCancelled: boolean } {
    const before = this.pending.length;
    const kept: QueueJob[] = [];
    for (const job of this.pending) {
      if (jobKey(job) === key) {
        job.onDrop?.();
      } else {
        kept.push(job);
      }
    }
    this.pending.splice(0, this.pending.length, ...kept);
    const active = this.activeJobs.get(key);
    const activeCancelled = active ? active.cancel() : false;
    return { removed: before - this.pending.length, activeCancelled };
  }

  public cancelByPrefix(prefix: string): { removed: number; activeCancelled: number } {
    const before = this.pending.length;
    const kept: QueueJob[] = [];
    for (const job of this.pending) {
      if (jobKey(job).startsWith(prefix)) {
        job.onDrop?.();
      } else {
        kept.push(job);
      }
    }
    this.pending.splice(0, this.pending.length, ...kept);

    let activeCancelled = 0;
    for (const [key, active] of this.activeJobs.entries()) {
      if (key.startsWith(prefix) && active.cancel()) {
        activeCancelled += 1;
      }
    }
    return { removed: before - this.pending.length, activeCancelled };
  }

  public pendingForChat(chatId: ChatId): QueueJob[] {
    const key = String(chatId);
    return this.pending.filter((job) => jobKey(job) === key);
  }

  public removePendingSilentCompactions(chatId: ChatId): number {
    const key = String(chatId);
    const before = this.pending.length;
    const kept: QueueJob[] = [];
    for (const job of this.pending) {
      if (jobKey(job) === key && job.kind === "compact" && job.silent === true) {
        job.onDrop?.();
      } else {
        kept.push(job);
      }
    }
    this.pending.splice(0, this.pending.length, ...kept);
    return before - this.pending.length;
  }

  public statusForChat(chatId: ChatId): QueueStatus {
    const key = String(chatId);
    return {
      active: this.activeJobs.get(key) || null,
      queued: this.pending.filter((job) => jobKey(job) === key).length,
      totalQueued: this.pending.length,
    };
  }

  private nextEligibleIndex(): number {
    // Always prioritize manual (normal-priority) jobs ahead of scheduled cron jobs.
    const normalIndex = this.pending.findIndex(
      (job) => !isLowPriority(job) && !this.activeJobs.has(jobKey(job))
    );
    if (normalIndex !== -1) return normalIndex;

    let activeCron = 0;
    for (const active of this.activeJobs.values()) {
      if (isLowPriority(active)) activeCron += 1;
    }
    if (activeCron >= this.maxCronConcurrent) return -1;

    return this.pending.findIndex(
      (job) => isLowPriority(job) && !this.activeJobs.has(jobKey(job))
    );
  }

  private async drain(): Promise<void> {
    if (this.isDraining) return;
    this.isDraining = true;
    try {
      while (this.activeJobs.size < this.maxConcurrent && this.pending.length > 0) {
        const jobIndex = this.nextEligibleIndex();
        if (jobIndex === -1) break;

        const job = this.pending.splice(jobIndex, 1)[0];
        const key = jobKey(job);
        let cancelled = false;
        const activeItem = { ...job, cancel: () => { cancelled = true; return true; } };
        this.activeJobs.set(key, activeItem);

        void (async () => {
          try {
            await this.worker(job, () => cancelled);
          } catch (workerError) {
            console.error(`[queue] Worker execution error for chat ${job.chatId}:`, workerError);
          } finally {
            this.activeJobs.delete(key);
            void this.drain().catch((err) => console.error("[queue] Drain error after worker finish:", err));
          }
        })();
      }
    } finally {
      this.isDraining = false;
    }
  }
}
