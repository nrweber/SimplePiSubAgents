import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import type { Transcript, TranscriptEntry } from "./transcript.ts";

export async function viewTranscript(ui: ExtensionUIContext, id: string, transcript: Transcript, signal: AbortSignal): Promise<void> {
  let dispose: (() => void) | undefined;
  try {
    await ui.custom<void>((tui, theme, _keys, done) => {
      const close = () => done();
      if (signal.aborted) close();
      else signal.addEventListener("abort", close, { once: true });
      const unsubscribe = signal.aborted ? undefined : transcript.subscribe(() => tui.requestRender());
      dispose = () => {
        signal.removeEventListener("abort", close);
        unsubscribe?.();
      };
      return new TranscriptViewer(id, transcript, theme, () => tui.terminal.rows, () => tui.requestRender(), close, dispose);
    }, { overlay: true, overlayOptions: { width: "94%" } });
  } finally { dispose?.(); }
}

export function taskSummary(task: string): string {
  return truncateToWidth(plainText(task).replace(/\s+/g, " ").trim(), 90);
}

type Style = Pick<Theme, "fg">;
interface Section {
  lines: string[];
  expandable?: boolean;
}
interface Placement extends Section {
  start: number;
  index: number;
}
interface Frame {
  sections: Placement[];
  top: number;
  maxTop: number;
  bodyHeight: number;
  target?: Placement;
}

export class TranscriptViewer implements Component {
  private follow?: boolean;
  private anchor?: { index: number; row: number };
  private selectedTool?: number;
  private expanded = new Set<number>();
  private cache = new WeakMap<TranscriptEntry, { width: number; expanded: boolean; section: Section }>();
  private frame?: Frame;
  private id: string;
  private transcript: Transcript;
  private theme: Style;
  private terminalRows: () => number;
  private requestRender: () => void;
  private close: () => void;
  dispose: () => void;

  constructor(id: string, transcript: Transcript, theme: Style, terminalRows: () => number, requestRender: () => void, close: () => void, dispose: () => void) {
    this.id = id;
    this.transcript = transcript;
    this.theme = theme;
    this.terminalRows = terminalRows;
    this.requestRender = requestRender;
    this.close = close;
    this.dispose = dispose;
  }

  invalidate(): void { this.cache = new WeakMap(); }

