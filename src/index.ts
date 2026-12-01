import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ThemeBg,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { colorToRgb } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const paneScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "pane.sh");
const OUTPUT_LIMIT = 50_000;
const TOOL_OUTPUT_LIMIT = 4_000;
const TOOL_OUTPUT_LINES = 40;
const THINKING_DISPLAY_LIMIT = 12_000;
const MAX_RPC_RECORD_BYTES = 16 * 1024 * 1024;
const MAX_VISIBLE_AGENTS = 10;
const MIN_PANE_ROWS = 10;
const SETTLED_PANE_HOLD_MS = 5_000;
type Status = "queued" | "starting" | "running" | "idle" | "stopping" | "stopped" | "failed";
type Pane = { kind: "kitty" | "tmux"; id: string };
type Job = { task: string; role?: string; cwd?: string; model?: string; thinking?: string };
type QueuedRun = { message: string; delivery: "auto" | "steer" | "follow_up"; initial: boolean };
type JsonRecord = Record<string, unknown>;
type KittyWindow = { id: unknown; lines?: unknown; columns?: unknown };
type KittyTab = { id: unknown; layout?: unknown; windows?: KittyWindow[] };
type KittyOsWindow = { tabs?: KittyTab[] };
type Agent = {
  id: string;
  role?: string | undefined;
  task: string;
  cwd: string;
  model?: string | undefined;
  thinking: string;
  uiTheme: Theme;
  displayWidth: number;
  process?: ChildProcessWithoutNullStreams;
  pane?: Pane | undefined;
  paneError?: string | undefined;
  logDir: string;
  logFile: string;
  status: Status;
  lastText: string;
  streamText: string;
  stderr: string;
  error?: string;
  lineBuffer: string;
  discardingRecord: boolean;
  displayBlocks: Map<number, { kind: "text" | "thinking"; written: number; truncated: boolean }>;
  queuedRun?: QueuedRun | undefined;
  interactive: boolean;
  onUpdate?: ((text: string) => void) | undefined;
  requestCounter: number;
  runSequence: number;
  pending: Map<
    string,
    {
      resolve: (response: JsonRecord) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  settleWaiters: Set<() => void>;
  exitWaiters: Set<() => void>;
  closed: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  cleanupTimer?: ReturnType<typeof setTimeout> | undefined;
};

const agents = new Map<string, Agent>();
const runQueue: string[] = [];
const previousKittyLayouts = new Map<string, string>();
let shuttingDown = false;
let queuePump: Promise<void> | undefined;
let queuePumpRequested = false;
let queueTimer: ReturnType<typeof setTimeout> | undefined;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}
function asRecord(value: unknown): JsonRecord | undefined {
  return isRecord(value) ? value : undefined;
}
function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
function commandExists(command: string): boolean {
  return spawnSync("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "sh", command]).status === 0;
}
function piChildCommand(args: string[]): { command: string; args: string[] } {
  const override = process.env.PANEOPTICON_EXECUTABLE;
  if (override) return { command: override, args };
  const entryPoint = process.argv[1];
  if (entryPoint && existsSync(entryPoint))
    return { command: process.execPath, args: [path.resolve(entryPoint), ...args] };
  return { command: "pi", args };
}
type KittyContext = {
  windowId: string;
  tabId: string;
  layout: string;
  lines: number;
  columns: number;
  capacity: number;
};
function kittyContext(): KittyContext | undefined {
  const windowId = process.env.KITTY_WINDOW_ID;
  if (!windowId || !/^\d+$/.test(windowId) || !commandExists("kitty")) return undefined;
  const result = spawnSync("kitty", ["@", "ls"], { encoding: "utf8", timeout: 5000 });
  if (result.status !== 0) return undefined;
  try {
    const osWindows: KittyOsWindow[] = JSON.parse(result.stdout);
    for (const osWindow of osWindows)
      for (const tab of osWindow.tabs ?? []) {
        const parent = (tab.windows ?? []).find((window) => String(window.id) === windowId);
        if (parent)
          return {
            windowId,
            tabId: String(tab.id),
            layout: String(tab.layout || "tall"),
            lines: Number(parent.lines) || MIN_PANE_ROWS,
            columns: Number(parent.columns) || 80,
            capacity: Math.min(
              MAX_VISIBLE_AGENTS,
              Math.max(
                1,
                Math.floor(((Number(parent.lines) || MIN_PANE_ROWS) + 1) / (MIN_PANE_ROWS + 1)),
              ),
            ),
          };
      }
  } catch {}
  return undefined;
}
function ensureKittyLayout(context: KittyContext): string | undefined {
  if (!previousKittyLayouts.has(context.tabId))
    previousKittyLayouts.set(context.tabId, context.layout);
  const result = spawnSync(
    "kitty",
    ["@", "goto-layout", "--match", `id:${context.tabId}`, "tall:bias=60;full_size=1"],
    { encoding: "utf8", timeout: 5000 },
  );
  return result.status === 0
    ? undefined
    : (result.stderr || result.error?.message || `exit ${result.status}`).trim();
}
function restoreKittyLayout(): void {
  for (const [tabId, layout] of previousKittyLayouts) {
    spawnSync("kitty", ["@", "goto-layout", "--match", `id:${tabId}`, layout], {
      encoding: "utf8",
      timeout: 5000,
    });
  }
  previousKittyLayouts.clear();
}
function openPane(
  log: string,
  title: string,
  context?: KittyContext,
): { pane?: Pane; error?: string } {
  if (process.env.KITTY_WINDOW_ID) {
    if (!commandExists("kitty"))
      return { error: "KITTY_WINDOW_ID is set but the kitty command is unavailable" };
    const windowId = process.env.KITTY_WINDOW_ID;
    if (!/^\d+$/.test(windowId)) return { error: `Invalid KITTY_WINDOW_ID: ${windowId}` };
    if (!context) return { error: `Kitty window ${windowId} is unavailable` };
    const layoutError = ensureKittyLayout(context);
    if (layoutError) return { error: `Kitty layout failed: ${layoutError}` };
    const result = spawnSync(
      "kitty",
      [
        "@",
        "launch",
        "--match",
        `window_id:${windowId}`,
        "--next-to",
        `id:${windowId}`,
        "--keep-focus",
        "--title",
        title,
        "--",
        "bash",
        paneScript,
        log,
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    const paneId = result.stdout.trim();
    if (result.status === 0 && /^\d+$/.test(paneId)) return { pane: { kind: "kitty", id: paneId } };
    return {
      error: `Kitty pane launch failed: ${(result.stderr || result.error?.message || `exit ${result.status}`).trim()}`,
    };
  }
  if (process.env.TMUX && process.env.TMUX_PANE) {
    if (!commandExists("tmux")) return { error: "TMUX is set but the tmux command is unavailable" };
    const command = `bash ${quote(paneScript)} ${quote(log)}`;
    const result = spawnSync(
      "tmux",
      ["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", process.env.TMUX_PANE, command],
      { encoding: "utf8", timeout: 5000 },
    );
    if (result.status === 0 && /^%\d+$/.test(result.stdout.trim()))
      return { pane: { kind: "tmux", id: result.stdout.trim() } };
    return {
      error: `tmux pane launch failed: ${(result.stderr || result.error?.message || `exit ${result.status}`).trim()}`,
    };
  }
  return {};
}
function closePane(pane: Pane | undefined): void {
  if (!pane) return;
  if (pane.kind === "kitty")
    spawnSync("kitty", ["@", "close-window", "--match", `id:${pane.id}`], {
      encoding: "utf8",
      timeout: 5000,
    });
  else spawnSync("tmux", ["kill-pane", "-t", pane.id], { encoding: "utf8", timeout: 5000 });
}
function paneColumns(pane: Pane | undefined): number | undefined {
  if (!pane) return undefined;
  if (pane.kind === "tmux") {
    const result = spawnSync("tmux", ["display-message", "-p", "-t", pane.id, "#{pane_width}"], {
      encoding: "utf8",
      timeout: 5000,
    });
    const columns = Number(result.stdout.trim());
    return result.status === 0 && Number.isFinite(columns) && columns > 0 ? columns : undefined;
  }
  const result = spawnSync("kitty", ["@", "ls"], { encoding: "utf8", timeout: 5000 });
  if (result.status !== 0) return undefined;
  try {
    const osWindows: KittyOsWindow[] = JSON.parse(result.stdout);
    for (const osWindow of osWindows)
      for (const tab of osWindow.tabs ?? []) {
        const window = (tab.windows ?? []).find((candidate) => String(candidate.id) === pane.id);
        const columns = Number(window?.columns);
        if (Number.isFinite(columns) && columns > 0) return columns;
      }
  } catch {}
  return undefined;
}
function refreshDisplayWidth(agent: Agent): void {
  const columns = paneColumns(agent.pane);
  if (columns) agent.displayWidth = Math.max(32, columns);
}
function appendLog(agent: Agent, text: string): void {
  try {
    appendFileSync(agent.logFile, text);
  } catch {}
}
function readableBadge(
  uiTheme: Theme,
  background: ThemeBg,
  preferred: ThemeColor,
  text: string,
): string {
  const luminance = (color: { r: number; g: number; b: number }) => {
    const channel = (value: number) => {
      const normalized = value / 255;
      return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
  };
  try {
    const backgroundLuminance = luminance(colorToRgb(uiTheme.colors[background]));
    const candidates: ThemeColor[] = [
      preferred,
      "text",
      "customMessageText",
      "customMessageLabel",
      "toolTitle",
      "success",
      "error",
      "warning",
    ];
    let best: { token: ThemeColor; contrast: number } | undefined;
    for (const token of [...new Set(candidates)]) {
      const foregroundLuminance = luminance(colorToRgb(uiTheme.colors[token]));
      const contrast =
        (Math.max(backgroundLuminance, foregroundLuminance) + 0.05) /
        (Math.min(backgroundLuminance, foregroundLuminance) + 0.05);
      if (!best || contrast > best.contrast) best = { token, contrast };
    }
    if (best && best.contrast >= 4.5)
      return uiTheme.bg(background, uiTheme.fg(best.token, uiTheme.bold(text)));
  } catch {}
  return uiTheme.fg("text", uiTheme.bold(text));
}
function truncateDisplay(
  uiTheme: Theme,
  text: string,
  maxChars = TOOL_OUTPUT_LIMIT,
  maxLines = TOOL_OUTPUT_LINES,
): string {
  const lines = text.split("\n");
  let value = lines.slice(0, maxLines).join("\n");
  let omitted = lines.length > maxLines;
  if (value.length > maxChars) {
    value = value.slice(0, maxChars);
    omitted = true;
  }
  return omitted ? `${value}\n${uiTheme.fg("dim", "… output truncated")}` : value;
}
function wrapBoxText(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const sourceLine of text.split("\n")) {
    if (!sourceLine) {
      lines.push("");
      continue;
    }
    let remaining = sourceLine;
    while (remaining.length > width) {
      let splitAt = remaining.lastIndexOf(" ", width);
      if (splitAt <= 0) splitAt = width;
      lines.push(remaining.slice(0, splitAt));
      remaining = remaining.slice(splitAt);
      if (remaining.startsWith(" ")) remaining = remaining.slice(1);
    }
    lines.push(remaining);
  }
  return lines;
}
function logHeader(agent: Agent, message: string): void {
  const uiTheme = agent.uiTheme;
  const width = Math.max(28, agent.displayWidth - 2);
  const fit = (text: string) => (text.length <= width - 2 ? text : `${text.slice(0, width - 3)}…`);
  const title = fit(`dispatch ${agent.id}${agent.role ? ` · ${agent.role}` : ""}`);
  const settings = fit(`${agent.model ?? "unresolved model"} · ${agent.thinking}`);
  const border = (text: string) => uiTheme.fg("borderAccent", text);
  const row = (text: string, styled: string) =>
    `${border("│")} ${styled}${" ".repeat(width - text.length - 1)}${border("│")}`;
  const promptRows = wrapBoxText(message, width - 2)
    .map((line) => row(line, uiTheme.fg("text", line)))
    .join("\n");
  const titleStyle = readableBadge(uiTheme, "customMessageBg", "customMessageLabel", title);
  appendLog(
    agent,
    `${border(`╭${"─".repeat(width)}╮`)}\n${row(title, titleStyle)}\n${row(settings, uiTheme.fg("dim", settings))}\n${promptRows}\n${border(`╰${"─".repeat(width)}╯`)}\n\n`,
  );
}
function logFooter(agent: Agent): void {
  refreshDisplayWidth(agent);
  const uiTheme = agent.uiTheme;
  const width = Math.max(28, agent.displayWidth - 2);
  const contentWidth = width - 2;
  const conclusion = wrapBoxText(
    agent.lastText || agent.error || "No final response.",
    contentWidth,
  );
  const statusText = " Complete · closes in 5s";
  const border = (value: string) => uiTheme.fg("borderMuted", value);
  const label = readableBadge(uiTheme, "toolSuccessBg", "toolTitle", " Complete ");
  const statusRow = `${border("│")}${label}${uiTheme.fg("dim", "· closes in 5s")}${" ".repeat(width - statusText.length)}${border("│")}`;
  const conclusionRows = conclusion
    .map(
      (line) =>
        `${border("│")} ${uiTheme.fg("text", line)}${" ".repeat(contentWidth - line.length + 1)}${border("│")}`,
    )
    .join("\n");
  appendLog(
    agent,
    `\n\n${border(`╭${"─".repeat(width)}╮`)}\n${statusRow}\n${conclusionRows}\n${border(`╰${"─".repeat(width)}╯`)}\n`,
  );
}
function appendStreamDelta(agent: Agent, event: JsonRecord): void {
  const kind = event.type === "thinking_delta" ? "thinking" : "text";
  const index = Number(event.contentIndex) || 0;
  const block = agent.displayBlocks.get(index) ?? { kind, written: 0, truncated: false };
  if (block.truncated) return;
  const limit = kind === "thinking" ? THINKING_DISPLAY_LIMIT : OUTPUT_LIMIT;
  const remaining = limit - block.written;
  if (remaining <= 0) {
    appendLog(agent, `\n${agent.uiTheme.fg("dim", `… ${kind} truncated`)}\n`);
    block.truncated = true;
  } else {
    const delta = String(event.delta ?? "");
    const visible = delta.slice(0, remaining);
    appendLog(
      agent,
      kind === "thinking"
        ? agent.uiTheme.fg("thinkingText", agent.uiTheme.italic(visible))
        : agent.uiTheme.fg("text", visible),
    );
    block.written += visible.length;
    if (visible.length < delta.length) {
      appendLog(agent, `\n${agent.uiTheme.fg("dim", `… ${kind} truncated`)}\n`);
      block.truncated = true;
    }
  }
  agent.displayBlocks.set(index, block);
}
function textOf(message: unknown): string {
  const content = asRecord(message)?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .filter((part: unknown): part is JsonRecord => isRecord(part) && part.type === "text")
      .map((part) => part.text ?? "")
      .join("\n");
  return "";
}
function settleWaiters(agent: Agent): void {
  for (const resolve of agent.settleWaiters) resolve();
  agent.settleWaiters.clear();
}
function resolveExitWaiters(agent: Agent): void {
  for (const resolve of agent.exitWaiters) resolve();
  agent.exitWaiters.clear();
}
function releasePane(agent: Agent): void {
  if (agent.cleanupTimer) clearTimeout(agent.cleanupTimer);
  agent.cleanupTimer = undefined;
  closePane(agent.pane);
  agent.pane = undefined;
}
function holdSettledPane(agent: Agent): void {
  if (!agent.pane) {
    scheduleQueuePump();
    return;
  }
  if (agent.cleanupTimer) clearTimeout(agent.cleanupTimer);
  agent.cleanupTimer = setTimeout(() => {
    agent.cleanupTimer = undefined;
    closePane(agent.pane);
    agent.pane = undefined;
    scheduleQueuePump();
  }, SETTLED_PANE_HOLD_MS);
}
function finishAgentFiles(agent: Agent): void {
  releasePane(agent);
  rmSync(agent.logDir, { recursive: true, force: true });
}
function respond(
  result: string,
  details: Record<string, unknown> = {},
  isError = false,
): AgentToolResult<Record<string, unknown>> {
  return {
    content: [{ type: "text", text: result }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}
function statusOf(agent: Agent): Status {
  return agent.status;
}

function describeAgent(agent: Agent, includeOutput = true): Record<string, unknown> {
  return {
    id: agent.id,
    role: agent.role,
    status: agent.status,
    task: agent.task,
    cwd: agent.cwd,
    model: agent.model ?? "automatic",
    thinking: agent.thinking,
    ...(agent.lastText ? { lastMessage: agent.lastText } : {}),
    ...(agent.error ? { error: agent.error } : {}),
    ...(agent.paneError ? { pane: agent.paneError } : agent.pane ? { pane: agent.pane.kind } : {}),
    ...(includeOutput ? {} : { lastMessage: undefined }),
  };
}
function request(
  agent: Agent,
  command: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<JsonRecord> {
  const process = agent.process;
  if (agent.closed || !process?.stdin.writable)
    return Promise.reject(new Error(`Agent ${agent.id} is not running`));
  const id = `${agent.id}-${++agent.requestCounter}`;
  const record = { ...command, id };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      agent.pending.delete(id);
      reject(
        new Error(`Timed out waiting for ${String(command.type)} response from agent ${agent.id}`),
      );
    }, timeoutMs);
    agent.pending.set(id, { resolve, reject, timer });
    try {
      process.stdin.write(`${JSON.stringify(record)}\n`);
    } catch (error) {
      clearTimeout(timer);
      agent.pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
function failPending(agent: Agent, error: Error): void {
  for (const pending of agent.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  agent.pending.clear();
}
function handleRecord(agent: Agent, record: unknown): void {
  if (!isRecord(record)) return;
  const recordId = record.id;
  if (record.type === "response" && typeof recordId === "string") {
    const pending = agent.pending.get(recordId);
    if (pending) {
      agent.pending.delete(recordId);
      clearTimeout(pending.timer);
      if (record.success) pending.resolve(record);
      else
        pending.reject(
          new Error(String(record.error || `${record.command || "RPC command"} failed`)),
        );
    }
    return;
  }
  switch (record.type) {
    case "agent_start":
      agent.runSequence++;
      if (agent.status !== "stopping") agent.status = "running";
      break;
    case "message_update": {
      const event = asRecord(record.assistantMessageEvent);
      if (event?.type === "thinking_start") {
        agent.displayBlocks.set(Number(event.contentIndex) || 0, {
          kind: "thinking",
          written: 0,
          truncated: false,
        });
        appendLog(
          agent,
          `\n${agent.uiTheme.fg("thinkingText", agent.uiTheme.italic("Thinking"))}\n`,
        );
      }
      if (
        (event?.type === "thinking_delta" || event?.type === "text_delta") &&
        typeof event.delta === "string"
      )
        appendStreamDelta(agent, event);
      const delta = event?.delta;
      if (event?.type === "text_delta" && typeof delta === "string") {
        agent.streamText = (agent.streamText + delta).slice(-OUTPUT_LIMIT);
        agent.lastText = agent.streamText;
      }
      if (event?.type === "thinking_end") appendLog(agent, "\n");
      break;
    }
    case "tool_execution_start": {
      const toolCall = asRecord(record.toolCall);
      const name = record.toolName || toolCall?.name || "tool";
      const input = JSON.stringify(record.args ?? record.input ?? toolCall?.arguments ?? {});
      const uiTheme = agent.uiTheme;
      appendLog(
        agent,
        `\n${readableBadge(uiTheme, "toolPendingBg", "toolTitle", ` → ${name} `)}\n${uiTheme.fg("toolOutput", truncateDisplay(uiTheme, input, 1200, 12))}\n`,
      );
      break;
    }
    case "tool_execution_end": {
      const output = textOf(record.result) || JSON.stringify(record.result ?? "");
      const background: ThemeBg = record.isError ? "toolErrorBg" : "toolSuccessBg";
      const marker = record.isError ? "✗" : "✓";
      const durationMs = record.durationMs;
      const duration =
        typeof durationMs === "number" ? ` · ${(durationMs / 1000).toFixed(1)}s` : "";
      const uiTheme = agent.uiTheme;
      appendLog(
        agent,
        `${readableBadge(uiTheme, background, "toolTitle", ` ${marker} ${record.toolName || "tool"}${duration} `)}\n${uiTheme.fg("toolOutput", truncateDisplay(uiTheme, output))}\n`,
      );
      break;
    }
    case "message_end": {
      const message = asRecord(record.message);
      if (message?.role === "assistant") {
        const finalText = textOf(message);
        if (finalText) {
          agent.lastText = finalText;
          if (!agent.streamText) appendLog(agent, `${finalText}\n`);
        }
        agent.streamText = "";
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          agent.error = String(message.errorMessage || message.stopReason);
        }
      }
      break;
    }
    case "agent_settled":
      if (agent.status !== "stopping") {
        agent.status = "idle";
        logFooter(agent);
        holdSettledPane(agent);
      }
      settleWaiters(agent);
      break;
    case "error":
      agent.error = String(record.message || record.error || "Unknown child agent error");
      break;
  }
}
function consumeStdout(agent: Agent, chunk: string): void {
  let input = chunk;
  if (agent.discardingRecord) {
    const newline = input.indexOf("\n");
    if (newline < 0) return;
    agent.discardingRecord = false;
    input = input.slice(newline + 1);
  }
  agent.lineBuffer += input;
  const lines = agent.lineBuffer.split("\n");
  agent.lineBuffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    if (line.length > MAX_RPC_RECORD_BYTES) {
      appendLog(
        agent,
        `${agent.uiTheme.fg("error", "RPC event exceeded the 16 MiB safety limit and was omitted")}\n`,
      );
      continue;
    }
    try {
      handleRecord(agent, JSON.parse(line));
    } catch {
      appendLog(agent, `${line.slice(0, 4000)}\n`);
    }
  }
  if (agent.lineBuffer.length > MAX_RPC_RECORD_BYTES) {
    agent.lineBuffer = "";
    agent.discardingRecord = true;
    appendLog(
      agent,
      `${agent.uiTheme.fg("error", "RPC event exceeded the 16 MiB safety limit and was omitted")}\n`,
    );
  }
}
function waitUntilSettled(
  agent: Agent,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (agent.status !== "queued" && agent.status !== "starting" && agent.status !== "running")
    return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (settled: boolean) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      agent.settleWaiters.delete(onSettle);
      resolve(settled);
    };
    const onSettle = () => done(true);
    const abort = () => done(false);
    agent.settleWaiters.add(onSettle);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) return done(false);
    if (timeoutMs !== undefined) timer = setTimeout(() => done(false), timeoutMs);
  });
}
function waitUntilExited(agent: Agent, timeoutMs: number): Promise<boolean> {
  if (agent.closed) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      agent.exitWaiters.delete(onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    agent.exitWaiters.add(onExit);
  });
}
async function stopAgent(agent: Agent, immediate = false): Promise<void> {
  if (agent.closed) return;
  if (!agent.process) {
    agent.status = "stopped";
    agent.closed = true;
    agent.queuedRun = undefined;
    const index = runQueue.indexOf(agent.id);
    if (index >= 0) runQueue.splice(index, 1);
    settleWaiters(agent);
    resolveExitWaiters(agent);
    finishAgentFiles(agent);
    scheduleQueuePump();
    return;
  }
  const process = agent.process;
  const wasActive = agent.status === "running" || agent.status === "starting";
  agent.status = "stopping";
  if (wasActive) {
    try {
      await request(agent, { type: "clear_queue" }, immediate ? 1500 : 3000);
    } catch {}
    try {
      await request(agent, { type: "abort" }, immediate ? 2000 : 5000);
    } catch {}
  }
  if (!process.stdin.destroyed) process.stdin.end();
  if (await waitUntilExited(agent, immediate ? 1000 : 3000)) return;
  process.kill("SIGTERM");
  if (await waitUntilExited(agent, 2000)) return;
  process.kill("SIGKILL");
  await waitUntilExited(agent, 1000);
}

