import test from "node:test";
import assert from "node:assert/strict";
import { buildArgs, extractConversationId, formatStepUpdate, isWaitingResponseText, normalizeUsage, parseCommandArgs, parseStreamOutput, runAgyCommand, validateCustomArgs } from "../src/agy-runner.js";
import type { AgyConfig } from "../src/types.js";

const config: AgyConfig = { timeoutMs: 60000, project: "project", mode: "plan", model: "model", effort: "high", sandbox: true, allowSandboxDisable: false, allowDangerouslySkipPermissions: false, allowedModels: [], bin: "agy", workspace: "/tmp" , maxOutputBytes: 2000000 };

test("builds non-interactive safe AGY arguments", () => {
  assert.deepEqual(buildArgs(config, "hello", "conv-1"), ["--print", "hello", "--output-format", "stream-json", "--print-timeout", "60s", "--project", "project", "--mode", "plan", "--model", "model", "--effort", "high", "--add-dir", "/tmp", "--sandbox", "--conversation", "conv-1"]);
});

test("passes the selected agent to AGY", () => {
  const args = buildArgs(config, "hello", null, { agent: "reviewer" });
  const index = args.indexOf("--agent");
  assert.equal(index >= 0, true);
  assert.deepEqual(args.slice(index, index + 2), ["--agent", "reviewer"]);
});

test("builds the complete non-interactive option set", () => {
  assert.deepEqual(buildArgs(config, "hello", null, {
    agent: "reviewer", addDirs: ["/one", "/two"], continueSession: true, newProject: true,
    disableSlashCommands: true, jsonSchema: '{"type":"object"}', logFile: "/tmp/agy.log",
    printTimeout: "10m", dangerouslySkipPermissions: true,
  }), ["--print", "hello", "--output-format", "stream-json", "--print-timeout", "10m", "--project", "project", "--mode", "plan", "--model", "model", "--effort", "high", "--agent", "reviewer", "--add-dir", "/one", "--add-dir", "/two", "--add-dir", "/tmp", "--new-project", "--disable-slash-commands", "--json-schema", '{"type":"object"}', "--log-file", "/tmp/agy.log", "--dangerously-skip-permissions", "--sandbox", "--continue"]);
});

test("prioritizes --conversation over --continue when conversationId is provided", () => {
  const args = buildArgs(config, "hello", "uuid-1234", { continueSession: true });
  assert.ok(args.includes("--conversation"));
  assert.equal(args[args.indexOf("--conversation") + 1], "uuid-1234");
  assert.ok(!args.includes("--continue"));
});

test("parses quoted custom command arguments without a shell", () => {
  assert.deepEqual(parseCommandArgs('--print "say \\"hello\\"" --output-format text'), ["--print", 'say "hello"', "--output-format", "text"]);
  assert.deepEqual(parseCommandArgs('--project "" --print hello'), ["--project", "", "--print", "hello"]);
  assert.equal(validateCustomArgs(["--print", "hello"]), null);
  assert.equal(validateCustomArgs(["plugin", "list"]), null);
  assert.match(validateCustomArgs(["--prompt-interactive", "hello"]) || "", /TTY/);
  assert.equal(validateCustomArgs(["models"]), null);
  assert.equal(validateCustomArgs(["--help"]), null);
});

test("builds per-session overrides without unsafe flags", () => {
  assert.deepEqual(buildArgs(config, "hello", null, { model: "claude-sonnet-4-6", effort: "low", mode: "accept-edits", sandbox: false }), ["--print", "hello", "--output-format", "stream-json", "--print-timeout", "60s", "--project", "project", "--mode", "accept-edits", "--model", "claude-sonnet-4-6", "--add-dir", "/tmp"]);
});

test("extracts nested conversation IDs", () => {
  assert.equal(extractConversationId({ result: { conversation_id: "conv-2" } }), "conv-2");
  assert.equal(extractConversationId({ output: "text" }), null);
});

