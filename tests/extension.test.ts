import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import extension from "../src/index.ts";

function harness(t: TestContext, mode = "rpc") {
  const base = mkdtempSync(join(tmpdir(), "pi-subagents-tools-"));
  const command = join(base, "worker.mjs");
  const fixture = new URL("./fixtures/pi-rpc.mjs", import.meta.url).href;
  writeFileSync(command, `#!/usr/bin/env node\nimport ${JSON.stringify(fixture)};\n`, { mode: 0o700 });
  const originalEnv = process.env;
  process.env = { ...originalEnv, PI_SUBAGENTS_PI: command, PI_TEST_RECORD_PID: "1" };
  delete process.env.PI_SUBAGENTS_WORKER;

  type Result = { details: { id: string; status: string }; content: { text: string }[]; isError?: boolean };
  type Tool = { name: string; execute: (...args: unknown[]) => Promise<Result> };
  const tools = new Map<string, Tool>();
  const handlers = new Map<string, (event?: unknown, ctx?: unknown) => Promise<void> | void>();
  const commands = new Map<string, RegisteredCommand>();
  const pi = {
    on: (name: string, handler: (event?: unknown, ctx?: unknown) => Promise<void> | void) => { handlers.set(name, handler); },
    registerTool: (tool: Tool) => { tools.set(tool.name, tool); },
    registerCommand: (name: string, command: RegisteredCommand) => { commands.set(name, command); },
    getActiveTools: () => ["read", "bash", ...tools.keys()],
    sendMessage: () => assert.fail("must not send unsolicited results"),
  } as unknown as ExtensionAPI;
  const ctx = { cwd: base, mode, thinkingLevel: "off", isProjectTrusted: () => false };
  extension(pi);
  handlers.get("session_start")!({}, ctx);
  const shutdown = () => handlers.get("session_shutdown")!();
  t.after(async () => {
    await shutdown();
    process.env = originalEnv;
    rmSync(base, { recursive: true, force: true });
  });
  const call = (name: string, input: unknown, signal?: AbortSignal) => tools.get(name)!.execute("call", input, signal, undefined, ctx);
  return {
    base, tools, commands, shutdown,
    view: (ui: Partial<ExtensionCommandContext["ui"]>) => commands.get("subagents")!.handler("", { ...ctx, ui } as ExtensionCommandContext),
    start: async (task: string) => (await call("subagent_start", { task })).details.id,
    result: (id: string, timeoutSeconds: number, signal?: AbortSignal) => call("subagent_result", { id, timeoutSeconds }, signal),
  };
}

test("generic jobs start immediately, run in parallel, and report only on request", { timeout: 10_000 }, async t => {
  const { tools, commands, start, result } = harness(t);
  assert.deepEqual([...tools.keys()], ["subagent_start", "subagent_result"]);
  assert.equal(commands.size, 0);
  await assert.rejects(start("  "), /blank/);
  const ongoing = await start("hang");
  assert.equal((await result(ongoing, 0)).details.status, "running");
  const fast = await start("fast");
  assert.notEqual(fast, ongoing);
  const completed = await result(fast, 2);
  assert.equal(completed.details.status, "completed");
  assert.equal(completed.content[0].text, "finished \u2028 café 😀");
  assert.deepEqual(await result(fast, 0), completed);
  assert.equal((await result(ongoing, 1)).details.status, "running");
  await assert.rejects(result("unknown", 0), /Unknown subagent/);
});

test("aborting a result wait does not stop the worker; session shutdown does", { timeout: 10_000 }, async t => {
  const { base, start, result, shutdown } = harness(t);
  const id = await start("hang");
  const controller = new AbortController();
  const wait = result(id, 10, controller.signal);
  controller.abort();
  await assert.rejects(wait, /interrupted/);
  assert.equal((await result(id, 0)).details.status, "running");
  const marker = join(base, "worker.pid");
  while (!existsSync(marker)) await delay(5, undefined, { signal: t.signal });
  const pid = Number(readFileSync(marker, "utf8"));
  process.kill(pid, 0);
  await shutdown();
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await assert.rejects(result(id, 0), /Unknown subagent/);
});

test("waits through provider retries and returns errors for terminal failures", { timeout: 10_000 }, async t => {
  const { start, result } = harness(t);
  const tasks = ["retry", "error", "length", "aborted", "crash", "handled", "no-ack"];
  const ids = await Promise.all(tasks.map(start));
  const answers = await Promise.all(ids.map(id => result(id, 3)));
  assert.deepEqual(answers.map(answer => answer.details.status), [
    "completed", "failed", "failed", "failed", "failed", "failed", "completed",
  ]);
  assert.equal(answers[0].content[0].text, "recovered");
  assert.equal(answers[1].isError, true);
  assert.match(answers[1].content[0].text, /provider failed/);
  assert.match(answers[4].content[0].text, /diagnostic before crash/);
});

test("the picker opens live and finished transcripts without affecting jobs", { timeout: 10_000 }, async t => {
  const { base, start, result, view, shutdown } = harness(t, "tui");
  let empty: string | undefined;
  await view({ notify: message => { empty = message; } });
  assert.match(empty!, /No subagents/);

  const fast = await start("fast");
  await result(fast, 2);
  const watched = await start("watch this\nfixture task");
  let viewer: (Component & { dispose?(): void }) | undefined;
  let redraws = 0;
  let labels: string[] = [];
  const identity = (_color: string, line: string) => line;
  const ui: Partial<ExtensionCommandContext["ui"]> = {
    select: async (_title, choices) => {
      labels = choices;
      return choices.find(label => label.includes(watched.slice(0, 8)));
    },
    custom: async (factory, options) => {
      assert.equal(options?.overlay, true);
      type Args = Parameters<typeof factory>;
      const tui = { terminal: { rows: 32 }, requestRender: () => { redraws++; } } as Args[0];
      const theme = { fg: identity } as Args[1];
      return new Promise(resolve => { void Promise.resolve(factory(tui, theme, {} as Args[2], value => {
        viewer?.dispose?.();
        viewer = undefined;
        resolve(value);
      })).then(component => { viewer = component; }); });
    },
  };
  const screen = () => viewer?.render(100).join("\n") ?? "";
  const waitFor = async (text: string) => {
    while (!screen().includes(text)) await delay(5, undefined, { signal: t.signal });
  };

  const first = view(ui);
  await waitFor("live progress");
  assert.match(labels[0], /^\[running\].*watch this fixture task$/);
  assert.match(labels[1], /^\[completed\].*fast$/);
  assert.match(screen(), /I will run the fixture tool\./);
  assert.match(screen(), /Args:.*fixture tool/);
  assert.match(screen(), /bash · running/);
  assert(redraws > 0);
  viewer!.handleInput!("\x1b");
  await first;
  assert.equal((await result(watched, 0)).details.status, "running");

  const second = view(ui);
  await waitFor("live progress");
  writeFileSync(join(base, "release-worker"), "finish");
  assert.equal((await result(watched, 2)).content[0].text, "The final answer.");
  assert.match(screen(), /bash · completed/);
  assert.match(screen(), /Result: fixture tool completed/);
  assert(!screen().includes("live progress"));
  viewer!.handleInput!("\x1b");
  await second;

  const reopened = view(ui);
  await waitFor("The final answer.");
  assert(labels.every(label => label.startsWith("[completed]")));
  assert.match(screen(), /Delegated task[\s\S]*I will run the fixture tool[\s\S]*The final answer/);
  await shutdown();
  await reopened;
  await assert.rejects(result(watched, 0), /Unknown subagent/);
});
