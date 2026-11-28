import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

// A small supervised RPC transport, deliberately independent of Pi's runtime.
// RpcClient currently hides process exits, writes stderr directly to the host
// terminal, and imposes fixed waits. Here command deadlines and job deadlines
// are separate, and every exit rejects outstanding requests immediately.
export type RecordValue = Record<string, any>;
export interface WorkerSpec {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
}

export class RpcWorker {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private sequence = 0;
  private stderr = "";
  private exitError?: Error;
  private stopping?: Promise<void>;
  private closed?: Promise<void>;

  private spec: WorkerSpec;
  private onRecord: (record: RecordValue) => void;
  private onExit: (error: Error) => void;

  constructor(spec: WorkerSpec, onRecord: (record: RecordValue) => void, onExit: (error: Error) => void) {
    this.spec = spec;
    this.onRecord = onRecord;
    this.onExit = onExit;
  }

  async start(): Promise<void> {
    if (this.child) throw new Error("Worker already started");
    const child = spawn(this.spec.command, this.spec.args, {
      cwd: this.spec.cwd,
      env: { ...process.env, ...this.spec.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.child = child;
    this.closed = new Promise(resolve => child.once("close", () => resolve()));
    const stderrDecoder = new StringDecoder("utf8");
    child.stderr.on("data", chunk => {
      this.stderr = (this.stderr + stderrDecoder.write(chunk)).slice(-16_000);
    });
    child.once("error", error => this.fail(new Error(`Cannot start Pi: ${error.message}`)));
    child.once("close", (code, signal) => this.fail(new Error(
      `Pi worker exited (code=${code}, signal=${signal}). ${this.stderr}`,
    )));
    child.stdin.on("error", error => this.fail(new Error(`Pi stdin: ${error.message}`)));

    // Strict LF framing, preserving UTF-8 split across chunks and U+2028/U+2029.
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    child.stdout.on("data", chunk => {
      buffer += decoder.write(chunk);
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        if (Buffer.byteLength(line) > 32 * 1024 * 1024) {
          this.protocolFailure("RPC record exceeded 32 MiB");
          return;
        }
        let record: RecordValue;
        try {
          record = JSON.parse(line);
          if (!record || typeof record.type !== "string") throw new Error("Missing record type");
        } catch {
          this.protocolFailure(`Invalid JSON from Pi: ${line.slice(0, 200)}`);
          return;
        }
        if (record.type === "response") {
          const pending = this.pending.get(record.id);
          if (pending) {
            this.pending.delete(record.id);
            clearTimeout(pending.timer);
            if (record.success) pending.resolve(record.data);
            else pending.reject(new Error(record.error || "Pi rejected command"));
          }
        } else {
          try { this.onRecord(record); }
          catch (error) { this.protocolFailure(`Cannot process Pi event: ${String(error)}`); return; }
        }
      }
      if (Buffer.byteLength(buffer) > 32 * 1024 * 1024) this.protocolFailure("Unterminated RPC record exceeded 32 MiB");
    });
    // get_state doubles as a readiness handshake, not a model-work deadline.
    await this.request("get_state");
  }

  request(type: string, fields: RecordValue = {}): Promise<RecordValue | undefined> {
    const child = this.child;
    if (this.exitError) return Promise.reject(this.exitError);
    if (!child || child.stdin.destroyed || !child.stdin.writable) return Promise.reject(new Error("Pi is not running"));
    const id = `subagents-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Pi did not acknowledge ${type} within ${this.spec.requestTimeoutMs ?? 60_000}ms. ${this.stderr}`));
      }, this.spec.requestTimeoutMs ?? 60_000);
      this.pending.set(id, { resolve, reject, timer });
      // Node's writable queues complete records and preserves ordering under
      // backpressure; there is no unbounded prompt producer in this extension.
      child.stdin.write(JSON.stringify({ ...fields, type, id }) + "\n", error => {
        if (!error) return;
        const pending = this.pending.get(id);
        this.pending.delete(id);
        if (pending) { clearTimeout(pending.timer); pending.reject(error); }
      });
    });
  }

  getStderr(): string { return this.stderr; }

  stop(): Promise<void> {
    return this.stopping ??= this.stopProcess();
  }

  private async stopProcess(): Promise<void> {
    const child = this.child;
    if (!child) return;
    // Abort first so Pi can terminate shell-tool process groups and flush the
    // session. EOF requests orderly shutdown; then escalate if it gets stuck.
    if (!this.exitError && child.stdin.writable && !child.stdin.destroyed) {
      child.stdin.write(JSON.stringify({ type: "clear_queue" }) + "\n");
      child.stdin.write(JSON.stringify({ type: "abort" }) + "\n");
      child.stdin.end();
    }
    if (!await this.waitClosed(2500)) {
      this.kill("SIGTERM");
      if (!await this.waitClosed(1500)) {
        this.kill("SIGKILL");
        await this.waitClosed(1500);
      }
    }
    // Always clear command timers, including when a broken child never closes.
    this.fail(new Error("Pi worker stopped"));
  }

  private waitClosed(ms: number): Promise<boolean> {
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), ms);
      void this.closed?.then(() => { clearTimeout(timer); resolve(true); });
    });
  }

  private kill(signal: NodeJS.Signals): void {
    if (!this.child?.pid) return;
    try {
      if (process.platform !== "win32") process.kill(-this.child.pid, signal);
      else this.child.kill(signal);
    } catch { /* already gone */ }
  }

  private protocolFailure(message: string): void {
    this.fail(new Error(message));
    this.kill("SIGTERM");
  }

  private fail(error: Error): void {
    if (this.exitError) return;
    this.exitError = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onExit(error);
  }
}