test("parses stream events, response drafts, and usage", () => {
  const output = [
    JSON.stringify({ event: "init", conversation_id: "conv-4", init: { model: "gemini-3.6-flash-low" } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "partial " } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "run_command", tool_info: { name: "run_command" } } }),
    JSON.stringify({ event: "result", result: { conversation_id: "conv-4", status: "SUCCESS", response: "done\n", duration_seconds: 2.5, num_turns: 1, usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } } }),
  ].join("\n");
  const parsed = parseStreamOutput(output);
  assert.equal(parsed.text, "done"); assert.equal(parsed.conversationId, "conv-4"); assert.equal(parsed.model, "gemini-3.6-flash-low");
  assert.deepEqual(parsed.usage, { input_tokens: 10, output_tokens: 4, total_tokens: 14 }); assert.equal(parsed.durationMs, 2500); assert.equal(parsed.numTurns, 1); assert.equal(parsed.toolCalls, 1); assert.equal(parsed.status, "SUCCESS");
});

test("normalizes usage and formats progress", () => {
  assert.deepEqual(normalizeUsage({ input_tokens: "5", output_tokens: -1, total_tokens: "bad" }), { input_tokens: 5 });
  assert.equal(normalizeUsage(null), null);
  assert.equal(formatStepUpdate({ tool_info: { name: "run_command" } }), "⚙️ Running command...");
  assert.equal(formatStepUpdate({ tool_info: { name: "run_command", parameters: { CommandLine: "npm test" } } }), "⚙️ Command: npm test");
  assert.equal(formatStepUpdate({ tool_info: { name: "search_web", parameters: { query: "werecycle" } } }), "🔍 Web search: \"werecycle\"");
  assert.equal(formatStepUpdate({ step_type: "agent_response" }), "💬 Generating response...");
  assert.equal(formatStepUpdate({ step_type: "error_message" }), "⚠️ API retry / error recovery...");
});

test("runs a read-only AGY subcommand without Telegram secrets", async () => {
  const output = await runAgyCommand({ ...config, bin: process.execPath }, ["-e", "process.stdout.write(process.env.TELEGRAM_BOT_TOKEN || 'clean')"]);
  assert.equal(output, "clean");
});

test("returns successful stderr output for CLIs that print help there", async () => {
  const output = await runAgyCommand({ ...config, bin: process.execPath }, ["-e", "process.stderr.write('Usage: agy --help')"]);
  assert.equal(output, "Usage: agy --help");
});

test("cancels a running custom AGY command and its process group", async () => {
  const controller = new AbortController();
  const running = runAgyCommand({ ...config, bin: process.execPath }, ["-e", "setTimeout(() => {}, 60000)"], 60000, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  await assert.rejects(running, /AGY command cancelled/);
});

test("extracts nested final response text from stream results", () => {
  const parsed = parseStreamOutput(JSON.stringify({ event: "result", result: { result: { final_output: "nested answer" }, status: "SUCCESS" } }));
  assert.equal(parsed.text, "nested answer");
});

test("surfaces tool errors when AGY finishes without response text", () => {
  const parsed = parseStreamOutput(JSON.stringify({
    event: "step_update",
    step_update: { state: "ERROR", tool_info: { error: { message: "User denied permission to run command" } } },
  }) + "\n" + JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }));
  assert.match(parsed.text, /could not complete/i);
  assert.match(parsed.text, /denied permission/);
});

test("enables full-control permissions from explicit config", () => {
  const fullControl = { ...config, allowDangerouslySkipPermissions: true };
  assert.ok(buildArgs(fullControl, "hello", null).includes("--dangerously-skip-permissions"));
});

test("explicit dangerouslySkipPermissions=false overrides global allowDangerouslySkipPermissions", () => {
  const fullControl = { ...config, allowDangerouslySkipPermissions: true };
  const args = buildArgs(fullControl, "hello", null, { dangerouslySkipPermissions: false });
  assert.ok(!args.includes("--dangerously-skip-permissions"));
});

test("attaches image file reference and directory in buildArgs", () => {
  const args = buildArgs(config, "Describe this photo", null, { imagePath: "/tmp/uploads/photo_123.jpg" });
  assert.ok(args[1].includes("Describe this photo"));
  assert.ok(args[1].includes("[Image attached: /tmp/uploads/photo_123.jpg]"));
  assert.ok(args.includes("--add-dir"));
  assert.ok(args.includes("/tmp/uploads"));
});

