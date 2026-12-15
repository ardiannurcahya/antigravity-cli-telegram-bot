import test from "node:test";
import assert from "node:assert/strict";
import { parseCallbackAction, serializeCallbackData } from "../src/router/callback-parser.js";
import { registeredCommands } from "../src/router/commands.js";
import { EXPECTED_REGISTRY } from "./helpers/original-commands.js";

test("callback parser decodes every wire format the keyboards emit", () => {
  assert.deepEqual(parseCallbackAction("noop"), { kind: "noop" });
  assert.deepEqual(parseCallbackAction("menu:main"), { kind: "menu", menu: "main", page: 0 });
  assert.deepEqual(parseCallbackAction("menu:models:2"), { kind: "menu", menu: "models", page: 2 });
  assert.deepEqual(parseCallbackAction("resume:page:3"), { kind: "resume-page", page: 3 });
  assert.deepEqual(parseCallbackAction("resume:use:f47ac10b-58cc-4372-a567-0e02b2c3d479"), {
    kind: "resume-use",
    conversationId: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
  });
  assert.deepEqual(parseCallbackAction("resume:keep:f47ac10b-58cc-4372-a567-0e02b2c3d479"), {
    kind: "resume-keep",
    conversationId: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
  });
  assert.deepEqual(parseCallbackAction("action:usage"), { kind: "usage" });
  assert.deepEqual(parseCallbackAction("action:credits"), { kind: "credits" });
  assert.deepEqual(parseCallbackAction("action:context"), { kind: "context" });
  assert.deepEqual(parseCallbackAction("action:compact"), { kind: "compact" });
  assert.deepEqual(parseCallbackAction("action:compact:usage"), { kind: "compact-usage" });
  assert.deepEqual(parseCallbackAction("action:compact:context"), { kind: "compact-context" });
  assert.deepEqual(parseCallbackAction("action:fork"), { kind: "fork" });
  assert.deepEqual(parseCallbackAction("action:rewind"), { kind: "rewind" });
  assert.deepEqual(parseCallbackAction("action:setdefault"), { kind: "setdefault" });
  assert.deepEqual(parseCallbackAction("action:resettopic"), { kind: "resettopic" });
  assert.deepEqual(parseCallbackAction("action:savetopic:all"), { kind: "savetopic", scope: "all" });
  assert.deepEqual(parseCallbackAction("action:savetopic:model"), { kind: "savetopic", scope: "model" });
  assert.deepEqual(parseCallbackAction("action:savetopic:orchestrator"), { kind: "savetopic", scope: "orchestrator" });
  assert.deepEqual(parseCallbackAction("action:savetopic:effort"), { kind: "savetopic", scope: "effort" });
  assert.deepEqual(parseCallbackAction("action:savetopic:mode"), { kind: "savetopic", scope: "mode" });
  assert.deepEqual(parseCallbackAction("action:savetopic:verbose"), { kind: "savetopic", scope: "verbose" });
  assert.deepEqual(parseCallbackAction("action:savetopic:telemetry"), { kind: "savetopic", scope: "telemetry" });
  assert.deepEqual(parseCallbackAction("action:update_bot"), { kind: "update-bot" });
  assert.deepEqual(parseCallbackAction("action:new"), { kind: "new-session" });
  assert.deepEqual(parseCallbackAction("action:close"), { kind: "close" });
  assert.deepEqual(parseCallbackAction("action:cancel"), { kind: "cancel" });
  assert.deepEqual(parseCallbackAction("cli:version"), { kind: "cli", command: "version" });
  assert.deepEqual(parseCallbackAction("toggle:disable-slash"), { kind: "toggle", option: "disable-slash" });
  assert.deepEqual(parseCallbackAction("set:model:gemini-3.7-flash-high"), { kind: "set", key: "model", value: "gemini-3.7-flash-high" });
  assert.deepEqual(parseCallbackAction("set:sandbox:off"), { kind: "set", key: "sandbox", value: "off" });
  assert.deepEqual(parseCallbackAction("menu:profile"), { kind: "menu", menu: "profile", page: 0 });
  assert.deepEqual(parseCallbackAction("set:profile:dev"), { kind: "set", key: "profile", value: "dev" });
  assert.deepEqual(parseCallbackAction("action:dismiss"), { kind: "dismiss" });
  assert.deepEqual(parseCallbackAction("prompt:Details prüfen"), { kind: "prompt", text: "Details prüfen" });
  assert.deepEqual(parseCallbackAction("cron:list:chat"), { kind: "cron-list", scope: "chat" });
  assert.deepEqual(parseCallbackAction("cron:list:all"), { kind: "cron-list", scope: "all" });
  assert.deepEqual(parseCallbackAction("cron:run:abc12345:chat"), { kind: "cron-run", jobId: "abc12345", scope: "chat" });
  assert.deepEqual(parseCallbackAction("cron:toggle:abc12345:all"), { kind: "cron-toggle", jobId: "abc12345", scope: "all" });
  assert.deepEqual(parseCallbackAction("cron:delete:abc12345:chat"), { kind: "cron-delete", jobId: "abc12345", scope: "chat" });
});

test("callback parser rejects unknown payloads like the legacy fall-through", () => {
  for (const unknown of ["", "action", "menu", "random:string", "actions:new", "action:savetopic:unknown", "prompt:", "prompt:   ", "cron:", "cron:list:other", "cron:run::chat", "cron:delete:id1:unknown"]) {
    assert.equal(parseCallbackAction(unknown), null, `"${unknown}" must not parse`);
  }
  // "set:" with an empty key reaches the set-handler but mutates nothing,
  // matching the legacy behaviour where every key comparison failed.
  const emptyKey = parseCallbackAction("set:");
  assert.ok(emptyKey && emptyKey.kind === "set" && emptyKey.key === "");
});

test("callback parser/serializer round-trips without loss", () => {
  const samples = [
    "noop",
    "menu:main",
    "menu:models:4",
    "resume:page:1",
    "resume:use:f47ac10b-58cc-4372-a567-0e02b2c3d479",
    "resume:keep:f47ac10b-58cc-4372-a567-0e02b2c3d479",
    "action:usage",
    "action:credits",
    "action:context",
    "action:compact",
    "action:compact:usage",
    "action:compact:context",
    "action:fork",
    "action:rewind",
    "action:setdefault",
    "action:resettopic",
    "action:savetopic:all",
    "action:savetopic:model",
    "action:savetopic:orchestrator",
    "action:savetopic:effort",
    "action:savetopic:mode",
    "action:savetopic:verbose",
    "action:savetopic:telemetry",
    "action:update_bot",
    "action:new",
    "action:close",
    "action:cancel",
    "cli:update",
    "toggle:continue",
    "set:model:x-low",
    "action:dismiss",
    "prompt:Logs und Status prüfen",
    "cron:list:chat",
    "cron:list:all",
    "cron:run:abc12345:chat",
    "cron:toggle:abc12345:all",
    "cron:delete:abc12345:chat",
  ];
  for (const wire of samples) {
    const action = parseCallbackAction(wire);
    assert.ok(action);
    assert.equal(serializeCallbackData(action), wire, `round-trip failed for ${wire}`);
  }
});

test("command registry covers the complete original command surface", () => {
  assert.deepEqual(registeredCommands(), EXPECTED_REGISTRY);
});
