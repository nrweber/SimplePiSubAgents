import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Transcript } from "../src/transcript.ts";
import { TranscriptViewer } from "../src/viewer.ts";

const text = (value: string) => ({ type: "text", text: value });
const toolStart = (id: string, args = {}) => ({ type: "tool_execution_start", toolName: id, toolCallId: id, args });
const toolEnd = (id: string, value: string, isError = false) => ({
  type: "tool_execution_end", toolName: id, toolCallId: id, result: { content: [text(value)] }, isError,
});
const assistant = (value: string) => ({ type: "message_end", message: { role: "assistant", content: [text(value)] } });
const delta = (value: string, contentIndex = 0) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: value, contentIndex } });

function viewer(transcript: Transcript, rows: number) {
  const identity = (_color: string, line: string) => line;
  return new TranscriptViewer("test-job-id", transcript, { fg: identity }, () => rows, () => {}, () => {}, () => {});
}

test("transcript reconciles streamed and final messages, interleaved tool calls and failures", () => {
  const transcript = new Transcript("Check a file");
  transcript.record(delta("Hello"));
  transcript.record(delta(" world"));
  transcript.record(delta("second block", 2));
  assert.deepEqual(transcript.entries.at(-1), { kind: "assistant", text: "Hello world\nsecond block" });
  transcript.record({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Hello!" } });
  assert.deepEqual(transcript.entries.at(-1), { kind: "assistant", text: "Hello!\nsecond block" });
  transcript.record(assistant("Authoritative reply"));
  transcript.record(toolStart("first", { path: "file.txt" }));
  transcript.record(toolStart("second"));
  transcript.record({ type: "tool_execution_update", toolCallId: "first", partialResult: { content: [text("Working")] } });
  transcript.record(toolEnd("second", "An error", true));
  transcript.record({ type: "message_end", message: { role: "toolResult", content: [text("An error")] } });
  transcript.record({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, errorMessage: "Unavailable" });
  transcript.finish({ status: "failed", text: "Worker disconnected" });
  assert.equal(transcript.status, "failed");
  assert.deepEqual(transcript.entries, [
    { kind: "task", text: "Check a file" },
    { kind: "assistant", text: "Authoritative reply" },
    { kind: "tool", name: "first", status: "interrupted", args: '{"path":"file.txt"}', result: "Working" },
    { kind: "tool", name: "second", status: "failed", args: "{}", result: "An error" },
    { kind: "notice", text: "Retrying (1/2): Unavailable" },
    { kind: "error", text: "Worker disconnected" },
  ]);
});

test("viewer shows short results inline and expands individual long results", () => {
  const transcript = new Transcript("Inspect output");
  transcript.record(toolStart("read", { path: "directory/" + "x".repeat(500) }));
  transcript.record(toolEnd("read", "short output"));
  transcript.record(toolStart("bash", { command: "test" }));
  transcript.record(toolEnd("bash", "line\n".repeat(10) + "end of output"));
  const view = viewer(transcript, 28);
  const screen = (width = 100) => view.render(width).join("\n");
  assert.match(screen(), /› read · completed/);
  assert.match(screen(), /Args \[collapsed\]/);
  assert.match(screen(), /Result: short output/);
  assert.match(screen(), /Result \[collapsed\]/);
  assert.doesNotMatch(screen(), /end of output/);
  view.handleInput("\t");
  assert.match(screen(), /› bash · completed/);
  view.handleInput("\r");
  assert.match(screen(), /end of output/);
  assert.doesNotMatch(screen(), /Result \[collapsed\]/);
  assert.doesNotMatch(screen(), /directory\//);
  view.handleInput("\r");
  assert.doesNotMatch(screen(), /end of output/);
});

test("viewer starts at the beginning, follows live output, and anchors a paused viewport", () => {
  const transcript = new Transcript("Original task");
  const view = viewer(transcript, 10);
  const screen = () => view.render(80).join("\n");
  assert.match(screen(), /Original task/);
  assert.match(screen(), /Following/);
  transcript.record(assistant("first\nsecond\nthird\nfourth\nfifth\nsixth"));
  assert.match(screen(), /sixth/);
  view.handleInput("\x1b[H"); // Home
  assert.match(screen(), /Original task/);
  assert.match(screen(), /Paused/);
  transcript.record(delta("latest chunk"));
  assert.match(screen(), /Original task/);
  assert.doesNotMatch(screen(), /latest chunk/);
  view.handleInput("\x1b[F"); // End
  assert.match(screen(), /latest chunk/);
  assert.match(screen(), /Following/);
  assert.match(viewer(transcript, 10).render(80).join("\n"), /Original task/);
});

test("paused scroll stays on the same entry when a running tool's output above it changes height", () => {
  const transcript = new Transcript("Task");
  transcript.record(toolStart("bash"));
  transcript.record(assistant("pinned reply"));
  transcript.record(assistant("another reply"));
  const view = viewer(transcript, 10);
  view.render(80);
  view.handleInput("\x1b[6~"); // Page Down, then align to the first reply.
  const body = () => view.render(80).slice(1, -2).map(line => line.trim());
  for (let i = 0; i < 2; i++) {
    body();
    view.handleInput("\x1b[B");
  }
  assert.equal(body()[1], "pinned reply");
  transcript.record({ type: "tool_execution_update", toolCallId: "bash", partialResult: { content: [text("new\nlines")] } });
  assert.equal(body()[1], "pinned reply");
});

test("viewer fits narrow terminals and strips terminal controls from worker output", () => {
  const transcript = new Transcript("Task");
  transcript.record(assistant("\x1b[31m注意\x1b[0m\x07\u2028😺"));
  const view = viewer(transcript, 12);
  for (const width of [1, 2, 5, 20]) {
    const lines = view.render(width);
    assert.equal(lines.length, 10);
    for (const line of lines) {
      assert(visibleWidth(line) <= width);
      assert.doesNotMatch(line.replaceAll("\x1b[0m", ""), /[\x1b\x07\u2028]/);
    }
  }
  assert.match(view.render(80).join("\n"), /注意.*\n.*😺/);
});