function attachChild(agent: Agent): void {
  const capacityPrompt = agent.role ? `Act in this capacity: ${agent.role}. ` : "";
  const args = [
    "--mode",
    "rpc",
    "--no-session",
    "--name",
    `dispatch-${agent.id}`,
    "--exclude-tools",
    "dispatch",
    "--append-system-prompt",
    `${capacityPrompt}Complete the assigned task and report the outcome. This child must not launch or manage other agents.`,
    "--thinking",
    agent.thinking,
  ];
  if (agent.model) args.push("--model", agent.model);
  const childCommand = piChildCommand(args);
  const child = spawn(childCommand.command, childCommand.args, {
    cwd: agent.cwd,
    env: { ...process.env, PWD: agent.cwd, PANEOPTICON_CHILD: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  agent.process = child;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => consumeStdout(agent, chunk));
  child.stderr.on("data", (chunk: string) => {
    agent.stderr = (agent.stderr + chunk).slice(-OUTPUT_LIMIT);
  });
  child.stdin.on("error", (error) => {
    if (agent.status !== "stopping") {
      agent.error ??= error.message;
      agent.status = "failed";
    }
    failPending(agent, error);
    settleWaiters(agent);
  });
  child.once("error", (error) => {
    agent.error = error.message;
    agent.status = "failed";
    failPending(agent, error);
    settleWaiters(agent);
  });
  child.once("close", (code, childSignal) => {
    if (agent.lineBuffer.trim()) {
      try {
        handleRecord(agent, JSON.parse(agent.lineBuffer));
      } catch {}
    }
    agent.closed = true;
    agent.exitCode = code;
    agent.exitSignal = childSignal;
    const wasStopping = agent.status === "stopping";
    agent.status = wasStopping || (code === 0 && !agent.error) ? "stopped" : "failed";
    if (!wasStopping && code !== 0 && !agent.error)
      agent.error = `Pi child exited ${code ?? childSignal ?? "without a status"}${agent.stderr ? `: ${agent.stderr}` : ""}`;
    failPending(agent, new Error(agent.error || `Agent ${agent.id} exited`));
    settleWaiters(agent);
    resolveExitWaiters(agent);
    finishAgentFiles(agent);
    scheduleQueuePump();
  });
}

function createAgent(
  job: Job,
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  onUpdate?: (text: string) => void,
): Agent {
  const id = randomUUID().slice(0, 8);
  const cwd = job.cwd ? path.resolve(ctx.cwd, job.cwd) : ctx.cwd;
  const model = job.model || (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
  const thinking = job.thinking || pi.getThinkingLevel();
  const logDir = mkdtempSync(path.join(os.tmpdir(), "paneopticon-"));
  const logFile = path.join(logDir, "output");
  writeFileSync(logFile, "", { mode: 0o600 });
  const agent: Agent = {
    id,
    role: job.role,
    task: job.task,
    cwd,
    model,
    thinking,
    uiTheme: ctx.ui.theme,
    displayWidth: 72,
    logDir,
    logFile,
    status: "queued",
    lastText: "",
    streamText: "",
    stderr: "",
    lineBuffer: "",
    discardingRecord: false,
    requestCounter: 0,
    runSequence: 0,
    displayBlocks: new Map(),
    queuedRun: { message: job.task, delivery: "auto", initial: true },
    interactive: ctx.mode === "tui",
    onUpdate,
    pending: new Map(),
    settleWaiters: new Set(),
    exitWaiters: new Set(),
    closed: false,
    exitCode: null,
    exitSignal: null,
  };
  agents.set(id, agent);
  runQueue.push(id);
  return agent;
}

function occupiedVisualSlotCount(): number {
  return [...agents.values()].filter(
    (agent) => agent.status === "starting" || agent.status === "running" || Boolean(agent.pane),
  ).length;
}
function visibleCapacity(agent: Agent): { capacity: number; context?: KittyContext } {
  if (!agent.interactive) return { capacity: Number.POSITIVE_INFINITY };
  const context = kittyContext();
  if (context) return { capacity: context.capacity, context };
  return { capacity: MAX_VISIBLE_AGENTS };
}
async function beginQueuedRun(agent: Agent): Promise<void> {
  const run = agent.queuedRun;
  if (!run || agent.closed || shuttingDown) return;
  const { context } = visibleCapacity(agent);
  agent.displayWidth = context ? Math.max(32, Math.floor(context.columns / 2) - 3) : 72;
  if (!agent.process) attachChild(agent);
  try {
    const state = await request(agent, { type: "get_state" }, 10_000);
    const data = asRecord(state.data);
    const resolved = asRecord(data?.model);
    if (resolved?.provider && resolved?.id) agent.model = `${resolved.provider}/${resolved.id}`;
    if (data?.thinkingLevel) agent.thinking = String(data.thinkingLevel);
  } catch {}
  const paneResult = agent.interactive
    ? openPane(agent.logFile, `dispatch ${agent.role || "agent"} ${agent.id}`, context)
    : {};
  agent.pane = paneResult.pane;
  agent.paneError = paneResult.error;
  refreshDisplayWidth(agent);
  agent.displayBlocks.clear();
  agent.streamText = "";
  logHeader(agent, run.message);
  agent.status = "starting";
  try {
    const type = "prompt";
    const response = await request(agent, { type, message: run.message }, 30_000);
    if (asRecord(response.data)?.disposition === "handled")
      throw new Error(`Child ${agent.id} prompt was handled without starting a run`);
    if (agent.status === "starting") agent.status = "running";
    agent.queuedRun = undefined;
    appendLog(agent, `${agent.uiTheme.fg("dim", "Task accepted")}\n`);
    if (paneResult.error)
      agent.onUpdate?.(`${agent.id}: running without pane; ${paneResult.error}`);
    else agent.onUpdate?.(`${agent.id}: started${agent.role ? ` as ${agent.role}` : ""}`);
  } catch (error) {
    agent.error = error instanceof Error ? error.message : String(error);
    await stopAgent(agent, true);
    agent.status = "failed";
    settleWaiters(agent);
  }
}

async function pumpQueue(): Promise<void> {
  while (!shuttingDown && runQueue.length > 0) {
    const nextId = runQueue[0];
    const agent = nextId === undefined ? undefined : agents.get(nextId);
    if (agent?.status !== "queued" || !agent.queuedRun) {
      runQueue.shift();
      continue;
    }
    const { capacity } = visibleCapacity(agent);
    if (occupiedVisualSlotCount() >= capacity) break;
    runQueue.shift();
    await beginQueuedRun(agent);
  }
  if (runQueue.length > 0 && !shuttingDown && !queueTimer) {
    queueTimer = setTimeout(() => {
      queueTimer = undefined;
      scheduleQueuePump();
    }, 1000);
  }
  if (runQueue.length === 0 && occupiedVisualSlotCount() === 0) restoreKittyLayout();
}
let activePi: ExtensionAPI | undefined;
function scheduleQueuePump(): void {
  if (!activePi || shuttingDown) return;
  if (queuePump) {
    queuePumpRequested = true;
    return;
  }
  queuePumpRequested = false;
  queuePump = pumpQueue().finally(() => {
    queuePump = undefined;
    if (queuePumpRequested) scheduleQueuePump();
  });
}

function summarize(agent: Agent): string {
  return `${agent.id}${agent.role ? ` · ${agent.role}` : ""} · ${agent.status} · ${agent.model ?? "automatic"}/${agent.thinking}${agent.error ? ` · ${agent.error}` : ""}${agent.lastText ? `\n${agent.lastText}` : ""}`;
}
async function waitForAgents(
  selected: Agent[],
  mode: "any" | "all",
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (selected.length === 0) return true;
  if (mode === "all") {
    const results = await Promise.all(
      selected.map((agent) => waitUntilSettled(agent, timeoutMs, signal)),
    );
    return results.every(Boolean);
  }
  if (selected.some((agent) => !["queued", "starting", "running"].includes(agent.status)))
    return true;
  return new Promise((resolve) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const done = (value: boolean) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      controller.abort();
      resolve(value);
    };
    if (signal?.aborted) return done(false);
    const abort = () => done(false);
    signal?.addEventListener("abort", abort, { once: true });
    for (const agent of selected)
      void waitUntilSettled(agent, timeoutMs, controller.signal).then((settled) => {
        if (settled) done(true);
      });
    if (timeoutMs !== undefined) timer = setTimeout(() => done(false), timeoutMs);
  });
}

export default function (pi: ExtensionAPI): void {
  if (process.env.PANEOPTICON_CHILD === "1") return;
  activePi = pi;
  pi.on("session_start", () => {
    shuttingDown = false;
    queuePumpRequested = false;
  });
  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    if (queueTimer) clearTimeout(queueTimer);
    queueTimer = undefined;
    queuePumpRequested = false;
    await Promise.all([...agents.values()].map((agent) => stopAgent(agent, true)));
    if (queuePump) await queuePump;
    runQueue.length = 0;
    restoreKittyLayout();
    agents.clear();
  });

  const jobSchema = Type.Object({
    role: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Optional capacity or specialty for this child; the task should contain its full instructions",
      }),
    ),
    model: Type.Optional(
      Type.String({ minLength: 1, description: "Provider/model ID; defaults to the parent model" }),
    ),
    thinking: Type.Optional(
      Type.Union([
        Type.Literal("off"),
        Type.Literal("minimal"),
        Type.Literal("low"),
        Type.Literal("medium"),
        Type.Literal("high"),
        Type.Literal("xhigh"),
        Type.Literal("max"),
      ]),
    ),
    task: Type.String({ minLength: 1, description: "Self-contained task with relevant context" }),
    cwd: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Working directory for this child; defaults to the parent session",
      }),
    ),
  });
  pi.registerTool({
    name: "dispatch",
    label: "Dispatch",
    description:
      "Start, message, inspect, wait for, or stop isolated Pi child agents. Each task may choose a model, thinking level, working directory, and optional free-form capacity. Omitted settings inherit the parent. Interactive Kitty runs use a height-aware queue with at most ten visible children. Use wait mode any to react to the next completed child, all to join a group, list to inspect state, send for steering or follow-ups, and stop to end a child. Children cannot delegate.",
    parameters: Type.Union([
      Type.Object({
        action: Type.Literal("start"),
        tasks: Type.Array(jobSchema, { minItems: 1, description: "Child agents to start" }),
      }),
      Type.Object({
        action: Type.Literal("send"),
        id: Type.String(),
        message: Type.String({ minLength: 1 }),
        delivery: Type.Optional(
          Type.Union([Type.Literal("auto"), Type.Literal("steer"), Type.Literal("follow_up")]),
        ),
      }),
      Type.Object({
        action: Type.Literal("wait"),
        id: Type.Optional(Type.String()),
        ids: Type.Optional(Type.Array(Type.String(), { minItems: 1 })),
        mode: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("all")])),
        timeout_ms: Type.Optional(Type.Number({ minimum: 1 })),
      }),
      Type.Object({ action: Type.Literal("stop"), id: Type.String() }),
      Type.Object({ action: Type.Literal("list"), id: Type.Optional(Type.String()) }),
    ]),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (params.action === "start") {
        if (shuttingDown || signal?.aborted)
          return respond("Pi is shutting down; no new child agents can start", {}, true);
        const started = params.tasks.map((job: Job) =>
          createAgent(job, ctx, pi, (text) =>
            onUpdate?.({ content: [{ type: "text", text }], details: {} }),
          ),
        );
        scheduleQueuePump();
        if (queuePump) await queuePump;
        const lines = started.map(
          (agent) =>
            `${agent.id}${agent.role ? ` · ${agent.role}` : ""} · ${agent.status}${agent.paneError ? ` · ${agent.paneError}` : agent.pane ? ` · ${agent.pane.kind} pane` : agent.status === "queued" ? " · waiting for a visual slot" : ""}`,
        );
        return respond(lines.join("\n"), {
          agents: started.map((agent) => describeAgent(agent, false)),
        });
      }
      if (params.action === "list") {
        const selected = params.id
          ? [agents.get(params.id)].filter((candidate) => candidate !== undefined)
          : [...agents.values()];
        if (params.id && selected.length === 0)
          return respond(`No agent with ID ${params.id}`, {}, true);
        return respond(
          selected.length ? selected.map(summarize).join("\n\n") : "No active child agents",
          { agents: selected.map((agent) => describeAgent(agent)) },
        );
      }
      if (params.action === "wait") {
        const requestedIds = params.ids ?? (params.id ? [params.id] : undefined);
        const selected = requestedIds
          ? requestedIds
              .map((id: string) => agents.get(id))
              .filter((candidate) => candidate !== undefined)
          : [...agents.values()].filter((candidate) =>
              ["queued", "starting", "running"].includes(candidate.status),
            );
        if (requestedIds && selected.length !== requestedIds.length)
          return respond("One or more child agent IDs do not exist", { requestedIds }, true);
        const mode = params.mode ?? (params.id ? "all" : "any");
        const settled = await waitForAgents(selected, mode, params.timeout_ms, signal);
        const finished = selected.filter(
          (candidate) => !["queued", "starting", "running"].includes(candidate.status),
        );
        const report = finished.length ? finished : selected;
        return respond(
          report.length ? report.map(summarize).join("\n\n") : "No active child agents",
          { agents: report.map((candidate) => describeAgent(candidate)), settled, mode },
        );
      }
      const agent = agents.get(params.id);
      if (!agent) return respond(`No child agent with ID ${params.id}`, {}, true);
      if (params.action === "send") {
        if (
          agent.closed ||
          agent.status === "stopped" ||
          agent.status === "failed" ||
          agent.status === "stopping"
        )
          return respond(
            `Agent ${agent.id} is ${agent.status} and cannot receive messages`,
            { agent: describeAgent(agent) },
            true,
          );
        const delivery = params.delivery ?? "auto";
        if (agent.status === "queued") {
          if (agent.queuedRun?.initial)
            agent.queuedRun.message += `\n\nAdditional instruction before start: ${params.message}`;
          else agent.queuedRun = { message: params.message, delivery, initial: false };
          return respond(`Message queued for ${agent.id}`, {
            agent: describeAgent(agent),
            disposition: "queued",
          });
        }
        if (agent.status === "idle") {
          releasePane(agent);
          agent.status = "queued";
          agent.queuedRun = { message: params.message, delivery, initial: false };
          runQueue.push(agent.id);
          scheduleQueuePump();
          return respond(`Follow-up queued for ${agent.id}`, {
            agent: describeAgent(agent),
            disposition: "queued",
          });
        }
        const type =
          delivery === "follow_up" && agent.status === "running"
            ? "follow_up"
            : delivery === "steer" && agent.status === "running"
              ? "steer"
              : delivery === "auto" && agent.status === "running"
                ? "steer"
                : "prompt";
        const runSequence = agent.runSequence;
        const response = await request(agent, {
          type,
          message: params.message,
          ...(type === "prompt" && delivery === "steer" ? { streamingBehavior: "steer" } : {}),
        });
        const disposition = asRecord(response.data)?.disposition;
        if (
          disposition === "started" &&
          agent.runSequence === runSequence &&
          statusOf(agent) === "idle"
        )
          agent.status = "running";
        return respond(`Message ${disposition ?? "sent"} to ${agent.id}`, {
          agent: describeAgent(agent),
          disposition,
        });
      }
      await stopAgent(agent);
      return respond(`Stopped ${agent.id}`, { agent: describeAgent(agent) });
    },
  });
}
