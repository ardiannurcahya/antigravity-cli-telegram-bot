import { getModelMaxContext } from "../models.js";
import type { SessionState, Usage } from "../types.js";
import { parseTokenValue } from "./report-text.js";

export interface ResolvedSessionContextMetrics {
  tokens: number | null;
  maxTokens: number;
  percentage: number | undefined;
  source: "context_tokens" | "usage_fallback" | "stored_percentage" | "none";
}

/** Resolve active context tokens and percentage against the target model's context window. */
export function resolveSessionContextMetrics(
  session: SessionState | null | undefined,
  modelId?: string | null
): ResolvedSessionContextMetrics {
  const resolvedModelId = modelId ?? session?.lastRun?.model ?? null;
  const maxTokens = getModelMaxContext(resolvedModelId);

  if (!session) {
    return { tokens: null, maxTokens, percentage: undefined, source: "none" };
  }

  if (session.contextTokens) {
    const parsedTokens = parseTokenValue(session.contextTokens);
    const percentage = parsedTokens != null && maxTokens > 0
      ? Math.min(100, Math.round((parsedTokens / maxTokens) * 100))
      : (typeof session.contextPercentage === "number" && Number.isFinite(session.contextPercentage)
        ? Math.min(100, Math.max(0, Math.round(session.contextPercentage)))
        : undefined);
    return { tokens: parsedTokens, maxTokens, percentage, source: "context_tokens" };
  }

  const lastUsage = session.lastRun?.usage;
  const fallbackTokens = (lastUsage?.input_tokens || 0) + (lastUsage?.cache_read_tokens || 0);
  if (fallbackTokens > 0) {
    const percentage = maxTokens > 0 ? Math.min(100, Math.round((fallbackTokens / maxTokens) * 100)) : undefined;
    return { tokens: fallbackTokens, maxTokens, percentage, source: "usage_fallback" };
  }

  if (typeof session.contextPercentage === "number" && Number.isFinite(session.contextPercentage)) {
    return {
      tokens: null,
      maxTokens,
      percentage: Math.min(100, Math.max(0, Math.round(session.contextPercentage))),
      source: "stored_percentage",
    };
  }

  return { tokens: null, maxTokens, percentage: undefined, source: "none" };
}

export function addUsage(previous: Usage | null | undefined, current: Usage | null): Usage | null {
  if (!current) return previous || null;
  const total: Usage = { ...(previous || {}) };
  for (const [key, value] of Object.entries(current) as Array<[keyof Usage, number]>) total[key] = (total[key] || 0) + value;
  return total;
}

export function formatTokenCount(tokens?: number | null): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${k >= 100 || k % 1 === 0 ? Math.round(k) : k.toFixed(1)}k`;
  }
  return String(tokens);
}

