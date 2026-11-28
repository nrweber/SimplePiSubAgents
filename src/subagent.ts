import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { getPackageDir, parseArgs, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RpcWorker, type RecordValue, type WorkerSpec } from "./workers/rpc.ts";

export type Outcome = { status: "completed" | "failed"; text: string };
const launchCwd = process.cwd();

export function workerSpec(ctx: ExtensionContext, tools: string[]): WorkerSpec {
  const { command, args } = invocation();
  return {
    command,
    args: [
      ...args, "--mode", "rpc", "--no-session",
      ...resourceFlags(process.argv.slice(2)),
      ctx.isProjectTrusted() ? "--approve" : "--no-approve",
      ...(tools.length ? ["--tools", tools.join(",")] : ["--no-tools"]),
      ...(ctx.model ? ["--provider", ctx.model.provider, "--model", ctx.model.id] : []),
      ...(ctx.thinkingLevel ? ["--thinking", ctx.thinkingLevel] : []),
    ],
    cwd: ctx.cwd,
    env: {
      PI_SUBAGENTS_WORKER: "1",
      PI_SESSION_ID: undefined, PI_SESSION_FILE: undefined,
      PI_PROVIDER: undefined, PI_MODEL: undefined, PI_REASONING_LEVEL: undefined,
    },
  };
}

// Normal Pi discovery runs in the same workspace. Carry over CLI resource
// overrides as well, but never the parent's prompt or session options.
function resourceFlags(argv: string[]): string[] {
  const parent = parseArgs(argv);
  const paths = (flag: string, values: string[] = []) => values.flatMap(path => [
    flag, path.startsWith("~") || path.startsWith("builtin:") ? path : resolve(launchCwd, path),
  ]);
  return [
    ...paths("--extension", parent.extensions),
    ...paths("--skill", parent.skills),
    ...paths("--prompt-template", parent.promptTemplates),
    ...(parent.noExtensions ? ["--no-extensions"] : []),
    ...(parent.noSkills ? ["--no-skills"] : []),
    ...(parent.noPromptTemplates ? ["--no-prompt-templates"] : []),
    ...(parent.noContextFiles ? ["--no-context-files"] : []),
    ...(parent.noMcp ? ["--no-mcp"] : []),
    ...(parent.noBuiltinTools ? ["--no-builtin-tools"] : []),
    ...(parent.offline ? ["--offline"] : []),
    ...(parent.excludeTools?.length ? ["--exclude-tools", parent.excludeTools.join(",")] : []),
  ];
}

function invocation(): { command: string; args: string[] } {
  if (process.env.PI_SUBAGENTS_PI) return { command: process.env.PI_SUBAGENTS_PI, args: [] };
  if (/^(node|bun)(\.exe)?$/.test(basename(process.execPath))) {
    for (const path of [join(getPackageDir(), "dist", "bundle", "cli.js"), join(getPackageDir(), "dist", "cli.js")]) {
      if (existsSync(path)) return { command: process.execPath, args: [path] };
    }
  }
  return { command: "pi", args: [] };
}

export async function runSubagent(spec: WorkerSpec, task: string, signal: AbortSignal, observe?: (event: RecordValue) => void): Promise<Outcome> {
  let outcome: Outcome | undefined;
  let resolveDone!: (outcome: Outcome) => void;
  const done = new Promise<Outcome>(resolve => { resolveDone = resolve; });
  const finish = (result: Outcome) => {
    if (outcome) return;
    outcome = result;
    resolveDone(result);
  };
  const fail = (text: string) => finish({ status: "failed", text: `Subagent failed: ${text}` });
  const abort = () => fail("parent session ended");
  let text = "";
  let stopReason: string | undefined;
  let modelError: string | undefined;
  let prompting = false;
  const worker = new RpcWorker(spec, event => {
    if (outcome) return;
    if (prompting) observe?.(event);
    if (event.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(event.method)) {
      // Don't hang or approve requests that need a user decision.
      fail(`requested interactive input (${event.title ?? event.method})`);
    } else if (prompting && event.type === "message_end" && event.message?.role === "assistant") {
      const message = event.message;
      text = message.content.filter((block: { type: string }) => block.type === "text")
        .map((block: { text: string }) => block.text).join("\n");
      stopReason = message.stopReason;
      modelError = message.errorMessage;
    } else if (prompting && event.type === "agent_settled") {
      if (event.aborted || stopReason === "aborted") fail("worker run was aborted");
      else if (stopReason === "error" || stopReason === "length") fail(modelError || `assistant stopped with ${stopReason}`);
      else if (!text.trim()) fail("worker finished without a final answer");
      else finish({ status: "completed", text });
    }
  }, error => fail(error.message));

  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  else void (async () => {
    await worker.start();
    if (outcome) return;
    prompting = true;
    // A task starting with '/' is still a prompt, not an RPC slash command.
    const reply = await worker.request("prompt", { message: `Delegated task:\n${task}` });
    if (reply?.disposition === "handled") fail("Pi handled the prompt without starting a run");
  })().catch(error => fail(error instanceof Error ? error.message : String(error)));

  const result = await done;
  signal.removeEventListener("abort", abort);
  try { await worker.stop(); }
  catch (error) { return { status: "failed", text: `Subagent cleanup failed: ${String(error)}` }; }
  return result;
}
