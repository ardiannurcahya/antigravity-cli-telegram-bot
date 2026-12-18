import { parseAgyModelsOutput, setActiveModels, modelLabel } from "../models.js";
import { runAgyCommand } from "../agy-runner.js";
import type { AppContext } from "../context.js";
import { isEffort } from "../config.js";
import { escapeHtml } from "../telegram.js";
import { getAvailableModels, isModelAllowed, isTopicSession, settingsFor, updateSessionSettings } from "../domain/settings.js";
import {
  findFamilyAndEffort,
  getOrchestratorFamilies,
  isOrchestratorModel,
  pickVariantForFamily,
  primaryOrchestratorModelId,
  type OrchestratorEffort,
} from "../domain/orchestrator.js";
import { button } from "../ui/inline-keyboards.js";
import type { ChatId, InlineKeyboardMarkup, SessionSettings } from "../types.js";

export async function refreshModels(context: AppContext): Promise<void> {
  try {
    const output = await runAgyCommand(context.config.agy, ["models"], 15_000);
    const parsed = parseAgyModelsOutput(output);
    if (parsed.length > 0) {
      setActiveModels(parsed);
    }
  } catch {
    // Keep fallback models if agy models is unavailable
  }
}

export interface ModelSelectionOutcome {
  settings: SessionSettings;
  text: string;
  defaultOfferKeyboard: InlineKeyboardMarkup;
}

/**
 * Shared by the `/model` command and the `set:model:*` callback: validates the
 * model, derives effort suffixes, persists settings and builds the
 * "set as permanent default?" prompt.
 */
export async function selectModel(context: AppContext, chatId: ChatId, modelId: string): Promise<ModelSelectionOutcome | null> {
  if (!isModelAllowed(context, modelId)) return null;
  const patch: Partial<SessionSettings> = { model: modelId };
  const match = modelId.match(/-(low|medium|high)$/i);
  if (match) {
    const eff = match[1].toLowerCase();
    if (isEffort(eff)) patch.effort = eff;
  }
  const settings = await updateSessionSettings(context, chatId, patch);
  const label = escapeHtml(modelLabel(modelId));
  if (isTopicSession(context, chatId)) {
    const text = `Model set to <b>${label}</b>.\n\nWould you like to save this for this topic or as global default?`;
    const defaultOfferKeyboard: InlineKeyboardMarkup = {
      inline_keyboard: [
        [button("📌 Save for this Topic", "action:savetopic:model")],
        [button("⭐ Set Global Default", "action:setdefault"), button("👌 Only this session", "menu:main")],
      ],
    };
    return { settings, text, defaultOfferKeyboard };
  }
  const text = `Model set to <b>${label}</b>.\n\nWould you like to set this as your permanent default?`;
  const defaultOfferKeyboard: InlineKeyboardMarkup = {
    inline_keyboard: [
      [button("⭐ Yes, set as Default", "action:setdefault"), button("👌 Only this session", "menu:main")],
    ],
  };
  return { settings, text, defaultOfferKeyboard };
}

/** Activates the Orchestrator model for the session using the primary allowed orchestrator ID. */
export async function activateOrchestrator(context: AppContext, chatId: ChatId): Promise<SessionSettings | null> {
  const settings = settingsFor(context, chatId);
  const available = getAvailableModels(context, chatId);
  const orchId = primaryOrchestratorModelId(available, settings.model);
  if (!orchId) return null;
  if (!isOrchestratorModel(settings.model)) {
    return updateSessionSettings(context, chatId, { model: orchId });
  }
  return settings;
}

export type OrchestratorUpdateAction = "pf" | "pe" | "ef" | "ee" | "p" | "e" | "reset";

export interface OrchestratorUpdateResult {
  settings: SessionSettings;
  changed: boolean;
  error?: string;
}

