import {
  CRON_SILENT_TOKEN,
  DEFAULT_MAX_INTERVAL_MS,
  DEFAULT_MIN_INTERVAL_MS,
  type CronSchedule,
} from "./types.js";

const DURATION_UNITS_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = dtfCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    dtfCache.set(timeZone, formatter);
  }
  return formatter;
}

/** Checks whether an IANA timezone identifier is supported by the runtime. */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || !timeZone.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timeZone.trim() });
    return true;
  } catch {
    return false;
  }
}

/** Resolves an explicit timezone, `process.env.TZ`, system timezone, or `"UTC"`. */
export function resolveTimeZone(explicit?: string): string {
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (!isValidTimeZone(trimmed)) {
      throw new Error(`Invalid timezone: "${explicit}"`);
    }
    return trimmed;
  }
  const envTz = process.env.TZ?.trim();
  if (envTz && isValidTimeZone(envTz)) return envTz;
  const runtimeTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (runtimeTz && isValidTimeZone(runtimeTz)) return runtimeTz;
  return "UTC";
}

/** Parses compact durations such as `45m`, `2h`, `1d`, or `1h30m` into milliseconds. */
export function parseDurationMs(raw: string): number | null {
  const input = raw.trim().toLowerCase();
  if (!input) return null;
  const tokenPattern = /(\d+)([smhd])/g;
  let total = 0;
  let consumed = 0;
  const seenUnits = new Set<string>();

  for (const match of input.matchAll(tokenPattern)) {
    if (match.index !== consumed) return null;
    consumed += match[0].length;
    const amount = Number(match[1]);
    const unit = match[2];
    if (!Number.isSafeInteger(amount) || amount <= 0 || seenUnits.has(unit)) {
      return null;
    }
    seenUnits.add(unit);
    total += amount * DURATION_UNITS_MS[unit];
  }

  if (consumed !== input.length || total <= 0 || !Number.isSafeInteger(total)) {
    return null;
  }
  return total;
}

export interface ParseScheduleOptions {
  nowMs?: number;
  timezone?: string;
  minIntervalMs?: number;
  maxIntervalMs?: number;
}

/** Parses human-friendly schedule expressions (`in`, `every`, `daily HH:MM`, `weekdays HH:MM`). */
export function parseSchedule(input: string, options: ParseScheduleOptions = {}): CronSchedule {
  const normalized = input.trim().replace(/\s+/g, " ");
  if (!normalized) {
    throw new Error("Schedule expression cannot be empty.");
  }

  const nowMs = options.nowMs ?? Date.now();
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const maxIntervalMs = options.maxIntervalMs ?? DEFAULT_MAX_INTERVAL_MS;

  const relativeMatch = /^(in|every)\s+([0-9smhdSMHD]+)$/i.exec(normalized);
  if (relativeMatch) {
    const keyword = relativeMatch[1].toLowerCase();
    const durationMs = parseDurationMs(relativeMatch[2]);
    if (durationMs === null) {
      throw new Error(`Invalid duration in schedule: "${input}"`);
    }
    if (durationMs < minIntervalMs) {
      throw new Error(
        `Duration ${durationMs}ms is below minimum allowed interval (${minIntervalMs}ms).`,
      );
    }
    if (durationMs > maxIntervalMs) {
      throw new Error(
        `Duration ${durationMs}ms exceeds maximum allowed interval (${maxIntervalMs}ms).`,
      );
    }
    if (keyword === "in") {
      return { kind: "once", runAt: nowMs + durationMs, raw: normalized };
    }
    return { kind: "interval", intervalMs: durationMs, raw: normalized };
  }

  const timeMatch = /^(daily|weekdays)\s+(\d{1,2}):(\d{2})$/i.exec(normalized);
  if (timeMatch) {
    const keyword = timeMatch[1].toLowerCase() as "daily" | "weekdays";
    const hour = Number(timeMatch[2]);
    const minute = Number(timeMatch[3]);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      throw new Error(`Invalid time in schedule: "${input}"`);
    }
    const timezone = resolveTimeZone(options.timezone);
    return { kind: keyword, hour, minute, timezone, raw: normalized };
  }

  throw new Error(
    `Unsupported schedule "${input}". Expected "in <duration>", "every <duration>", "daily HH:MM", or "weekdays HH:MM".`,
  );
}

