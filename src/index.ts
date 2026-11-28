import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { truncateHead, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runSubagent, workerSpec, type Outcome } from "./subagent.ts";

const START = "subagent_start";
const RESULT = "subagent_result";

interface Job {
  controller: AbortController;
  done: Promise<void>;
  outcome?: Outcome;
}

export default function subagentsExtension(pi: ExtensionAPI): void {
  if (process.env.PI_SUBAGENTS_WORKER === "1") return;

  const jobs = new Map<string, Job>();
  let closed = false;

  pi.on("session_shutdown", async () => {
    closed = true;
    const active = [...jobs.values()];
    jobs.clear();
    for (const job of active) job.controller.abort();
    await Promise.all(active.map(job => job.done));
  });

  pi.registerTool({
    name: START,
    label: "Start Subagent",
    description: "Start a generic subagent in the same workspace and return its job ID immediately. It has a fresh conversation, with only the context you put in the task. You can start several subagents in parallel and keep working while they run.",
    promptSnippet: "Delegate a self-contained task to a background subagent",
    promptGuidelines: [
      "Use subagent_start to delegate work and subagent_result to collect it. Subagents share your workspace and can edit files; assign non-overlapping work when running in parallel.",
    ],
    parameters: Type.Object({ task: Type.String({ minLength: 1, description: "A self-contained task including any relevant context" }) }),
    async execute(_id, { task }, signal, _onUpdate, ctx) {
      if (closed || signal?.aborted) throw new Error("Cannot start a subagent after cancellation or session shutdown");
      if (!task.trim()) throw new Error("Subagent task must not be blank");

      const id = randomUUID();
      const tools = pi.getActiveTools().filter(name => name !== START && name !== RESULT);
      const spec = workerSpec(ctx, tools);
      const controller = new AbortController();
      const job: Job = {
        controller,
        done: runSubagent(spec, task, controller.signal).then(outcome => {
          job.outcome = { ...outcome, text: bounded(outcome.text) };
          controller.abort(); // Wake any result calls that are waiting for this job.
        }),
      };
      jobs.set(id, job);
      return { content: [{ type: "text", text: `Started subagent ${id}. Collect it with ${RESULT}.` }], details: { id, status: "running" } };
    },
  });

  pi.registerTool({
    name: RESULT,
    label: "Subagent Result",
    description: "Collect a subagent's final answer or error. Waits up to timeoutSeconds (default 30), then reports whether it is still running. Use 0 to check immediately. Interrupting the wait does not stop the subagent.",
    parameters: Type.Object({
      id: Type.String({ description: "Job ID returned by subagent_start" }),
      timeoutSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 120 })),
    }),
    async execute(_id, { id, timeoutSeconds = 30 }, signal) {
      const job = jobs.get(id);
      if (!job) throw new Error(`Unknown subagent: ${id}`);
      if (!job.outcome && timeoutSeconds > 0) {
        const waitSignal = signal ? AbortSignal.any([signal, job.controller.signal]) : job.controller.signal;
        try { await delay(timeoutSeconds * 1000, undefined, { signal: waitSignal }); }
        catch (error) { if (!waitSignal.aborted) throw error; }
      }
      if (closed || signal?.aborted) throw new Error("Subagent result wait interrupted");
      const outcome = job.outcome;
      return {
        content: [{ type: "text", text: outcome?.text ?? `Subagent ${id} is still running.` }],
        details: { id, status: outcome?.status ?? "running" },
        isError: outcome?.status === "failed",
      };
    },
  });
}

function bounded(text: string): string {
  const safe = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
  const result = truncateHead(safe);
  return result.content + (result.truncated ? "\n[Subagent result truncated.]" : "");
}
