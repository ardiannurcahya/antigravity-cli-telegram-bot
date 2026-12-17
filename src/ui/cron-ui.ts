import { escapeHtml } from "../telegram.js";
import type { CronJob } from "../cron/index.js";
import type { InlineButton, InlineKeyboardMarkup } from "../types.js";
import { button } from "./inline-keyboards.js";

const MAX_INLINE_JOBS = 8;

export function formatCronTime(epochMs: number | null, timezone?: string): string {
  if (epochMs === null) return "—";
  try {
    const options: Intl.DateTimeFormatOptions = {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    };
    if (timezone) options.timeZone = timezone;
    return new Intl.DateTimeFormat("en-GB", options).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
}

function statusBadge(job: CronJob): string {
  if (job.status === "paused") return "⏸️";
  if (job.status === "completed") return "✅";
  return "🟢";
}

function truncateText(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

export function renderCronListHtml(
  jobs: CronJob[],
  scope: "chat" | "all",
  timezone?: string
): string {
  const header =
    scope === "all"
      ? "⏰ <b>Scheduled tasks (all chats)</b>"
      : "⏰ <b>Scheduled tasks (this chat)</b>";

  if (jobs.length === 0) {
    const emptyScope = scope === "all" ? "No scheduled tasks configured yet." : "No scheduled tasks in this chat/topic.";
    return [
      header,
      "",
      escapeHtml(emptyScope),
      "",
      "<b>Examples:</b>",
      "• <code>/cron add in 45m | Check CI status</code>",
      "• <code>/cron add every 6h | Summarize open PRs</code>",
      "• <code>/cron add daily 08:30 | Morning repo digest</code>",
      "• <code>/cron add weekdays 09:00 | Triage new issues</code>",
    ].join("\n");
  }

  const lines: string[] = [header, ""];
  for (const job of jobs.slice(0, 15)) {
    const modeBadge = job.mode === "accept-edits" ? "⚠️ accept-edits" : "plan";
    const lastPart = job.lastRunAt
      ? `${formatCronTime(job.lastRunAt, timezone)} (${job.lastOutcome ?? "unknown"})`
      : "never";
    const nextPart = formatCronTime(job.nextRunAt, timezone);
    const scopeLine = scope === "all" ? ` · chat <code>${escapeHtml(String(job.chatId))}</code>` : "";

    lines.push(
      `${statusBadge(job)} <code>${escapeHtml(job.id)}</code> · <code>${escapeHtml(job.schedule.raw)}</code> · <i>${escapeHtml(modeBadge)}</i>${scopeLine}`
    );
    lines.push(`   ${escapeHtml(truncateText(job.prompt, 80))}`);
    lines.push(`   <i>Next:</i> <code>${escapeHtml(nextPart)}</code> · <i>Last:</i> <code>${escapeHtml(lastPart)}</code>`);
  }

  if (jobs.length > 15) {
    lines.push("", `<i>Showing 15 of ${jobs.length} tasks.</i>`);
  }

  return lines.join("\n");
}

export function cronListKeyboard(
  jobs: CronJob[],
  scope: "chat" | "all"
): InlineKeyboardMarkup {
  const rows: InlineButton[][] = [];

  for (const job of jobs.slice(0, MAX_INLINE_JOBS)) {
    const toggleLabel = job.status === "paused" ? "▶️ Resume" : "⏸️ Pause";
    rows.push([
      button(`▶️ ${job.id}`, `cron:run:${job.id}:${scope}`),
      button(toggleLabel, `cron:toggle:${job.id}:${scope}`),
      button("🗑️ Delete", `cron:delete:${job.id}:${scope}`),
    ]);
  }

  rows.push([
    button(scope === "all" ? "💬 This chat" : "🌐 All chats", scope === "all" ? "cron:list:chat" : "cron:list:all"),
    button("🔄 Refresh", `cron:list:${scope}`),
  ]);

  return { inline_keyboard: rows };
}
