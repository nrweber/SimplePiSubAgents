import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RpcWorker, type RecordValue } from "../src/workers/rpc.ts";

const cli = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url));
const extension = fileURLToPath(new URL("../", import.meta.url));
const provider = fileURLToPath(new URL("./fixtures/smoke-provider.ts", import.meta.url));

test("Pi workers share configured tools and skills with the parent but not its conversation or saved sessions", { timeout: 30_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "pi-subagents-smoke-"));
  const config = join(base, "config");
  writeFileSync(join(base, "SKILL.md"), "---\nname: fixture-skill\ndescription: A fixture skill for smoke tests.\n---\nTest skill.\n");
  const events: RecordValue[] = [];
  const client = new RpcWorker({
    command: process.execPath,
    args: [cli, "--mode", "rpc", "--no-session", "--offline", "--no-extensions", "--no-skills", "--no-context-files", "--no-approve",
      "-e", relative(base, extension), "-e", relative(base, provider), "--skill", "./SKILL.md",
      "--provider", "subagent-fixture", "--model", "fixture",
      "--tools", "read,bash,edit,write,fixture_write,subagent_start,subagent_result"],
    cwd: base,
    env: { PI_CODING_AGENT_DIR: config, PI_SUBAGENTS_PI: undefined, PI_TELEMETRY: "0", PI_SUBAGENTS_WORKER: undefined },
    requestTimeoutMs: 10_000,
  }, event => events.push(event), () => {});
  const wait = async (condition: () => boolean) => {
    const end = Date.now() + 8_000;
    while (!condition()) {
      if (Date.now() > end) assert.fail(`Smoke wait timed out. stderr: ${client.getStderr()}\n${JSON.stringify(events).slice(-4000)}`);
      await delay(10);
    }
  };
  const prompt = async (message: string) => {
    const start = events.length;
    await client.request("prompt", { message });
    await wait(() => events.slice(start).some(event => event.type === "agent_settled"));
    return events.slice(start);
  };
  const toolEnd = (run: RecordValue[], name: string) => run.find(event => event.type === "tool_execution_end" && event.toolName === name);
  try {
    await client.start();
    const commands = await client.request("get_commands");
    assert(!commands?.commands.some((command: RecordValue) => command.name === "subagents"));
    await prompt("Private detail from the parent's conversation.");
    const spawn = toolEnd(await prompt("delegate"), "subagent_start");
    const id = spawn?.result.details.id;
    assert.equal(spawn?.isError, false, JSON.stringify(spawn));
    assert.equal(typeof id, "string");
    await wait(() => existsSync(join(base, "worker.txt")));
    assert.equal(readFileSync(join(base, "worker.txt"), "utf8"), "written by the child");
    const collect = toolEnd(await prompt(`collect ${id}`), "subagent_result");
    assert.equal(collect?.result.details.status, "completed", JSON.stringify(collect));
    assert.match(collect?.result.content[0].text, /expected tools and skill, and a fresh conversation/);

    await client.request("new_session");
    const stale = toolEnd(await prompt(`collect ${id}`), "subagent_result");
    assert.equal(stale?.isError, true);
    assert.match(stale?.result.content[0].text, /Unknown subagent/);
    assert(!existsSync(join(config, "sessions")));
    assert(!existsSync(join(config, "subagents")));
    assert(!events.some(event => event.type === "extension_error"));
  } finally {
    await client.stop();
    rmSync(base, { recursive: true, force: true });
  }
});
