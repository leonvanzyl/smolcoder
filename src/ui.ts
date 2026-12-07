// Terminal UI: one readline interface for everything (prompt, pickers,
// approval), a spinner for the silent gap before the first streamed token,
// and small helpers for status lines. No dependencies.

import * as readline from "readline";
import { UserInput } from "./attachments";
import { Plan } from "./plan";
import { c, fmtDuration } from "./util";

/** What the agent loop needs from a UI — implemented by the plain UI (used in
 * -p / non-TTY mode) and by the interactive Tui. */
/** A secret prompt (an API key) is masked while typed and never echoed. */
export interface PromptOptions {
  secret?: boolean;
}

export interface AgentUI {
  /** Discard an interrupted streamed response before a safe retry. */
  resetResponse?(): void;
  token(text: string): void;
  thinking(text: string): void;
  toolCall(name: string, args: Record<string, any>): void;
  /** `outcome` is UI-only metadata (timing, diff); it never enters the model's context. */
  toolResult(result: string, outcome?: ToolOutcome): void;
  /** While the model streams a tool call's arguments (e.g. a long write_file),
   * the provider reports how many argument characters have arrived so far. */
  toolArgsProgress?(name: string, chars: number): void;
  println(s?: string): void;
  status(s: string): void;
  warn(s: string): void;
  error(s: string): void;
  startSpinner(label: string): void;
  stopSpinner(): void;
  /** Ask the user to approve a command; `reason` says why it was not auto-run. */
  confirmCommand(command: string, reason?: string): Promise<"yes" | "no" | "always">;
  /** Called when a user turn finishes normally, with a short summary label. */
  turnEnd(label: string): void;
  /** Called whenever the agent changes its plan — render the checklist. */
  planUpdated(plan: Plan): void;
}

/** UI-only details about a finished tool call. Never sent to the model. */
export interface ToolOutcome {
  ok: boolean;
  /** Absent when it is not known (a replayed saved transcript). */
  durationMs?: number;
  /** edit_file: the replaced snippet and its replacement. write_file: before
   * is the previous file content ("" for a new file), after the new content. */
  diff?: { path: string; before: string; after: string };
}

export interface SlashCommand {
  name: string;
  desc: string;
  /** Extra words the fuzzy matcher searches (not shown). */
  aliases?: string[];
  /** Palette / help grouping, e.g. "Session", "Model", "Settings". */
  group?: string;
  /** Shortcut shown next to the command, e.g. "shift+tab". Display only. */
  key?: string;
  /** When present the command takes an argument: choosing it inserts
   * "/name " and the menu then offers these values. */
  args?: () => SelectOption[] | Promise<SelectOption[]>;
}

export interface SelectOption {
  label: string;
  hint?: string;
  current?: boolean;
  /** Section header the row is listed under (rows with the same group are
   * kept together, headers drawn in order of first appearance). */
  group?: string;
  /** Extra text the fuzzy filter searches. */
  keywords?: string;
  /** Shown as ★ when true. */
  starred?: boolean;
}

export interface SelectOpts {
  /** When set, the picker offers a "star" action (TUI: ctrl+f, web: star
   * button) on the highlighted row. It returns the refreshed option list. */
  onStar?: (index: number) => SelectOption[];
}

/** What a settings command (/mode, /effort, /models) talks to. It runs beside
 * the input loop, even mid-turn: its pickers must not take the place of the
 * turn's own questions, and while a turn runs its lines are notices rather
 * than transcript lines. */
export interface SideUI {
  select(title: string, options: SelectOption[], opts?: SelectOpts): Promise<number | null>;
  prompt(title: string, placeholder?: string, opts?: PromptOptions): Promise<string | null>;
  println(s?: string): void;
  status(s: string): void;
  warn(s: string): void;
  error(s: string): void;
  startSpinner(label: string): void;
  stopSpinner(): void;
  refresh(): void;
  /** A newer settings command took over: an open picker answers null, and so
   * does every later one. */
  cancel?(): void;
}

/** The full surface the interactive session loop drives — implemented by the
 * terminal Tui and by the WebUI (--web). */
