import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RpcWorker, type RecordValue } from "../src/workers/rpc.ts";

const fixture = fileURLToPath(new URL("./fixtures/pi-rpc.mjs", import.meta.url));
function worker(onRecord = (_record: RecordValue) => {}, onExit = (_error: Error) => {}) {
  return new RpcWorker({ command: process.execPath, args: [fixture], cwd: process.cwd(), requestTimeoutMs: 500 }, onRecord, onExit);
}

test("RPC preserves UTF-8, Unicode separators, and interleaved correlated responses", async () => {
  const client = worker();
  try {
    await client.start();
    const [a, b] = await Promise.all([client.request("get_state"), client.request("get_state")]);
    assert.equal(a?.text, "\u2028\u2029😀"); assert.equal(b?.text, a?.text);
    await assert.rejects(client.request("unknown"), /Unknown command/);
    await assert.rejects(client.request("silence"), /did not acknowledge/);
  } finally { await client.stop(); }
});

test("RPC collects streamed events before prompt acknowledgement", async () => {
  const events: RecordValue[] = [];
  const client = worker(event => events.push(event));
  try {
    await client.start(); await client.request("prompt", { message: "fast" });
    assert(events.some(event => event.type === "agent_settled"));
    assert.equal(events.find(event => event.type === "message_end")?.message.content[0].text, "finished \u2028 café 😀");
  } finally { await client.stop(); }
});

test("unexpected exits reject pending commands and preserve stderr", async () => {
  let exited!: (error: Error) => void;
  const exit = new Promise<Error>(resolve => { exited = resolve; });
  const client = worker(undefined, exited);
  try {
    await client.start();
    await assert.rejects(client.request("prompt", { message: "crash" }), /exited/);
    assert.match((await exit).message, /diagnostic before crash/);
    assert.match(client.getStderr(), /diagnostic before crash/);
  } finally { await client.stop(); await client.stop(); }
});

test("spawn failure is immediate and stop is safe", async () => {
  const client = new RpcWorker({ command: "/nonexistent/pi-subagent-executable", args: [], cwd: process.cwd() }, () => {}, () => {});
  await assert.rejects(client.start(), /Cannot start Pi/);
  await client.stop();
});

test("shutdown kills a worker that ignores EOF and SIGTERM", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const client = new RpcWorker({
    command: process.execPath, args: [fixture], cwd: process.cwd(), env: { PI_TEST_RESIST_STOP: "1" },
  }, () => {}, () => {});
  try {
    await client.start();
    const state = await client.request("get_state");
    const pid = state?.pid;
    assert.equal(typeof pid, "number");
    await client.stop();
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally { await client.stop(); }
});

test("invalid stdout fails instead of silently losing protocol events", async () => {
  let exited!: (error: Error) => void;
  const exit = new Promise<Error>(resolve => { exited = resolve; });
  const client = worker(undefined, exited);
  try {
    await client.start();
    await assert.rejects(client.request("prompt", { message: "invalid" }), /Invalid JSON/);
    assert.match((await exit).message, /Invalid JSON/);
  } finally { await client.stop(); }
});
