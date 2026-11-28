// Deterministic Pi RPC stand-in: real subprocess/I/O, no model or credentials.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const emit = record => process.stdout.write(JSON.stringify(record) + "\n");
const respond = (request, data) => emit({ type: "response", id: request.id, command: request.type, success: true, data });
let pending;
let handshakes = 0;
function finish(message = "finished \u2028 café 😀", stopReason = "stop") {
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: message }], stopReason,
    errorMessage: stopReason === "error" ? "provider failed" : undefined, usage: { totalTokens: 42, cost: { total: 0.01 } } } });
  emit({ type: "agent_end", willRetry: false, messages: [] });
  emit({ type: "agent_settled", aborted: stopReason === "aborted" });
}
function handle(request) {
  if (request.type === "get_state") {
    const value = JSON.stringify({ type: "response", id: request.id, command: request.type, success: true, data: { pid: process.pid, text: "\u2028\u2029😀" } }) + "\n";
    // Deliberately split a multi-byte codepoint across data chunks.
    const bytes = Buffer.from(value);
    const at = bytes.indexOf(Buffer.from("😀")) + 2;
    if (handshakes++ === 0) {
      process.stdout.write(bytes.subarray(0, at));
      setTimeout(() => process.stdout.write(bytes.subarray(at)), 2);
    } else process.stdout.write(bytes);
  } else if (request.type === "prompt") {
    const task = request.message.replace(/^Delegated task:\n/, "");
    if (task === "hang" && process.env.PI_TEST_RECORD_PID === "1") {
      writeFileSync(join(process.cwd(), "worker.pid"), String(process.pid));
    }
    if (task === "handled") { respond(request, { disposition: "handled" }); return; }
    emit({ type: "prompt_received", message: task });
    emit({ type: "agent_start" }); emit({ type: "turn_start" });
    emit({ type: "message_start", message: { role: "assistant" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial response" } });
    if (task === "crash") { process.stderr.write("diagnostic before crash\n"); process.exit(7); }
    if (task === "invalid") { process.stdout.write("this is not json\n"); return; }
    if (task === "retry") {
      emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "temporary overload" } });
      emit({ type: "agent_end", willRetry: true, messages: [] });
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 150, errorMessage: "rate limited" });
      pending = setTimeout(() => { emit({ type: "turn_start" }); finish("recovered"); }, 150);
    } else if (task.startsWith("watch ")) {
      emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "I will run the fixture tool." }], stopReason: "toolUse" } });
      emit({ type: "tool_execution_start", toolCallId: "inspect", toolName: "bash", args: { command: "fixture tool" } });
      emit({ type: "tool_execution_update", toolCallId: "inspect", toolName: "bash", partialResult: { content: [{ type: "text", text: "live progress" }] } });
      const waitForRelease = () => {
        if (!existsSync(join(process.cwd(), "release-worker"))) { pending = setTimeout(waitForRelease, 10); return; }
        emit({ type: "tool_execution_end", toolCallId: "inspect", toolName: "bash", result: { content: [{ type: "text", text: "fixture tool completed" }] }, isError: false });
        finish("The final answer.");
      };
      pending = setTimeout(waitForRelease, 10);
    } else if (task === "hang" || task === "no-response") {
      emit({ type: "tool_execution_start", toolCallId: "shell", toolName: "bash", args: { command: "long-running test" } });
      emit({ type: "tool_execution_update", toolCallId: "shell", toolName: "bash", partialResult: { content: [{ type: "text", text: "test is still running" }] } });
    } else if (task === "slow") pending = setTimeout(() => finish(), 200);
    else if (task === "error") finish("partial failed output", "error");
    else if (task === "length") finish("incomplete output", "length");
    else if (task === "aborted") finish("", "aborted");
    else finish(task === "no-ack" ? "completed without prompt acknowledgement" : undefined);
    if (task !== "no-ack" && task !== "no-response") respond(request, { disposition: "started" });
  } else if (request.type === "abort") {
    clearTimeout(pending);
    respond(request);
  } else if (request.type === "clear_queue") respond(request, { steering: [], followUp: [] });
  else if (request.type === "silence") { /* exercise request deadlines */ }
  else emit({ type: "response", id: request.id, command: request.type, success: false, error: "Unknown command" });
}
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
if (process.env.PI_TEST_RESIST_STOP === "1") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
process.stdin.on("end", () => {
  clearTimeout(pending);
  if (process.env.PI_TEST_RESIST_STOP !== "1") process.exit(0);
});