export interface SessionUI extends AgentUI {
  slashCommands: SlashCommand[];
  getStatus: () => string;
  hintLeft: string;
  onModeCycle: (() => void) | null;
  onCancel: (() => void) | null;
  onExit: (() => void) | null;
  /** Set by the session: run a settings command (/mode, /effort, /models) at
   * once, beside the input loop and any running turn — never queued, never a
   * turn. False when `line` is not one. */
  onSideCommand?: ((line: string) => boolean) | null;
  /** The UI a settings command talks to (`name`: mode, effort or models).
   * Without it, the session uses this UI itself. */
  sideUI?(name: string): SideUI;
  start(): void;
  close(): void;
  /** The next user turn: plain text, or text plus attachments from the web UI. */
  readInput(): Promise<string | UserInput>;
  select(title: string, options: SelectOption[], opts?: SelectOpts): Promise<number | null>;
  /** Ask for one line of text (an address, a name, a key); null when cancelled. */
  prompt(title: string, placeholder?: string, opts?: PromptOptions): Promise<string | null>;
  refresh(): void;
  /** An undoable turn starts now (the web UI marks where its events begin). */
  turnStarted?(): void;
  /** /undo took the last turn back (the web UI drops its events). */
  turnUndone?(): void;
}

/** Shared checklist renderer: ✔ done (dim) · ▶ current (cyan) · ○ pending. */
export function renderPlan(plan: Plan, indent = "  "): string {
  const cur = plan.currentIndex;
  const header = `${indent}${c.bold("Plan")} ${c.dim(`${plan.doneCount}/${plan.steps.length}`)}`;
  const rows = plan.steps.map((s, i) => {
    if (s.done) return `${indent}${c.dim("✔ " + s.text)}`;
    if (i === cur) return `${indent}${c.cyan("▶ " + s.text)}`;
    return `${indent}${c.gray("○ " + s.text)}`;
  });
  return [header, ...rows].join("\n");
}

export class UI implements AgentUI {
  private rl: readline.Interface;
  private spinnerTimer: NodeJS.Timeout | null = null;
  private spinnerActive = false;
  private atLineStart = true;
  onInterrupt: (() => void) | null = null;

