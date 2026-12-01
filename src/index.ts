import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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
const SETTLEMENT_COALESCE_MS = 1_500;
const SETTLEMENT_TEXT_LIMIT = 8_000;
const execFileAsync = promisify(execFile);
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
  notify: boolean;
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
const pendingSettlements = new Map<string, Agent>();
let settlementTimer: ReturnType<typeof setTimeout> | undefined;
const commandAvailability = new Map<string, boolean>();

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}
function asRecord(value: unknown): JsonRecord | undefined {
  return isRecord(value) ? value : undefined;
}
function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
type CommandResult = { ok: boolean; stdout: string; stderr: string };
async function run(command: string, args: string[], timeout = 5000): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { encoding: "utf8", timeout });
    return { ok: true, stdout, stderr };
  } catch (error) {
    const failure = asRecord(error);
    const stderr = failure?.stderr || failure?.message || "command failed";
    return { ok: false, stdout: String(failure?.stdout ?? ""), stderr: String(stderr) };
  }
}
async function commandExists(command: string): Promise<boolean> {
  const known = commandAvailability.get(command);
  if (known !== undefined) return known;
  const available = (await run("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "sh", command])).ok;
  commandAvailability.set(command, available);
  return available;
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
async function kittyContext(): Promise<KittyContext | undefined> {
  const windowId = process.env.KITTY_WINDOW_ID;
  if (!windowId || !/^\d+$/.test(windowId) || !(await commandExists("kitty"))) return undefined;
  const result = await run("kitty", ["@", "ls"]);
  if (!result.ok) return undefined;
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
async function ensureKittyLayout(context: KittyContext): Promise<string | undefined> {
  if (!previousKittyLayouts.has(context.tabId))
    previousKittyLayouts.set(context.tabId, context.layout);
  const result = await run("kitty", [
    "@",
    "goto-layout",
    "--match",
    `id:${context.tabId}`,
    "tall:bias=60;full_size=1",
  ]);
  return result.ok ? undefined : result.stderr.trim();
}
async function restoreKittyLayout(): Promise<void> {
  const layouts = [...previousKittyLayouts];
  previousKittyLayouts.clear();
  await Promise.all(
    layouts.map(([tabId, layout]) =>
      run("kitty", ["@", "goto-layout", "--match", `id:${tabId}`, layout]),
    ),
  );
}
async function openPane(
  log: string,
  title: string,
  context?: KittyContext,
): Promise<{ pane?: Pane; error?: string }> {
  if (process.env.KITTY_WINDOW_ID) {
    if (!(await commandExists("kitty")))
      return { error: "KITTY_WINDOW_ID is set but the kitty command is unavailable" };
    const windowId = process.env.KITTY_WINDOW_ID;
    if (!/^\d+$/.test(windowId)) return { error: `Invalid KITTY_WINDOW_ID: ${windowId}` };
    if (!context) return { error: `Kitty window ${windowId} is unavailable` };
    const layoutError = await ensureKittyLayout(context);
    if (layoutError) return { error: `Kitty layout failed: ${layoutError}` };
    const result = await run("kitty", [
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
    ]);
    const paneId = result.stdout.trim();
    if (result.ok && /^\d+$/.test(paneId)) return { pane: { kind: "kitty", id: paneId } };
    return { error: `Kitty pane launch failed: ${result.stderr.trim()}` };
  }
  if (process.env.TMUX && process.env.TMUX_PANE) {
    if (!(await commandExists("tmux")))
      return { error: "TMUX is set but the tmux command is unavailable" };
    const command = `bash ${quote(paneScript)} ${quote(log)}`;
    const result = await run("tmux", [
      "split-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      process.env.TMUX_PANE,
      command,
    ]);
    if (result.ok && /^%\d+$/.test(result.stdout.trim()))
      return { pane: { kind: "tmux", id: result.stdout.trim() } };
    return { error: `tmux pane launch failed: ${result.stderr.trim()}` };
  }
  return {};
}
async function closePane(pane: Pane | undefined): Promise<void> {
  if (!pane) return;
  if (pane.kind === "kitty") await run("kitty", ["@", "close-window", "--match", `id:${pane.id}`]);
  else await run("tmux", ["kill-pane", "-t", pane.id]);
}
async function paneColumns(pane: Pane | undefined): Promise<number | undefined> {
  if (!pane) return undefined;
  if (pane.kind === "tmux") {
    const result = await run("tmux", ["display-message", "-p", "-t", pane.id, "#{pane_width}"]);
    const columns = Number(result.stdout.trim());
    return result.ok && Number.isFinite(columns) && columns > 0 ? columns : undefined;
  }
  const result = await run("kitty", ["@", "ls"]);
  if (!result.ok) return undefined;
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
async function refreshDisplayWidth(agent: Agent): Promise<void> {
  const columns = await paneColumns(agent.pane);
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
function resolveExitWaiters(agent: Agent): void {
  for (const resolve of agent.exitWaiters) resolve();
  agent.exitWaiters.clear();
}
function releasePane(agent: Agent): void {
  if (agent.cleanupTimer) clearTimeout(agent.cleanupTimer);
  agent.cleanupTimer = undefined;
  void closePane(agent.pane);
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
    void closePane(agent.pane);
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
        queueSettlement(agent);
      }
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
  });
  child.once("error", (error) => {
    agent.error = error.message;
    agent.status = "failed";
    failPending(agent, error);
    queueSettlement(agent);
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
    if (!wasStopping) queueSettlement(agent);
    resolveExitWaiters(agent);
    finishAgentFiles(agent);
    scheduleQueuePump();
  });
}

function createAgent(job: Job, ctx: ExtensionContext, pi: ExtensionAPI): Agent {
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
    notify: true,
    pending: new Map(),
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
async function visibleCapacity(
  agent: Agent,
): Promise<{ capacity: number; context?: KittyContext | undefined }> {
  if (!agent.interactive) return { capacity: Number.POSITIVE_INFINITY };
  const context = await kittyContext();
  if (context) return { capacity: context.capacity, context };
  return { capacity: MAX_VISIBLE_AGENTS };
}
async function beginQueuedRun(agent: Agent, context: KittyContext | undefined): Promise<void> {
  const run = agent.queuedRun;
  if (!run || agent.closed || shuttingDown) return;
  agent.displayWidth = context ? Math.max(32, Math.floor(context.columns / 2) - 3) : 72;
  if (!agent.process) attachChild(agent);
  const paneLaunch = agent.interactive
    ? openPane(agent.logFile, `dispatch ${agent.role || "agent"} ${agent.id}`, context)
    : Promise.resolve({});
  try {
    const state = await request(agent, { type: "get_state" }, 10_000);
    const data = asRecord(state.data);
    const resolved = asRecord(data?.model);
    if (resolved?.provider && resolved?.id) agent.model = `${resolved.provider}/${resolved.id}`;
    if (data?.thinkingLevel) agent.thinking = String(data.thinkingLevel);
  } catch {}
  const paneResult: { pane?: Pane; error?: string } = await paneLaunch;
  agent.pane = paneResult.pane;
  agent.paneError = paneResult.error;
  await refreshDisplayWidth(agent);
  agent.displayBlocks.clear();
  agent.streamText = "";
  logHeader(agent, run.message);
  try {
    const response = await request(agent, { type: "prompt", message: run.message }, 30_000);
    if (asRecord(response.data)?.disposition === "handled")
      throw new Error(`Child ${agent.id} prompt was handled without starting a run`);
    if (agent.status === "starting") agent.status = "running";
    agent.queuedRun = undefined;
    appendLog(agent, `${agent.uiTheme.fg("dim", "Task accepted")}\n`);
  } catch (error) {
    agent.error = error instanceof Error ? error.message : String(error);
    await stopAgent(agent, true);
    agent.status = "failed";
    queueSettlement(agent);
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
    const { capacity, context } = await visibleCapacity(agent);
    if (occupiedVisualSlotCount() >= capacity) break;
    runQueue.shift();
    agent.status = "starting";
    void beginQueuedRun(agent, context);
  }
  if (runQueue.length > 0 && !shuttingDown && !queueTimer) {
    queueTimer = setTimeout(() => {
      queueTimer = undefined;
      scheduleQueuePump();
    }, 1000);
  }
  if (runQueue.length === 0 && occupiedVisualSlotCount() === 0) await restoreKittyLayout();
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

function settlementSummary(agent: Agent): string {
  const text =
    agent.lastText.length > SETTLEMENT_TEXT_LIMIT
      ? `${agent.lastText.slice(0, SETTLEMENT_TEXT_LIMIT)}\n[truncated; use dispatch list with id ${agent.id} for the full message]`
      : agent.lastText;
  return `${agent.id}${agent.role ? ` · ${agent.role}` : ""} · ${agent.status}${agent.error ? ` · ${agent.error}` : ""}${text ? `\n${text}` : ""}`;
}
function deliverSettlements(): void {
  settlementTimer = undefined;
  if (!activePi || shuttingDown || pendingSettlements.size === 0) return;
  const settled = [...pendingSettlements.values()];
  pendingSettlements.clear();
  const heading =
    settled.length === 1 ? "A child agent finished." : `${settled.length} child agents finished.`;
  try {
    activePi.sendMessage(
      {
        customType: "paneopticon-settled",
        content: [heading, ...settled.map(settlementSummary)].join("\n\n"),
        display: true,
        details: { agents: settled.map((agent) => describeAgent(agent)) },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  } catch {}
}
function queueSettlement(agent: Agent): void {
  if (!agent.notify || shuttingDown) return;
  pendingSettlements.set(agent.id, agent);
  settlementTimer ??= setTimeout(deliverSettlements, SETTLEMENT_COALESCE_MS);
}
function summarize(agent: Agent): string {
  return `${agent.id}${agent.role ? ` · ${agent.role}` : ""} · ${agent.status} · ${agent.model ?? "automatic"}/${agent.thinking}${agent.error ? ` · ${agent.error}` : ""}${agent.lastText ? `\n${agent.lastText}` : ""}`;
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
    if (settlementTimer) clearTimeout(settlementTimer);
    settlementTimer = undefined;
    pendingSettlements.clear();
    await Promise.all([...agents.values()].map((agent) => stopAgent(agent, true)));
    if (queuePump) await queuePump;
    runQueue.length = 0;
    await restoreKittyLayout();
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
      "Start, message, inspect, or stop isolated Pi child agents. Every action returns immediately. Each child reports back on its own: when it finishes or fails, its result arrives as a new message that starts your next turn, so there is no need to wait or poll; end your turn after starting children unless you have independent work. Each task may choose a model, thinking level, working directory, and optional free-form capacity; omitted settings inherit the parent. Use list to inspect current state, send for steering or follow-ups, and stop to end a child. Children cannot delegate.",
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
      Type.Object({ action: Type.Literal("stop"), id: Type.String() }),
      Type.Object({ action: Type.Literal("list"), id: Type.Optional(Type.String()) }),
    ]),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (params.action === "start") {
        if (shuttingDown || signal?.aborted)
          return respond("Pi is shutting down; no new child agents can start", {}, true);
        const started = params.tasks.map((job: Job) => createAgent(job, ctx, pi));
        scheduleQueuePump();
        const lines = started.map(
          (agent) =>
            `${agent.id}${agent.role ? ` · ${agent.role}` : ""} · ${agent.task.slice(0, 80)}`,
        );
        return respond(
          `Started ${started.length} child agent${started.length === 1 ? "" : "s"}. Each one reports back automatically when it finishes.\n${lines.join("\n")}`,
          { agents: started.map((agent) => describeAgent(agent, false)) },
        );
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
        agent.notify = true;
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
        void request(agent, {
          type,
          message: params.message,
          ...(type === "prompt" && delivery === "steer" ? { streamingBehavior: "steer" } : {}),
        }).then(
          (response) => {
            const disposition = asRecord(response.data)?.disposition;
            if (
              disposition === "started" &&
              agent.runSequence === runSequence &&
              statusOf(agent) === "idle"
            )
              agent.status = "running";
          },
          (error: unknown) => {
            agent.error = `Message delivery failed: ${error instanceof Error ? error.message : String(error)}`;
            queueSettlement(agent);
          },
        );
        return respond(`Message sent to ${agent.id} as ${type}`, {
          agent: describeAgent(agent),
          delivery: type,
        });
      }
      agent.notify = false;
      void stopAgent(agent);
      return respond(`Stopping ${agent.id}`, { agent: describeAgent(agent) });
    },
  });
}
