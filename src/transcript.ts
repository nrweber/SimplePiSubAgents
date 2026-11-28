import type { Outcome } from "./subagent.ts";
import type { RecordValue } from "./workers/rpc.ts";

export type TranscriptEntry =
  | { kind: "task" | "assistant" | "notice" | "error"; text: string }
  | { kind: "tool"; name: string; status: "running" | "completed" | "failed" | "interrupted"; args?: string; result?: string };

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

// Retain the displayed conversation, not the RPC records (which repeat content
// in message, turn and run summaries and can contain large binary payloads).
export class Transcript {
  private history: TranscriptEntry[];
  private listeners = new Set<() => void>();
  private assistant?: number;
  private blocks = new Map<number, string>();
  private tools = new Map<string, number>();
  private state: "running" | Outcome["status"] = "running";

  constructor(task: string) {
    this.history = [{ kind: "task", text: task }];
  }

  get entries(): readonly TranscriptEntry[] { return this.history; }
  get status(): typeof this.state { return this.state; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  record(event: RecordValue): void {
    if (this.state !== "running") return;
    switch (event.type) {
      case "message_start":
        if (event.message?.role === "assistant") this.resetAssistant();
        break;
      case "message_update": {
        const update = event.assistantMessageEvent;
        if (!update) break;
        const index = update.contentIndex ?? 0;
        if (update.type === "text_delta" && typeof update.delta === "string") {
          this.blocks.set(index, (this.blocks.get(index) ?? "") + update.delta);
        } else if (update.type === "text_end" && typeof update.content === "string") {
          this.blocks.set(index, update.content);
        } else break;
        this.writeAssistant([...this.blocks].sort(([a], [b]) => a - b).map(([, text]) => text).join("\n"));
        break;
      }
      case "message_end": {
        const message = event.message;
        if (message?.role === "assistant") {
          this.writeAssistant(contentText(message.content));
          this.resetAssistant();
        } else if (message?.role === "custom" && message.display) {
          this.addNotice(contentText(message.content));
        }
        break;
      }
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        this.recordTool(event);
        break;
      case "auto_retry_start":
        this.addNotice(`Retrying (${event.attempt}/${event.maxAttempts}): ${event.errorMessage ?? "provider error"}`);
        break;
      case "extension_error":
        this.addNotice(`Extension error: ${event.error}`);
        break;
    }
  }

  finish(outcome: Outcome): void {
    this.state = outcome.status;
    this.resetAssistant();
    for (const index of this.tools.values()) {
      const entry = this.history[index];
      if (entry.kind === "tool") this.history[index] = { ...entry, status: "interrupted" };
    }
    this.tools.clear();
    if (outcome.status === "failed") this.history.push({ kind: "error", text: outcome.text });
    this.changed();
  }

  private resetAssistant(): void {
    this.assistant = undefined;
    this.blocks.clear();
  }

  private writeAssistant(text: string): void {
    if (this.assistant === undefined && !text) return;
    this.assistant ??= this.history.length;
    this.history[this.assistant] = { kind: "assistant", text };
    this.changed();
  }

  private recordTool(event: RecordValue): void {
    const { toolCallId: id, toolName, type } = event;
    if (typeof id !== "string") return;
    const index = this.tools.get(id) ?? this.history.length;
    const entry = this.history[index];
    const previous = entry?.kind === "tool" ? entry : undefined;
    const tool: ToolEntry = {
      kind: "tool",
      name: typeof toolName === "string" ? toolName : previous?.name ?? "Tool",
      status: type === "tool_execution_end" ? event.isError ? "failed" : "completed" : "running",
      args: event.args === undefined ? previous?.args : JSON.stringify(event.args),
      result: type === "tool_execution_end" ? contentText(event.result?.content)
        : type === "tool_execution_update" ? contentText(event.partialResult?.content) : previous?.result,
    };
    this.history[index] = tool;
    if (type === "tool_execution_end") this.tools.delete(id);
    else this.tools.set(id, index);
    this.changed();
  }

  private addNotice(text: string): void {
    if (!text) return;
    this.history.push({ kind: "notice", text });
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => {
    if (block?.type === "text" && typeof block.text === "string") return [block.text];
    if (block?.type === "image") return [`[Image${typeof block.mimeType === "string" ? `: ${block.mimeType}` : ""}]`];
    return [];
  }).join("\n");
}
