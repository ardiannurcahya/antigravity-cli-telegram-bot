import { isTopicSaveScope, type TopicSaveScope } from "../usecases/topic-defaults.js";

/**
 * Typed representation of every inline-keyboard callback payload the bot
 * emits. `parseCallbackAction` is the single source of truth for decoding
 * callback data; handlers never slice raw strings themselves.
 */
export type CallbackAction =
  | { kind: "noop" }
  | { kind: "menu"; menu: string; page: number }
  | { kind: "resume-page"; page: number }
  | { kind: "resume-use"; conversationId: string }
  | { kind: "resume-keep"; conversationId: string }
  | { kind: "usage" }
  | { kind: "credits" }
  | { kind: "context" }
  | { kind: "compact" }
  | { kind: "compact-usage" }
  | { kind: "compact-context" }
  | { kind: "fork" }
  | { kind: "rewind" }
  | { kind: "setdefault" }
  | { kind: "savetopic"; scope: TopicSaveScope }
  | { kind: "resettopic" }
  | { kind: "update-bot" }
  | { kind: "new-session" }
  | { kind: "close" }
  | { kind: "cancel" }
  | { kind: "cli"; command: string }
  | { kind: "toggle"; option: string }
  | { kind: "set"; key: string; value: string }
  | { kind: "prompt"; text: string }
  | { kind: "dismiss" }
  | { kind: "cron-list"; scope: "chat" | "all" }
  | { kind: "cron-run"; jobId: string; scope: "chat" | "all" }
  | { kind: "cron-toggle"; jobId: string; scope: "chat" | "all" }
  | { kind: "cron-delete"; jobId: string; scope: "chat" | "all" };

const RESUME_PAGE_PREFIX = "resume:page:";
const RESUME_USE_PREFIX = "resume:use:";
const RESUME_KEEP_PREFIX = "resume:keep:";

export function parseCallbackAction(data: string): CallbackAction | null {
  if (data === "noop") return { kind: "noop" };
  if (data.startsWith("menu:")) {
    const rest = data.slice("menu:".length);
    const parts = rest.split(":");
    // Check if the last part is a numeric page index
    const lastPart = parts[parts.length - 1];
    if (parts.length > 1 && /^\d+$/.test(lastPart)) {
      const page = Number(lastPart);
      const menu = parts.slice(0, -1).join(":");
      return { kind: "menu", menu, page };
    }
    return { kind: "menu", menu: rest, page: 0 };
  }
  if (data.startsWith(RESUME_PAGE_PREFIX)) {
    return { kind: "resume-page", page: Number(data.slice(RESUME_PAGE_PREFIX.length)) || 0 };
  }
  if (data.startsWith(RESUME_USE_PREFIX)) {
    return { kind: "resume-use", conversationId: data.slice(RESUME_USE_PREFIX.length).trim() };
  }
  if (data.startsWith(RESUME_KEEP_PREFIX)) {
    return { kind: "resume-keep", conversationId: data.slice(RESUME_KEEP_PREFIX.length).trim() };
  }
  if (data === "action:usage") return { kind: "usage" };
  if (data === "action:credits") return { kind: "credits" };
  if (data === "action:context") return { kind: "context" };
  if (data === "action:compact") return { kind: "compact" };
  if (data === "action:compact:usage") return { kind: "compact-usage" };
  if (data === "action:compact:context") return { kind: "compact-context" };
  if (data === "action:fork") return { kind: "fork" };
  if (data === "action:rewind") return { kind: "rewind" };
  if (data === "action:setdefault") return { kind: "setdefault" };
  if (data === "action:resettopic") return { kind: "resettopic" };
  if (data.startsWith("action:savetopic:")) {
    const scope = data.slice("action:savetopic:".length);
    return isTopicSaveScope(scope) ? { kind: "savetopic", scope } : null;
  }
  if (data === "action:update_bot") return { kind: "update-bot" };
  if (data === "action:new") return { kind: "new-session" };
  if (data === "action:close") return { kind: "close" };
  if (data === "action:cancel") return { kind: "cancel" };
  if (data === "action:dismiss") return { kind: "dismiss" };
  if (data.startsWith("prompt:")) {
    const text = data.slice("prompt:".length).trim();
    return text ? { kind: "prompt", text } : null;
  }
  if (data.startsWith("cli:")) return { kind: "cli", command: data.slice("cli:".length) };
  if (data.startsWith("toggle:")) return { kind: "toggle", option: data.slice("toggle:".length) };
  if (data.startsWith("set:")) {
    const parts = data.slice("set:".length).split(":");
    const value = parts.pop() ?? "";
    const key = parts.join(":");
    return { kind: "set", key, value };
  }
  if (data.startsWith("cron:")) {
    const parts = data.split(":");
    const sub = parts[1];
    if (sub === "list" && parts.length === 3 && (parts[2] === "chat" || parts[2] === "all")) {
      return { kind: "cron-list", scope: parts[2] };
    }
    if ((sub === "run" || sub === "toggle" || sub === "delete") && parts.length === 4) {
      const jobId = parts[2]?.trim();
      const scope = parts[3];
      if (!jobId || (scope !== "chat" && scope !== "all")) return null;
      if (sub === "run") return { kind: "cron-run", jobId, scope };
      if (sub === "toggle") return { kind: "cron-toggle", jobId, scope };
      return { kind: "cron-delete", jobId, scope };
    }
    return null;
  }
  return null;
}

/** Serializes an action back to its wire format (used by keyboards and tests). */
export function serializeCallbackData(action: CallbackAction): string {
  switch (action.kind) {
    case "noop": return "noop";
    case "menu": return action.page ? `menu:${action.menu}:${action.page}` : `menu:${action.menu}`;
    case "resume-page": return `${RESUME_PAGE_PREFIX}${action.page}`;
    case "resume-use": return `${RESUME_USE_PREFIX}${action.conversationId}`;
    case "resume-keep": return `${RESUME_KEEP_PREFIX}${action.conversationId}`;
    case "usage": return "action:usage";
    case "credits": return "action:credits";
    case "context": return "action:context";
    case "compact": return "action:compact";
    case "compact-usage": return "action:compact:usage";
    case "compact-context": return "action:compact:context";
    case "fork": return "action:fork";
    case "rewind": return "action:rewind";
    case "setdefault": return "action:setdefault";
    case "savetopic": return `action:savetopic:${action.scope}`;
    case "resettopic": return "action:resettopic";
    case "update-bot": return "action:update_bot";
    case "new-session": return "action:new";
    case "close": return "action:close";
    case "cancel": return "action:cancel";
    case "cli": return `cli:${action.command}`;
    case "toggle": return `toggle:${action.option}`;
    case "set": return `set:${action.key}:${action.value}`;
    case "prompt": return `prompt:${action.text}`;
    case "dismiss": return "action:dismiss";
    case "cron-list": return `cron:list:${action.scope}`;
    case "cron-run": return `cron:run:${action.jobId}:${action.scope}`;
    case "cron-toggle": return `cron:toggle:${action.jobId}:${action.scope}`;
    case "cron-delete": return `cron:delete:${action.jobId}:${action.scope}`;
  }
}