  render(width: number): string[] {
    const height = Math.max(1, this.terminalRows() - 2);
    const chrome = Math.min(3, height - 1);
    const bodyHeight = height - chrome;
    const gutter = width > 2 ? 2 : 0;
    const bodyWidth = Math.max(1, width - gutter);
    let total = 0;
    const sections = this.transcript.entries.map((entry, index) => {
      const section = this.section(entry, bodyWidth, this.expanded.has(index));
      const start = total;
      total += section.lines.length;
      return { ...section, index, start };
    });
    const maxTop = Math.max(0, total - bodyHeight);
    this.follow ??= maxTop === 0 && this.transcript.status === "running";
    const anchor = this.anchor;
    const pinned = anchor && sections[anchor.index];
    const pinnedRow = pinned ? pinned.start + Math.min(anchor.row, pinned.lines.length - 1) : 0;
    const top = this.follow ? maxTop : Math.min(maxTop, pinnedRow);
    const bottom = Math.min(total, top + bodyHeight);
    const visible = sections.filter(section => section.start < bottom && section.start + section.lines.length > top);
    const target = visible.find(section => section.expandable && section.index === this.selectedTool)
      ?? visible.find(section => section.expandable);
    this.frame = { sections, top, maxTop, bodyHeight, target };

    // Pi resets styling before compositing the overlay. Pad with plain spaces
    // so the viewer uses the terminal background and masks the chat beneath it.
    const panel = (line: string) => truncateToWidth(line, width, "…", true);
    const lines: string[] = [];
    const status = this.transcript.status;
    if (chrome) lines.push(panel(this.theme.fg("accent", ` Subagent ${this.id.slice(0, 8)}`) + " · " + this.theme.fg(statusColor(status), status)));
    let rendered = 0;
    for (const section of visible) {
      const end = Math.min(section.lines.length, bottom - section.start);
      for (let row = Math.max(0, top - section.start); row < end; row++) {
        const marker = section === target && (row === 0 || section.start + row === top);
        lines.push(panel((gutter ? marker ? this.theme.fg("accent", "› ") : "  " : "") + section.lines[row]));
        rendered++;
      }
    }
    while (rendered++ < bodyHeight) lines.push(panel(""));
    if (chrome >= 2) {
      const position = `${top + 1}–${bottom} of ${total} lines`;
      const mode = status === "running" ? this.follow ? " · Following" : " · Paused" : "";
      lines.push(panel(this.theme.fg("muted", ` ${position}${mode}`)));
    }
    if (chrome >= 3) lines.push(panel(this.theme.fg("muted", " Esc close · Enter expand/collapse · Tab next tool · ↑↓ PgUp/PgDn scroll · Home start · End follow")));
    return lines;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) { this.close(); return; }
    const frame = this.frame;
    if (!frame) return;
    if (matchesKey(data, "end")) {
      this.follow = true;
      this.selectedTool = undefined;
    } else if (matchesKey(data, "return") && frame.target) {
      const { index } = frame.target;
      if (this.expanded.has(index)) this.expanded.delete(index);
      else this.expanded.add(index);
      this.selectTool(index);
    } else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      const tools = frame.sections.filter(section => section.expandable);
      if (!tools.length) return;
      const reverse = matchesKey(data, "shift+tab");
      const target = frame.target;
      const next = reverse
        ? tools.findLast(tool => target ? tool.index < target.index : tool.start < frame.top) ?? tools.at(-1)!
        : tools.find(tool => target ? tool.index > target.index : tool.start >= frame.top) ?? tools[0];
      this.selectTool(next.index);
    } else {
      const page = Math.max(1, frame.bodyHeight - 1);
      const top = matchesKey(data, "home") ? 0
        : matchesKey(data, "up") ? frame.top - 1
        : matchesKey(data, "down") ? frame.top + 1
        : matchesKey(data, "pageUp") ? frame.top - page
        : matchesKey(data, "pageDown") ? frame.top + page : undefined;
      if (top === undefined) return;
      this.selectedTool = undefined;
      this.pauseAt(top);
    }
    this.requestRender();
  }

  private selectTool(index: number): void {
    this.selectedTool = index;
    this.follow = false;
    this.anchor = { index, row: 0 };
  }

  private pauseAt(row: number): void {
    const frame = this.frame!;
    // Pin to a transcript section so changing output above the viewport cannot
    // shift the user's reading position while follow mode is paused.
    const top = Math.max(0, Math.min(frame.maxTop, row));
    const section = frame.sections.findLast(item => item.start <= top)!;
    this.follow = false;
    this.anchor = { index: section.index, row: top - section.start };
  }

  private section(entry: TranscriptEntry, width: number, expanded: boolean): Section {
    const cached = this.cache.get(entry);
    if (cached?.width === width && cached.expanded === expanded) return cached.section;
    const section = this.layout(entry, width, expanded);
    this.cache.set(entry, { width, expanded, section });
    return section;
  }

  private layout(entry: TranscriptEntry, width: number, expanded: boolean): Section {
    const theme = this.theme;
    if (entry.kind !== "tool") {
      const title = entry.kind === "assistant" ? "Assistant" : entry.kind === "task" ? "Delegated task" : undefined;
      const body = wrap(entry.text, width).map(line => theme.fg(entry.kind === "error" ? "error" : entry.kind === "notice" ? "muted" : "text", line));
      return { lines: [...(title ? [theme.fg("accent", title)] : []), ...body, ""] };
    }
    const details: string[] = [];
    let expandable = false;
    const detail = (label: string, value: string | undefined) => {
      if (!value) return;
      const text = `${label}: ${value}`;
      const short = text.length <= 400 ? wrap(text, width) : undefined;
      if (!short || short.length > 4) {
        expandable = true;
        if (!expanded) { details.push(theme.fg("muted", `${label} [collapsed]`)); return; }
      }
      for (const line of short ?? wrap(text, width)) details.push(theme.fg("toolOutput", line));
    };
    detail("Args", entry.args);
    detail(entry.status === "running" || entry.status === "interrupted" ? "Partial result" : "Result", entry.result);
    const name = truncateToWidth(plainText(entry.name).replaceAll("\n", " "), Math.max(1, width - entry.status.length - 3));
    const title = theme.fg("toolTitle", name) + " · " + theme.fg(statusColor(entry.status), entry.status);
    return { lines: [title, ...details, ""], expandable };
  }
}

function statusColor(status: Transcript["status"] | "interrupted") {
  return status === "failed" ? "error" : status === "completed" ? "success" : "warning";
}

function plainText(text: string): string {
  return stripTerminalSequences(text).replace(/\r\n?|[\u2028\u2029]/g, "\n").replaceAll("\t", "    ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
}

function wrap(text: string, width: number): string[] {
  return wrapTextWithAnsi(plainText(text), width).map(line => visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line);
}