test("attaches document file reference and directory in buildArgs", () => {
  const args = buildArgs(config, "Summarize this PDF", null, { documentPath: "/tmp/workspace/uploads/report.pdf", documentName: "report.pdf" });
  assert.ok(args[1].includes("Summarize this PDF"));
  assert.ok(args[1].includes("[Document attached: /tmp/workspace/uploads/report.pdf]"));
  assert.ok(args.includes("--add-dir"));
  assert.ok(args.includes("/tmp/workspace/uploads"));
});

test("attaches media file reference and directory in buildArgs", () => {
  const args = buildArgs(config, "Transcribe this", null, { mediaPath: "/tmp/uploads/audio.mp3", mediaType: "Audio" });
  assert.ok(args[1].includes("Transcribe this"));
  assert.ok(args[1].includes("[Audio attached: /tmp/uploads/audio.mp3]"));
  assert.ok(args.includes("--add-dir"));
  assert.ok(args.includes("/tmp/uploads"));
});

test("buildArgs does not shadow documents or audio when images are present", () => {
  const args = buildArgs(config, "Analyze all these", null, {
    imagePaths: ["/tmp/uploads/photo1.jpg", "/tmp/uploads/photo2.jpg"],
    documentPaths: ["/tmp/uploads/doc.pdf"],
    mediaPaths: ["/tmp/uploads/voice.ogg"],
    mediaType: "Audio",
  });
  assert.ok(args[1].includes("Analyze all these"));
  assert.ok(args[1].includes("[Images attached: /tmp/uploads/photo1.jpg, /tmp/uploads/photo2.jpg]"));
  assert.ok(args[1].includes("[Document attached: /tmp/uploads/doc.pdf]"));
  assert.ok(args[1].includes("[Audio attached: /tmp/uploads/voice.ogg]"));
});

test("isolates intermediate delegation preamble from final answer in parseStreamOutput", () => {
  const stdout = [
    JSON.stringify({ event: "init", conversation_id: "conv-sub", init: { model: "gemini-3.8-flash" } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "I will delegate this task to research subagent." } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "subagent", subagent_info: { name: "research", role: "Codebase Researcher" } } }),
    JSON.stringify({ event: "step_update", step_update: { text_delta: "Here is the definitive answer." } }),
    JSON.stringify({ event: "result", result: { conversation_id: "conv-sub", status: "SUCCESS", response: "I will delegate this task to research subagent.\n\nHere is the definitive answer." } }),
  ].join("\n");
  const parsed = parseStreamOutput(stdout);
  assert.equal(parsed.intermediateText, "I will delegate this task to research subagent.");
  assert.equal(parsed.text, "Here is the definitive answer.");
  assert.equal(parsed.toolCalls, 1);
});

test("preserves pure single-turn output without intermediateText", () => {
  const stdout = [
    JSON.stringify({ event: "init", conversation_id: "conv-single", init: { model: "gemini-3.8-flash" } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Direct answer" } }),
    JSON.stringify({ event: "result", result: { conversation_id: "conv-single", status: "SUCCESS", response: "Direct answer" } }),
  ].join("\n");
  const parsed = parseStreamOutput(stdout);
  assert.equal(parsed.intermediateText, null);
  assert.equal(parsed.text, "Direct answer");
  assert.equal(parsed.toolCalls, 0);
});

test("formats subagent updates with role or name", () => {
  assert.equal(formatStepUpdate({ subagent_info: { role: "Codebase Researcher" } }), "🤖 Subagent: Codebase Researcher");
  assert.equal(formatStepUpdate({ subagent_info: { name: "research" } }), "🤖 Subagent: research");
  assert.equal(formatStepUpdate({ subagent_info: {} }), "🤖 Delegating to subagent...");
  assert.equal(formatStepUpdate({ step_type: "subagent" }), "🤖 Delegating to subagent...");
});

test("isolates multi-turn intermediate preambles even when response concatenates with single newlines", () => {
  const stdout = [
    JSON.stringify({ event: "init", conversation_id: "conv-multi", init: { model: "gemini-3.8-flash" } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Subagent has been launched." } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "subagent", subagent_info: { name: "research" } } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Verification is in progress." } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "tool", tool_info: { name: "manage_subagents" } } }),
    JSON.stringify({ event: "step_update", step_update: { text_delta: "Final summary: Node v24.20.0 LTS." } }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-multi",
        status: "SUCCESS",
        response: "Subagent has been launched.\nVerification is in progress.\nFinal summary: Node v24.20.0 LTS.",
      },
    }),
  ].join("\n");
  const parsed = parseStreamOutput(stdout);
  assert.equal(parsed.intermediateText, "Subagent has been launched.\n\nVerification is in progress.");
  assert.equal(parsed.text, "Final summary: Node v24.20.0 LTS.");
  assert.equal(parsed.toolCalls, 2);
});

