import type { ModelOption } from "./types.js";

export const DEFAULT_MODELS: ModelOption[] = [
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", maxContextWindow: 1_000_000 },
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", maxContextWindow: 1_000_000 },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", maxContextWindow: 1_000_000 },
  { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", maxContextWindow: 1_000_000 },
  { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", maxContextWindow: 1_000_000 },
  { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)", maxContextWindow: 1_000_000 },
  { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)", maxContextWindow: 1_000_000 },
  { id: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)", maxContextWindow: 1_000_000 },
  { id: "gemini-helium-high", label: "Gemini Helium (High)", maxContextWindow: 1_000_000 },
  { id: "gemini-helium-medium", label: "Gemini Helium (Medium)", maxContextWindow: 1_000_000 },
  { id: "gemini-helium-low", label: "Gemini Helium (Low)", maxContextWindow: 1_000_000 },
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)", maxContextWindow: 1_000_000 },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", maxContextWindow: 1_000_000 },
  { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)", maxContextWindow: 1_000_000 },
  { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)", maxContextWindow: 1_000_000 },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", maxContextWindow: 1_000_000 },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", maxContextWindow: 1_000_000 },
  { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)", maxContextWindow: 1_000_000 },
  { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)", maxContextWindow: 200_000 },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)", maxContextWindow: 200_000 },
  { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)", maxContextWindow: 200_000 },
  { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)", maxContextWindow: 200_000 },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)", maxContextWindow: 200_000 },
  { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)", maxContextWindow: 200_000 },
];

let activeModels: ModelOption[] = [...DEFAULT_MODELS];

export function getActiveModels(): ModelOption[] {
  return activeModels;
}

export function setActiveModels(models: ModelOption[]): void {
  if (models && models.length > 0) {
    activeModels = models;
  }
}

export function parseAgyModelsOutput(output: string): ModelOption[] {
  const models: ModelOption[] = [];
  const lines = output.split(/\r?\n/);
  for (const rawLine of lines) {
    const cleaned = rawLine.replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+/g, "").trim();
    if (!cleaned) continue;
    const stripped = cleaned.replace(/.*fetching available models\.*\s*/i, "").trim();
    if (!stripped) continue;
    const match = stripped.match(/^([a-z0-9_.-]+)\s+(.+)$/i);
    if (match) {
      const id = match[1].trim();
      const label = match[2].trim();
      if (id && label && !id.includes(" ")) {
        const lower = id.toLowerCase();
        let maxContextWindow = 1_000_000;
        if (lower.includes("pro")) maxContextWindow = 2_000_000;
        else if (lower.includes("claude")) maxContextWindow = 200_000;
        else if (lower.includes("gpt")) maxContextWindow = 128_000;
        models.push({ id, label, maxContextWindow });
      }
    }
  }
  return models;
}

export function modelLabel(id: string | null): string {
  if (!id) return "AGY default";
  return getActiveModels().find((model) => model.id === id)?.label || id;
}

export function getModelMaxContext(id: string | null): number {
  if (!id) return 1_000_000;
  const match = getActiveModels().find((model) => model.id === id);
  if (match?.maxContextWindow) return match.maxContextWindow;
  const lower = id.toLowerCase();
  if (lower.includes("gemini")) return 1_000_000;
  if (lower.includes("claude")) return 200_000;
  if (lower.includes("gpt")) return 128_000;
  return 1_000_000;
}

export function renderContextProgressBar(activeTokens: number, maxTokens: number, barLength = 10): string {
  if (maxTokens <= 0) return `${activeTokens.toLocaleString()} tokens`;
  if (activeTokens > maxTokens) {
    return `${activeTokens.toLocaleString()} tokens (Session Total)`;
  }
  const percentage = Math.min(100, Math.max(0, (activeTokens / maxTokens) * 100));
  const filledLength = Math.min(barLength, Math.round((percentage / 100) * barLength));
  const emptyLength = Math.max(0, barLength - filledLength);
  const bar = "█".repeat(filledLength) + "░".repeat(emptyLength);
  const maxLabel = maxTokens >= 1_000_000 ? `${(maxTokens / 1_000_000).toFixed(0)}M` : `${(maxTokens / 1_000).toFixed(0)}K`;
  return `[${bar}] ${percentage.toFixed(1)}% (${activeTokens.toLocaleString()} / ${maxLabel})`;
}
