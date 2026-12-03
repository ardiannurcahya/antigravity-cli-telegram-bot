import type { ChatId } from "../types.js";

/** Sentinel string that suppresses Telegram delivery when returned as an exact match. */
export const CRON_SILENT_TOKEN = "[CRON_SILENT]";

/** Maximum signed 32-bit integer delay accepted by Node.js timers (~24.85 days). */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export const DEFAULT_MIN_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_MAX_INTERVAL_MS = 365 * 24 * 60 * 60_000;
export const DEFAULT_MAX_JOBS_PER_CHAT = 10;
export const DEFAULT_MAX_JOBS_GLOBAL = 50;
export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;
export const CRON_STORE_VERSION = 1;

export type CronExecutionMode = "plan" | "accept-edits";

export type CronJobStatus = "active" | "paused" | "completed";

export type CronRunOutcome =
  | "success"
  | "silent"
  | "error"
  | "skipped_busy"
  | "skipped_overlap"
  | "skipped_unauthorized"
  | "timeout";

export type CronSchedule =
  | { kind: "once"; runAt: number; raw: string }
  | { kind: "interval"; intervalMs: number; raw: string }
  | { kind: "daily"; hour: number; minute: number; timezone: string; raw: string }
  | { kind: "weekdays"; hour: number; minute: number; timezone: string; raw: string };

export interface CronJob {
  id: string;
  chatId: ChatId;
  userId: number;
  workspace?: string | null;
  prompt: string;
  mode: CronExecutionMode;
  schedule: CronSchedule;
  status: CronJobStatus;
  createdAt: number;
  updatedAt: number;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastOutcome: CronRunOutcome | null;
  lastError?: string | null;
  runCount: number;
}

export interface CronLimits {
  minIntervalMs: number;
  maxJobsPerChat: number;
  maxJobsGlobal: number;
}

export interface PersistedCronState {
  version: number;
  jobs: CronJob[];
}

export interface CronClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface CronTriggerResult {
  outcome: CronRunOutcome;
  error?: string | null;
}

export interface CronJobInput {
  chatId: ChatId;
  userId: number;
  prompt: string;
  schedule: string | CronSchedule;
  mode?: CronExecutionMode;
  workspace?: string | null;
  timezone?: string;
  id?: string;
}