/** Updates Orchestrator planner/executor family, effort, explicit model, or pairing reset. */
export async function updateOrchestratorSetting(
  context: AppContext,
  chatId: ChatId,
  action: OrchestratorUpdateAction,
  value: string
): Promise<OrchestratorUpdateResult> {
  const settings = settingsFor(context, chatId);
  const available = getAvailableModels(context, chatId);
  const orchId = primaryOrchestratorModelId(available, settings.model);
  if (!orchId) {
    return { settings, changed: false, error: "Orchestrator is not allowed by AGY_ALLOWED_MODELS." };
  }

  let changed = false;
  const patch: Partial<SessionSettings> = {};
  if (!isOrchestratorModel(settings.model)) {
    patch.model = orchId;
    changed = true;
  }

  const plannerFamilies = getOrchestratorFamilies(available, "planner");
  const executorFamilies = getOrchestratorFamilies(available, "executor");

  if (action === "reset") {
    if (settings.orchestratorPlanner !== null || settings.orchestratorExecutor !== null) {
      patch.orchestratorPlanner = null;
      patch.orchestratorExecutor = null;
      changed = true;
    }
    const updated = changed ? await updateSessionSettings(context, chatId, patch) : settings;
    return { settings: updated, changed };
  }

  if (action === "pf") {
    const family = plannerFamilies.find((f) => f.familyId.toLowerCase() === value.trim().toLowerCase());
    if (!family) return { settings, changed: false, error: `Unknown or disallowed planner family: ${value}` };
    const currentEffort = findFamilyAndEffort(plannerFamilies, settings.orchestratorPlanner)?.variant.effort || null;
    const nextVariant = pickVariantForFamily(family, currentEffort);
    if (settings.orchestratorPlanner !== nextVariant.id) {
      patch.orchestratorPlanner = nextVariant.id;
      changed = true;
    }
  } else if (action === "pe") {
    const activeFamily = findFamilyAndEffort(plannerFamilies, settings.orchestratorPlanner)?.family || plannerFamilies[0];
    if (!activeFamily) return { settings, changed: false, error: "No allowed planner models available." };
    const effort = value.trim().toLowerCase() as OrchestratorEffort;
    const nextVariant = activeFamily.variants.find((v) => v.effort === effort);
    if (!nextVariant) return { settings, changed: false, error: `Effort "${value}" is not supported for ${activeFamily.displayName}.` };
    if (settings.orchestratorPlanner !== nextVariant.id) {
      patch.orchestratorPlanner = nextVariant.id;
      changed = true;
    }
  } else if (action === "ef") {
    const family = executorFamilies.find((f) => f.familyId.toLowerCase() === value.trim().toLowerCase());
    if (!family) return { settings, changed: false, error: `Unknown or disallowed executor family: ${value}` };
    const currentEffort = findFamilyAndEffort(executorFamilies, settings.orchestratorExecutor)?.variant.effort || null;
    const nextVariant = pickVariantForFamily(family, currentEffort);
    if (settings.orchestratorExecutor !== nextVariant.id) {
      patch.orchestratorExecutor = nextVariant.id;
      changed = true;
    }
  } else if (action === "ee") {
    const activeFamily = findFamilyAndEffort(executorFamilies, settings.orchestratorExecutor)?.family || executorFamilies[0];
    if (!activeFamily) return { settings, changed: false, error: "No allowed executor models available." };
    const effort = value.trim().toLowerCase() as OrchestratorEffort;
    const nextVariant = activeFamily.variants.find((v) => v.effort === effort);
    if (!nextVariant) return { settings, changed: false, error: `Effort "${value}" is not supported for ${activeFamily.displayName}.` };
    if (settings.orchestratorExecutor !== nextVariant.id) {
      patch.orchestratorExecutor = nextVariant.id;
      changed = true;
    }
  } else if (action === "p") {
    const matched = findFamilyAndEffort(plannerFamilies, value);
    if (!matched) {
      const allowedIds = plannerFamilies.flatMap((f) => f.variants.map((v) => v.id));
      return {
        settings,
        changed: false,
        error: `Invalid or disallowed planner model: ${value}${allowedIds.length ? `\nAllowed: ${allowedIds.join(", ")}` : ""}`,
      };
    }
    if (settings.orchestratorPlanner !== matched.variant.id) {
      patch.orchestratorPlanner = matched.variant.id;
      changed = true;
    }
  } else if (action === "e") {
    const matched = findFamilyAndEffort(executorFamilies, value);
    if (!matched) {
      const allowedIds = executorFamilies.flatMap((f) => f.variants.map((v) => v.id));
      return {
        settings,
        changed: false,
        error: `Invalid or disallowed executor model: ${value}${allowedIds.length ? `\nAllowed: ${allowedIds.join(", ")}` : ""}`,
      };
    }
    if (settings.orchestratorExecutor !== matched.variant.id) {
      patch.orchestratorExecutor = matched.variant.id;
      changed = true;
    }
  }

  const updated = changed ? await updateSessionSettings(context, chatId, patch) : settings;
  return { settings: updated, changed };
}