test("isolates intermediate waiting turns followed by system messages without intervening tools", () => {
  const stdout = [
    JSON.stringify({ event: "init", conversation_id: "conv-wait", init: { model: "gemini-3.8-flash" } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", text_delta: "Subagent has been dispatched." } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 2, step_type: "subagent", subagent_info: { name: "research" } } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 3, step_type: "agent_response", text_delta: "Subagent is finalizing the comparative summary." } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 4, step_type: "system_message", text_delta: "Report received from subagent." } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 5, step_type: "agent_response", text_delta: "Here are the official findings: Node v24.20.0." } }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-wait",
        status: "SUCCESS",
        response: "Subagent has been dispatched.\nSubagent is finalizing the comparative summary.\nHere are the official findings: Node v24.20.0.",
      },
    }),
  ].join("\n");
  const parsed = parseStreamOutput(stdout);
  assert.equal(parsed.intermediateText, "Subagent has been dispatched.\n\nSubagent is finalizing the comparative summary.");
  assert.equal(parsed.text, "Here are the official findings: Node v24.20.0.");
  assert.equal(parsed.toolCalls, 1);
});

test("deduplicates repeated tool step_update events sharing the same step_index", () => {
  const stdout = [
    JSON.stringify({ event: "init", conversation_id: "conv-dedupe" }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 10, step_type: "tool", tool_info: { name: "run_command", status: "running" } } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 10, step_type: "tool", tool_info: { name: "run_command", status: "done" } } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 11, step_type: "tool", tool_info: { name: "read_file", status: "running" } } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 11, step_type: "tool", tool_info: { name: "read_file", status: "done" } } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 12, step_type: "agent_response", text_delta: "Done." } }),
    JSON.stringify({ event: "result", result: { conversation_id: "conv-dedupe", status: "SUCCESS", response: "Done." } }),
  ].join("\n");
  const parsed = parseStreamOutput(stdout);
  assert.equal(parsed.toolCalls, 2);
});

test("parseStreamOutput preserves activeInputTokens from the last LLM turn instead of cumulative usage", () => {
  const stdout = [
    JSON.stringify({ event: "init", conversation_id: "conv-tokens" }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "tool", usage: { input_tokens: 15000 } } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 2, step_type: "tool", usage: { input_tokens: 18000 } } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 3, step_type: "agent_response", text_delta: "Done", usage: { input_tokens: 21500 } } }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-tokens",
        status: "SUCCESS",
        response: "Done",
        usage: { input_tokens: 54500, total_tokens: 56000 },
      },
    }),
  ].join("\n");
  const parsed = parseStreamOutput(stdout);
  assert.equal(parsed.usage?.input_tokens, 54500, "Cumulative usage preserved on result");
  assert.equal(parsed.activeInputTokens, 21500, "Active context reflects the last LLM turn");
});

test("detects pending subagent state when turn ends waiting after invoke_subagent", () => {
  const stdout = [
    JSON.stringify({ event: "init", conversation_id: "conv-async", init: { model: "gemini-3.8-flash" } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", text_delta: "I am launching the researcher." } }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 2,
        step_type: "tool",
        tool_info: {
          name: "invoke_subagent",
          parameters: { Subagents: [{ TypeName: "research", Role: "Codebase Investigator" }] },
        },
      },
    }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 3, step_type: "agent_response", text_delta: "Investigation is underway in the background. Waiting for subagent to complete." } }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-async",
        status: "SUCCESS",
        response: "Investigation is underway in the background. Waiting for subagent to complete.",
      },
    }),
  ].join("\n");
  const parsed = parseStreamOutput(stdout);
  assert.equal(parsed.subagentState?.hasInvokedSubagent, true);
  assert.equal(parsed.subagentState?.subagentRole, "Codebase Investigator");
  assert.equal(parsed.subagentState?.subagentName, "research");
  assert.equal(parsed.subagentState?.isWaitingTurn, true);
});

