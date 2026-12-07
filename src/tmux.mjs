import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  AGY_BIN,
  BIN_DIR,
  CLAUDE_BIN,
  CODEX_BIN,
  DEFAULT_CWD,
  NODE_BIN,
  TMUX_BIN,
  dataPath,
  ensureDataDir,
} from "./paths.mjs";
import { describeHolder, liveHolders } from "./sessions.mjs";

const META_PATH = dataPath("session-meta.json");
const TMUX = TMUX_BIN;
const NAME_RE = /^[a-zA-Z0-9._-]{1,40}$/;

function readSessionMeta() {
  try {
    return JSON.parse(fs.readFileSync(META_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveSessionMeta(name, info) {
  const all = readSessionMeta();
  if (info === null) {
    delete all[name];
  } else {
    all[name] = info;
  }
  ensureDataDir();
  fs.writeFileSync(META_PATH, JSON.stringify(all, null, 2));
}

export function getSessionMeta(name) {
  return readSessionMeta()[name] || null;
}

const PRESETS = {
  opus: { label: "Claude Opus", cmd: `${CLAUDE_BIN} --model opus` },
  sonnet: { label: "Claude Sonnet", cmd: `${CLAUDE_BIN} --model sonnet` },
  claude: { label: "Claude Code", cmd: CLAUDE_BIN },
  codex: { label: "Codex", cmd: CODEX_BIN },
  agy: { label: "Antigravity", cmd: AGY_BIN },
  shell: { label: "Shell (zsh)", cmd: null },
};

const ALLOWED_KEYS = new Set([
  "Enter",
  "Escape",
  "C-c",
  "C-d",
  "C-z",
  "C-l",
  "Up",
  "Down",
  "Left",
  "Right",
  "Tab",
  "BTab",
  "BSpace",
  "M-m",
]);

function runTmux(args) {
  return execFileSync(TMUX, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  });
}

export function validateSessionName(name) {
  if (!NAME_RE.test(String(name || ""))) {
    throw new Error("Invalid session name. Use letters, numbers, . _ - only (max 40 chars).");
  }
  return name;
}

export function listPresets() {
  return Object.entries(PRESETS).map(([id, p]) => ({ id, label: p.label }));
}

export function listPanePids() {
  try {
    const out = runTmux(["list-panes", "-a", "-F", "#{session_name}\t#{pane_pid}"]);
    const map = new Map();
    for (const line of out.trim().split("\n").filter(Boolean)) {
      const [name, pidStr] = line.split("\t");
      const pid = Number(pidStr);
      if (name && pid) {
        if (!map.has(name)) map.set(name, []);
        map.get(name).push(pid);
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

export function listSessions() {
  try {
    const out = runTmux([
      "list-sessions",
      "-F",
      "#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_activity}\t#{pane_current_command}\t#{pane_current_path}",
    ]);
    return out
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name, windows, attached, activity, command, cwd] = line.split("\t");
        return {
          name,
          windows: Number(windows) || 1,
          attached: Number(attached) > 0,
          activityMs: (Number(activity) || 0) * 1000,
          command: command || "zsh",
          cwd: (cwd || "").replace(os.homedir(), "~"),
        };
      })
      .sort((a, b) => b.activityMs - a.activityMs);
  } catch {
    return [];
  }
}

const SAFE_TOKEN_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function sanitizeArg(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (!SAFE_TOKEN_RE.test(s)) throw new Error(`Invalid argument: ${s}`);
  return s;
}

function buildAgentCommand({ provider, model, effort, sessionId }) {
  const m = sanitizeArg(model);
  const e = sanitizeArg(effort);
  const sid = sessionId ? sanitizeArg(sessionId) : "";

  if (provider === "claude") {
    const parts = [CLAUDE_BIN];
    if (sid) parts.push("--resume", sid);
    if (m) parts.push("--model", m);
    if (e) parts.push("--effort", e);
    return parts.join(" ");
  }

  if (provider === "codex") {
    const parts = [CODEX_BIN];
    if (sid) parts.push("resume");
    if (m) parts.push("-m", m);
    if (e) parts.push("-c", `model_reasoning_effort="${e}"`);
    if (sid) parts.push(sid);
    return parts.join(" ");
  }

  if (provider === "agy") {
    const parts = [AGY_BIN];
    if (sid) parts.push("--conversation", sid);
    if (m) {
      let agyModel = m;
      if (/^gemini-4-(neon|carbon|hydrogen)$/i.test(m) && e) {
        agyModel = `${m}-${e}`;
      }
      parts.push("--model", agyModel);
    }
    if (e) parts.push("--effort", e);
    return parts.join(" ");
  }

  return null;
}

export function createSession({ name, preset = "opus", provider, model, effort, cwd }) {
  let resolvedProvider = provider;
  let resolvedModel = model;
  const resolvedEffort = effort;

  if (!resolvedProvider) {
    if (preset === "fable" || preset === "opus" || preset === "sonnet" || preset === "claude") {
      resolvedProvider = "claude";
      if (!resolvedModel && preset !== "claude") resolvedModel = preset;
    } else if (preset === "codex") {
      resolvedProvider = "codex";
    } else if (preset === "agy") {
      resolvedProvider = "agy";
    } else {
      resolvedProvider = "shell";
    }
  }

  const finalName = name ? validateSessionName(name) : `${resolvedProvider}-${crypto.randomBytes(3).toString("hex")}`;

  const resolvedCwd = cwd ? path.resolve(cwd.replace(/^~/, os.homedir())) : DEFAULT_CWD;
  const startDir = fs.existsSync(resolvedCwd) ? resolvedCwd : os.homedir();

  const cmd = buildAgentCommand({
    provider: resolvedProvider,
    model: resolvedModel,
    effort: resolvedEffort,
  });

  const startedAtMs = Date.now();
  runTmux(["new-session", "-d", "-s", finalName, "-c", startDir, "-x", "120", "-y", "38"]);
  if (cmd) {
    runTmux(["send-keys", "-t", finalName, "-l", "--", cmd]);
    runTmux(["send-keys", "-t", finalName, "Enter"]);
  }
  saveSessionMeta(finalName, {
    provider: resolvedProvider,
    model: resolvedModel || "",
    effort: resolvedEffort || "",
    cwd: startDir,
  });

  if (["claude", "codex", "agy"].includes(resolvedProvider)) {
    const linkerPath = path.join(BIN_DIR, "agent-tmux.mjs");
    if (fs.existsSync(linkerPath)) {
      const linkArgs = [linkerPath, "link", resolvedProvider, finalName, startDir, String(startedAtMs), "--keep-name"];
      const linker = spawn(NODE_BIN, linkArgs, { detached: true, stdio: "ignore" });
      linker.unref();
    }
  }

  return {
    name: finalName,
    provider: resolvedProvider,
    model: resolvedModel || "",
    effort: resolvedEffort || "",
    cwd: startDir.replace(os.homedir(), "~"),
  };
}

export function restartFreshSession({ provider, name, model, effort, cwd }) {
  const safeName = name ? validateSessionName(name) : null;
  if (safeName) {
    try {
      runTmux(["kill-session", "-t", `=${safeName}`]);
    } catch {
      // Ignore if session already exited.
    }
    saveSessionMeta(safeName, null);
  }
  return createSession({
    name: safeName || undefined,
    provider,
    model,
    effort,
    cwd,
  });
}

export function capturePane(name, historyLines = 250) {
  validateSessionName(name);
  return runTmux(["capture-pane", "-t", name, "-p", "-e", "-J", "-S", `-${historyLines}`]);
}

export function capturePlainPane(name, historyLines = 45) {
  validateSessionName(name);
  return runTmux(["capture-pane", "-t", name, "-p", "-J", "-S", `-${historyLines}`]);
}

function cleanQueuedLine(raw) {
  return String(raw || "")
    .replace(/\s*\((?:alt\+m|esc|ctrl\+[a-z]|tab|press\s+(?:up|↑))[^)]*\)\s*$/i, "")
    .trim();
}

function readCodexQueuePreview(lines) {
  const items = [];
  let inQueue = false;
  let current = null;

  for (const line of lines) {
    // Codex also uses this arrow for conversation recaps and other output.
    if (/^•\s+(?:Queued follow-up inputs\s*$|Messages to be submitted\b)/.test(line)) {
      inQueue = true;
      current = null;
      continue;
    }
    if (!inQueue) continue;
    const entry = line.match(/^ {2}↳\s+(\S.*)$/);
    if (entry) {
      current = { text: entry[1].trimEnd(), truncated: false, source: "pane", canSendNow: false };
      items.push(current);
      continue;
    }
    if (current && /^ {4}\S/.test(line) && !/\sedit last queued message\s*$/.test(line)) {
      const continuation = line.trim();
      if (continuation === "…") current.truncated = true;
      else current.text += ` ${continuation}`;
      continue;
    }
    if (!current && /^ {2}\S/.test(line)) continue;
    inQueue = false;
    current = null;
  }

  return items;
}

export function extractQueuedFromPane(provider, name) {
  if (!name) return [];
  try {
    validateSessionName(name);
    if (provider === "codex") {
      return readCodexQueuePreview(capturePlainPane(name, 0).split("\n"));
    }
    const plain = capturePlainPane(name, 45);
    const lines = plain.split("\n");
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
    const tail = lines.slice(-28);
    if (tail.length === 0) return [];
    const tailJoined = tail.join("\n");
    const hasQueueCue =
      /queued\s+message|edit\s+queued|alt\+m\s+to\s+send\s+immediately|tab\s+to\s+queue/i.test(tailJoined);

    const items = [];
    if (provider === "agy") {
      let promptIdx = -1;
      for (let i = tail.length - 1; i >= 0; i -= 1) {
        if (/^\s*>\s*/.test(tail[i])) {
          promptIdx = i;
          break;
        }
      }
      const searchEnd = promptIdx > 0 ? promptIdx : tail.length;
      const searchStart = Math.max(0, searchEnd - 14);
      for (let i = searchStart; i < searchEnd; i += 1) {
        const m = tail[i].match(/^\s*[▸▹▶]\s+(.+)$/);
        if (!m) continue;
        const text = cleanQueuedLine(m[1]);
        if (!text) continue;
        items.push({
          text,
          truncated: /(?:\.{3}|…)$/.test(text),
          source: "pane",
          canSendNow: true,
        });
      }
      return items;
    }

    if (provider === "claude" && hasQueueCue) {
      let promptIdx = -1;
      for (let i = tail.length - 1; i >= 0; i -= 1) {
        if (/^\s*[❯>]\s*/.test(tail[i])) {
          promptIdx = i;
          break;
        }
      }
      const searchEnd = promptIdx > 0 ? promptIdx : tail.length;
      const searchStart = Math.max(0, searchEnd - 12);
      for (let i = searchStart; i < searchEnd; i += 1) {
        const m = tail[i].match(/^\s*[▸▹❯>›]\s+(.+)$/);
        if (!m) continue;
        const text = cleanQueuedLine(m[1]);
        if (!text) continue;
        items.push({
          text,
          truncated: /(?:\.{3}|…)$/.test(text),
          source: "pane",
          canSendNow: false,
        });
      }
      return items;
    }

    return [];
  } catch {
    return [];
  }
}

const SHELL_COMMANDS = new Set(["zsh", "bash", "sh", "fish", "dash", "tcsh", "ksh"]);

function providerDisplayName(provider) {
  if (provider === "claude") return "Claude";
  if (provider === "codex") return "Codex";
  if (provider === "agy") return "Antigravity";
  return "Agent";
}

function isProviderCommand(provider, command) {
  const cmd = String(command || "").trim().toLowerCase();
  if (!cmd || SHELL_COMMANDS.has(cmd)) return false;
  if (provider === "codex") return cmd === "codex";
  if (provider === "agy") return cmd === "agy" || cmd === "node" || cmd === "python3";
  if (provider === "claude") {
    return cmd === "claude" || cmd === "node" || cmd === "python3" || /^\d+\.\d+/.test(cmd);
  }
  return true;
}

function lastPaneErrorLine(name) {
  try {
    const lines = capturePlainPane(name, 20)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (/^[➜$%❯>]/.test(line)) continue;
      if (line.length > 4) return line.slice(0, 140);
    }
  } catch {
    // Ignore pane capture errors.
  }
  return "";
}

async function waitForAgentInput(name, provider) {
  const label = providerDisplayName(provider);
  const deadline = Date.now() + 15_000;
  const format = "#{pane_id}\t#{pane_current_command}\t#{bracket_paste_flag}\t#{pane_in_mode}\t#{session_created}";
  while (Date.now() < deadline) {
    let raw = "";
    try {
      raw = runTmux(["display-message", "-p", "-t", `=${name}:`, format]).trim();
    } catch {
      throw new Error(`The ${label} session is no longer open.`);
    }
    const [paneId, command, bracketedPaste, inMode, createdStr] = raw.split("\t");
    if (!paneId) throw new Error(`The ${label} session is no longer open.`);
    if (isProviderCommand(provider, command) && bracketedPaste === "1") {
      if (inMode === "1") throw new Error(`Exit copy mode in the ${label} terminal before sending.`);
      return paneId;
    }
    const createdMs = (Number(createdStr) || 0) * 1000;
    const cmdLower = String(command || "").trim().toLowerCase();
    if (SHELL_COMMANDS.has(cmdLower) && createdMs > 0 && Date.now() - createdMs >= 4000) {
      const detail = lastPaneErrorLine(name);
      const suffix = detail ? ` (${detail})` : "";
      throw new Error(`The ${label} session is not running${suffix}. Open raw terminal or start a new session.`);
    }
    await delay(100);
  }
  throw new Error(`${label} is not ready to receive input yet. Check the terminal and try again.`);
}

export async function sendText(name, text, pressEnter = true, provider, submitKey = "Enter") {
  validateSessionName(name);
  const str = String(text ?? "").replace(/\r\n?/g, "\n");
  const codex = provider === "codex";
  const isAgent = provider === "claude" || provider === "codex" || provider === "agy";
  const target = isAgent ? await waitForAgentInput(name, provider) : name;
  const isMultiline = str.includes("\n");
  if (str.length > 0) {
    if (isAgent || isMultiline || str.length > 200) {
      const bufName = `ah-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      execFileSync(TMUX, ["load-buffer", "-b", bufName, "-"], {
        input: str,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 5000,
      });
      runTmux(["paste-buffer", "-p", "-d", "-b", bufName, "-t", target]);
      if (pressEnter) {
        const settleMs = codex
          ? Math.min(200, Math.floor(str.length / 40))
          : Math.min(400, 100 + Math.floor(str.length / 20));
        if (settleMs > 0) await delay(settleMs);
      }
    } else {
      runTmux(["send-keys", "-t", target, "-l", "--", str]);
    }
  }
  if (pressEnter) {
    runTmux(["send-keys", "-t", target, submitKey]);
  }
}

export function sendKey(name, key) {
  validateSessionName(name);
  if (!ALLOWED_KEYS.has(key)) {
    throw new Error(`Key not allowed: ${key}`);
  }
  runTmux(["send-keys", "-t", name, key]);
}

export function sendQueuedImmediately(provider, name) {
  validateSessionName(name);
  if (provider === "agy") {
    runTmux(["send-keys", "-t", name, "Up"]);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 110);
    runTmux(["send-keys", "-t", name, "M-m"]);
    return true;
  }
  return false;
}

export function resumeExternalSession({
  provider,
  sessionId,
  name,
  cwd,
  title,
  model,
  effort,
  forceRestart = false,
}) {
  const safeId = String(sessionId || "").trim();
  if (!/^[a-zA-Z0-9._-]{4,80}$/.test(safeId)) {
    throw new Error("Invalid sessionId.");
  }
  const baseName = (name || `${provider}-${safeId.slice(0, 6)}`)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  const existing = new Set(listSessions().map((s) => s.name));
  const finalName = baseName || `${provider}-session`;
  validateSessionName(finalName);

  const prevMeta = getSessionMeta(finalName) || {};
  const nextModel = model ?? prevMeta.model ?? "";
  const nextEffort = effort ?? prevMeta.effort ?? "";

  if (existing.has(finalName) && !forceRestart) {
    saveSessionMeta(finalName, {
      ...prevMeta,
      provider,
      sessionId: safeId,
      cwd: cwd || prevMeta.cwd || os.homedir(),
      title: title || prevMeta.title || finalName,
      model: nextModel,
      effort: nextEffort,
    });
    return { name: finalName, reused: true };
  }

  const holders = liveHolders(provider, safeId).filter((h) => !(forceRestart && h.tmux === finalName));
  const heldInTmux = holders.find((h) => h.tmux);
  if (heldInTmux && !forceRestart) {
    saveSessionMeta(heldInTmux.tmux, {
      ...(getSessionMeta(heldInTmux.tmux) || {}),
      provider,
      sessionId: safeId,
      cwd: cwd || prevMeta.cwd || os.homedir(),
      title: title || prevMeta.title || heldInTmux.tmux,
    });
    return { name: heldInTmux.tmux, reused: true };
  }
  if (holders.length > 0) {
    throw new Error(
      `This conversation is already open in ${holders.map(describeHolder).join(", ")}. Close it there first to avoid running two copies of the same session.`,
    );
  }

  if (existing.has(finalName) && forceRestart) {
    try {
      runTmux(["kill-session", "-t", finalName]);
    } catch {
      // Ignore if already exited.
    }
  }

  const resolvedCwd = cwd ? path.resolve(cwd.replace(/^~/, os.homedir())) : DEFAULT_CWD;
  const startDir = fs.existsSync(resolvedCwd) ? resolvedCwd : os.homedir();

  const cmd = buildAgentCommand({
    provider,
    model: nextModel,
    effort: nextEffort,
    sessionId: safeId,
  });
  if (!cmd) {
    throw new Error(`Unknown provider: ${provider}`);
  }

  runTmux(["new-session", "-d", "-s", finalName, "-c", startDir, "-x", "56", "-y", "36"]);
  runTmux(["send-keys", "-t", finalName, "-l", "--", cmd]);
  runTmux(["send-keys", "-t", finalName, "Enter"]);
  saveSessionMeta(finalName, {
    provider,
    sessionId: safeId,
    cwd: startDir,
    title: title || prevMeta.title || finalName,
    model: nextModel,
    effort: nextEffort,
  });
  return { name: finalName, reused: false, cwd: startDir.replace(os.homedir(), "~") };
}

export function resizeSession(name, cols, rows) {
  validateSessionName(name);
  try {
    const attached = Number(runTmux(["display-message", "-p", "-t", name, "#{session_attached}"]).trim()) || 0;
    if (attached > 0) {
      return { cols: 0, rows: 0, skipped: true };
    }
  } catch {
    return { cols: 0, rows: 0, skipped: true };
  }
  const safeCols = Math.max(42, Math.min(200, Math.floor(Number(cols) || 56)));
  const safeRows = Math.max(18, Math.min(80, Math.floor(Number(rows) || 36)));
  try {
    runTmux(["resize-window", "-t", name, "-x", String(safeCols), "-y", String(safeRows)]);
  } catch {
    // Ignore if window size cannot be changed.
  }
  return { cols: safeCols, rows: safeRows };
}

export function killSession(name) {
  validateSessionName(name);
  runTmux(["kill-session", "-t", `=${name}`]);
  saveSessionMeta(name, null);
}