  constructor() {
    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      historySize: 100,
    });
    this.rl.on("SIGINT", () => {
      if (this.onInterrupt) {
        this.onInterrupt();
      } else {
        this.println("");
        process.exit(0);
      }
    });
  }

  ask(prompt: string): Promise<string> {
    return new Promise((resolve) => this.rl.question(prompt, (a) => resolve(a)));
  }

  /** y / n / a(lways allow this program for the session) */
  async confirmCommand(command: string, reason?: string): Promise<"yes" | "no" | "always"> {
    this.stopSpinner();
    const answer = await this.ask(
      `${c.yellow("run?")} ${c.bold(command)}\n` +
        (reason ? `  ${c.dim(reason)}\n` : "") +
        `  ${c.dim("[y]es / [n]o / [a]lways allow this program this session:")} `
    );
    const ch = answer.trim().toLowerCase();
    if (ch === "a" || ch === "always") return "always";
    if (ch === "y" || ch === "yes" || ch === "") return "yes";
    return "no";
  }

  startSpinner(label: string): void {
    if (!process.stdout.isTTY) {
      // Headless liveness heartbeat: a working local model can generate for
      // minutes with nothing visible — tick on stderr so a log-follower can
      // tell "working" from "hung".
      this.stopSpinner();
      const started = Date.now();
      this.spinnerTimer = setInterval(() => {
        const secs = Math.round((Date.now() - started) / 1000);
        process.stderr.write(c.gray(`· ${label}… ${secs}s\n`));
      }, 15000);
      return;
    }
    this.stopSpinner();
    // Old Windows consoles (no Windows Terminal, no VS Code) lack braille glyphs.
    const ascii = process.platform === "win32" && !process.env.WT_SESSION && !process.env.TERM_PROGRAM;
    const frames = ascii ? ["|", "/", "-", "\\"] : ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    let i = 0;
    const started = Date.now();
    this.spinnerActive = true;
    this.spinnerTimer = setInterval(() => {
      const secs = Math.floor((Date.now() - started) / 1000);
      // Clipped to the terminal width, so a narrow pane never wraps it.
      const room = Math.max(4, (process.stdout.columns || 80) - 3);
      let text = label + (secs > 2 ? ` ${secs}s` : "");
      if (text.length > room) text = text.slice(0, room - 1) + "…";
      process.stdout.write(`\r\x1b[2K${c.cyan(frames[i++ % frames.length])} ${c.dim(text)}`);
    }, 100);
  }

  stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    if (this.spinnerActive) {
      process.stdout.write("\r\x1b[2K");
      this.spinnerActive = false;
    }
  }

  private ensureLine(): void {
    if (!this.atLineStart) {
      process.stdout.write("\n");
      this.atLineStart = true;
    }
  }

  /** Meta output (tool lines, status, warnings) goes to stderr so headless
   * consumers get a clean stdout with just the model's answer. */
  private meta(s: string): void {
    this.stopSpinner();
    this.ensureLine();
    process.stderr.write(s + "\n");
  }

  /** Streamed model text goes straight to stdout. */
  token(text: string): void {
    this.stopSpinner();
    process.stdout.write(text);
    this.atLineStart = text.endsWith("\n");
  }

  /** Headless mode: reasoning noise is suppressed — automations want the answer. */
  thinking(_text: string): void {}

  private toolStart = 0;

  toolCall(name: string, args: Record<string, any>): void {
    const summary = summarizeArgs(name, args);
    this.toolStart = Date.now();
    this.meta(`${c.cyan("→")} ${c.bold(name)} ${c.dim(summary)}`);
  }

  toolResult(result: string, outcome?: ToolOutcome): void {
    const firstLine = result.split("\n")[0] ?? "";
    const isError = outcome ? !outcome.ok : firstLine.startsWith("Error");
    const lines = result.split("\n").length;
    const ms = outcome ? outcome.durationMs : this.toolStart ? Date.now() - this.toolStart : undefined;
    this.toolStart = 0;
    const took = ms === undefined ? "" : c.dim(` · ${fmtDuration(Math.round(ms))}`);
    const label = isError
      ? c.red(firstLine.slice(0, 120))
      : c.dim(firstLine.slice(0, 100) + (lines > 1 ? ` (+${lines - 1} lines)` : ""));
    this.meta(`  ${isError ? c.red("✗") : c.green("✓")} ${label}${took}`);
  }

  println(s = ""): void {
    this.stopSpinner();
    this.ensureLine();
    process.stdout.write(s + "\n");
    this.atLineStart = true;
  }

  status(s: string): void {
    this.meta(c.gray(s));
  }

  turnEnd(label: string): void {
    this.meta(c.dim(`■ ${label}`));
  }

  planUpdated(plan: Plan): void {
    this.meta(renderPlan(plan));
  }

  warn(s: string): void {
    this.meta(c.yellow(s));
  }

  error(s: string): void {
    this.meta(c.red(s));
  }

  close(): void {
    this.stopSpinner();
    this.rl.close();
  }
}

export function summarizeArgs(name: string, args: Record<string, any>): string {
  try {
    // Unparseable (usually cut-off) arguments: show what arrived, not "undefined".
    if (args && typeof args.__raw === "string") {
      return `(arguments could not be parsed: ${args.__raw.replace(/\s+/g, " ")}…)`;
    }
    switch (name) {
      case "read_file":
        return String(args.path ?? "") + (args.offset ? ` from line ${args.offset}` : "");
      case "write_file":
        return `${args.path} (${String(args.content ?? "").split("\n").length} lines)`;
      case "edit_file":
        return String(args.path ?? "");
      case "list_files":
        return String(args.path ?? ".");
      case "search":
        return `"${args.pattern}"${args.path ? ` in ${args.path}` : ""}`;
      case "run_command":
        return String(args.command ?? "");
      case "task":
        return [args.action, args.command ?? args.task_id ?? ""].filter(Boolean).join(" ");
      case "plan": {
        if (args.action === "set")
          return `set (${String(args.steps ?? "").split("\n").filter(Boolean).length} steps)`;
        if (args.action === "done") return `done${args.step ? " " + args.step : ""}`;
        if (args.action === "add") return `add: ${String(args.text ?? "").slice(0, 60)}`;
        return String(args.action ?? "");
      }
      default:
        return JSON.stringify(args).slice(0, 80);
    }
  } catch {
    return "";
  }
}