function getZonedParts(epochMs: number, timeZone: string): ZonedDateParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(epochMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      map[part.type] = Number(part.value);
    }
  }
  const hour = map.hour === 24 ? 0 : map.hour;
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour,
    minute: map.minute,
    second: map.second,
  };
}

function getTimeZoneOffsetMs(epochMs: number, timeZone: string): number {
  const parts = getZonedParts(epochMs, timeZone);
  const utcFromLocal = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const flooredSecondMs = Math.floor(epochMs / 1_000) * 1_000;
  return utcFromLocal - flooredSecondMs;
}

function matchesWallTime(
  epochMs: number,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): boolean {
  const parts = getZonedParts(epochMs, timeZone);
  return (
    parts.year === year &&
    parts.month === month &&
    parts.day === day &&
    parts.hour === hour &&
    parts.minute === minute
  );
}

/**
 * Resolves a local wall-clock `(year, month, day, hour, minute)` in `timeZone` to UTC epoch ms.
 * On fall-back DST folds (repeated hour), picks the first occurrence to prevent duplicate runs.
 * On spring-forward DST gaps (non-existent hour), shifts to the post-transition time on the same day.
 */
function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset1 = getTimeZoneOffsetMs(guess, timeZone);
  const cand1 = guess - offset1;
  const offset2 = getTimeZoneOffsetMs(cand1, timeZone);
  const cand2 = guess - offset2;

  for (const probeBackMs of [3_600_000, 1_800_000]) {
    const offsetBefore = getTimeZoneOffsetMs(cand2 - probeBackMs, timeZone);
    const candEarlier = guess - offsetBefore;
    if (
      candEarlier < cand2 &&
      matchesWallTime(candEarlier, year, month, day, hour, minute, timeZone)
    ) {
      return candEarlier;
    }
  }

  return cand2;
}

/** Computes the next execution timestamp strictly after `fromMs`, or `null` for expired one-shots. */
export function computeNextRunAt(schedule: CronSchedule, fromMs: number): number | null {
  switch (schedule.kind) {
    case "once":
      return schedule.runAt > fromMs ? schedule.runAt : null;

    case "interval":
      return fromMs + schedule.intervalMs;

    case "daily":
    case "weekdays": {
      const localNow = getZonedParts(fromMs, schedule.timezone);
      const maxDays = schedule.kind === "daily" ? 7 : 10;

      for (let delta = 0; delta <= maxDays; delta++) {
        const civilDate = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day + delta));
        if (schedule.kind === "weekdays") {
          const dow = civilDate.getUTCDay();
          if (dow === 0 || dow === 6) continue;
        }
        const candidate = zonedWallTimeToUtc(
          civilDate.getUTCFullYear(),
          civilDate.getUTCMonth() + 1,
          civilDate.getUTCDate(),
          schedule.hour,
          schedule.minute,
          schedule.timezone,
        );
        if (candidate > fromMs) {
          return candidate;
        }
      }
      throw new Error(`Unable to compute next run for schedule "${schedule.raw}".`);
    }
  }
}

/** Exact-match check for silent cron output; any extra text falls back to normal delivery. */
export function isSilentCronOutput(output: string): boolean {
  return output.trim() === CRON_SILENT_TOKEN;
}

/** Formats a schedule into a concise human-readable label. */
export function formatSchedule(schedule: CronSchedule): string {
  switch (schedule.kind) {
    case "once":
      return `${schedule.raw} (at ${new Date(schedule.runAt).toISOString()})`;
    case "interval":
      return schedule.raw;
    case "daily":
    case "weekdays": {
      const hh = String(schedule.hour).padStart(2, "0");
      const mm = String(schedule.minute).padStart(2, "0");
      return `${schedule.kind} ${hh}:${mm} (${schedule.timezone})`;
    }
  }
}