test("formats invoke_subagent tool calls with subagent role or type", () => {
  assert.equal(
    formatStepUpdate({
      tool_info: {
        name: "invoke_subagent",
        parameters: { Subagents: [{ Role: "Security Auditor", TypeName: "auditor" }] },
      },
    }),
    "🤖 Delegating to: Security Auditor"
  );
  assert.equal(
    formatStepUpdate({
      tool_info: {
        name: "invoke_subagent",
        parameters: { Subagents: [{ TypeName: "research" }] },
      },
    }),
    "🤖 Delegating to: research"
  );
  assert.equal(
    formatStepUpdate({
      tool_info: {
        name: "invoke_subagent",
        parameters: {},
      },
    }),
    "🤖 Delegating to subagent..."
  );
});

test("isWaitingResponseText accurately recognizes interim waiting messages", () => {
  assert.equal(isWaitingResponseText("Waiting for subagent response..."), true);
  assert.equal(isWaitingResponseText("The investigation continues in the background, suspending actions."), true);
  assert.equal(isWaitingResponseText("Waiting for subagent completion."), true);
  assert.equal(isWaitingResponseText("Here is the final answer: All tests pass."), false);
  assert.equal(isWaitingResponseText(""), false);
});

test("runAgy retries once without --effort on effort conflict error and skips retry on unrelated failures", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { runAgy } = await import("../src/agy-runner.js");

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-runner-retry-"));
  const countFile = path.join(tmpDir, "count.txt");
  const argsLog = path.join(tmpDir, "args.log");
  const retryBin = path.join(tmpDir, "mock-retry.sh");
  const failBin = path.join(tmpDir, "mock-fail.sh");
  const initLine = JSON.stringify({ event: "init", conversation_id: "conv-retry" });
  const resultLine = JSON.stringify({ event: "result", result: { conversation_id: "conv-retry", status: "SUCCESS", response: "ok" } });

  await fs.writeFile(
    retryBin,
    [
      "#!/bin/sh",
      `echo "call" >> "${countFile}"`,
      `printf '%s\\n' "$@" >> "${argsLog}"`,
      `echo "---" >> "${argsLog}"`,
      'for arg in "$@"; do',
      '  if [ "$arg" = "--effort" ]; then',
      '    echo "error: invalid model selection (--model \\"\\" --effort \\"high\\"): --effort is not supported for the current model" >&2',
      "    exit 1",
      "  fi",
      "done",
      `echo '${initLine}'`,
      `echo '${resultLine}'`,
    ].join("\n"),
    { mode: 0o755 }
  );

  await fs.writeFile(
    failBin,
    [
      "#!/bin/sh",
      `echo "call" >> "${countFile}"`,
      'echo "network error" >&2',
      "exit 1",
    ].join("\n"),
    { mode: 0o755 }
  );

  try {
    const res = await runAgy({ ...config, bin: retryBin, model: "", effort: "high", workspace: tmpDir }, "hello", null);
    assert.equal(res.text, "ok");
    assert.equal(res.conversationId, "conv-retry");

    const calls = (await fs.readFile(countFile, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(calls.length, 2, "Should invoke AGY twice (initial + 1 retry without --effort)");
    const logged = await fs.readFile(argsLog, "utf8");
    const [firstCall, secondCall] = logged.split("---\n");
    assert.ok(firstCall.includes("--effort\nhigh\n"), "First call should include --effort high");
    assert.ok(!secondCall.includes("--effort"), "Retry call should omit --effort");

    await fs.writeFile(countFile, "");
    await assert.rejects(
      () => runAgy({ ...config, bin: failBin, model: "", effort: "high", workspace: tmpDir }, "hello", null),
      /AGY exited with 1: network error/
    );
    const failCalls = (await fs.readFile(countFile, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(failCalls.length, 1, "Unrelated error must not trigger retry");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
