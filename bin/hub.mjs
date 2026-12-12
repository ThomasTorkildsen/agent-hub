#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import qrcode from "qrcode-terminal";
import {
  CAFFEINATE_BIN,
  HOME,
  NODE_BIN,
  PORT,
  ROOT_DIR,
  TAILSCALE_BIN,
  TMUX_BIN,
  dataPath,
  ensureDataDir,
} from "../src/paths.mjs";
import { createSession, listSessions } from "../src/tmux.mjs";

const STATE_PATH = dataPath("state.json");
const TOKEN_PATH = dataPath(".token");
const SERVER_LOG = dataPath("server.log");
const SERVER_PATH = path.join(ROOT_DIR, "src/server.mjs");
const IS_MACOS = process.platform === "darwin";
const LAUNCHCTL_BIN = "/bin/launchctl";
const LAUNCH_AGENT_LABEL = "com.agent-hub.server";
const LAUNCH_AGENT_PLIST = path.join(HOME, "Library/LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
const LAUNCHD_DOMAIN = typeof process.getuid === "function" ? `gui/${process.getuid()}` : "";
const LAUNCHD_TARGET = LAUNCHD_DOMAIN ? `${LAUNCHD_DOMAIN}/${LAUNCH_AGENT_LABEL}` : "";

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function stableNodeBin() {
  let targetReal = NODE_BIN;
  try {
    targetReal = fs.realpathSync(NODE_BIN);
  } catch {
    return NODE_BIN;
  }
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    try {
      if (fs.existsSync(candidate) && fs.realpathSync(candidate) === targetReal) {
        return candidate;
      }
    } catch {
      // Ignore broken symlinks.
    }
  }
  return NODE_BIN;
}

function buildLaunchAgentEnv() {
  const pathParts = [
    ...String(process.env.PATH || "").split(path.delimiter),
    path.join(HOME, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].filter(Boolean);
  const env = {
    HOME,
    LANG: process.env.LANG || "en_US.UTF-8",
    PATH: [...new Set(pathParts)].join(path.delimiter),
    SHELL: process.env.SHELL || "/bin/zsh",
    TAILSCALE_BE_CLI: "1",
    TERM: "xterm-256color",
    USER: process.env.USER || os.userInfo().username,
    AGENT_HUB_PORT: String(PORT),
  };
  for (const [key, value] of Object.entries(process.env)) {
    if ((key.startsWith("AGENT_HUB_") || key.startsWith("MOBILE_HUB_")) && value) {
      env[key] = value;
    }
  }
  return env;
}

function renderLaunchAgentPlist() {
  const env = buildLaunchAgentEnv();
  const envXml = Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(LAUNCH_AGENT_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(stableNodeBin())}</string>
    <string>${xmlEscape(SERVER_PATH)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(ROOT_DIR)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(SERVER_LOG)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(SERVER_LOG)}</string>
</dict>
</plist>
`;
}

function getLaunchAgentInfo() {
  if (!IS_MACOS || !LAUNCHD_TARGET) return { loaded: false, pid: null, state: "unsupported" };
  try {
    const out = execFileSync(LAUNCHCTL_BIN, ["print", LAUNCHD_TARGET], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
    const pidMatch = out.match(/^\s*pid = (\d+)/m);
    const stateMatch = out.match(/^\s*state = (\S+)/m);
    const pid = pidMatch ? Number(pidMatch[1]) : null;
    return {
      loaded: true,
      pid: pid && Number.isFinite(pid) ? pid : null,
      state: stateMatch ? stateMatch[1] : "unknown",
    };
  } catch {
    return { loaded: false, pid: null, state: "unloaded" };
  }
}

function killPidAndWait(pid, timeoutMs = 3000) {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid) && Date.now() < deadline) {
    sleepMs(50);
  }
}

function bootoutLaunchAgent() {
  if (!IS_MACOS || !LAUNCHD_TARGET) return;
  const before = getLaunchAgentInfo();
  if (!before.loaded) return;
  try {
    execFileSync(LAUNCHCTL_BIN, ["bootout", LAUNCHD_TARGET], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
  } catch {
    // May already be unloading.
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const cur = getLaunchAgentInfo();
    if (!cur.loaded && (!before.pid || !isPidAlive(before.pid))) break;
    sleepMs(50);
  }
}

function bootstrapLaunchAgent() {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      execFileSync(LAUNCHCTL_BIN, ["bootstrap", LAUNCHD_DOMAIN, LAUNCH_AGENT_PLIST], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5000,
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      sleepMs(300);
    }
  }
  if (lastErr) {
    const details = `${lastErr.stdout || ""}\n${lastErr.stderr || ""}\n${lastErr.message || ""}`.trim();
    throw new Error(`Failed to bootstrap LaunchAgent (${LAUNCH_AGENT_LABEL}): ${details}`);
  }
  try {
    execFileSync(LAUNCHCTL_BIN, ["enable", LAUNCHD_TARGET], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
  } catch {
    // Already enabled.
  }
}

function startViaLaunchAgent({ forceRestart = false } = {}) {
  ensureDataDir();
  fs.mkdirSync(path.dirname(LAUNCH_AGENT_PLIST), { recursive: true });
  const nextPlist = renderLaunchAgentPlist();
  const prevPlist = fs.existsSync(LAUNCH_AGENT_PLIST) ? fs.readFileSync(LAUNCH_AGENT_PLIST, "utf8") : null;
  const plistChanged = prevPlist !== nextPlist;
  if (plistChanged) {
    fs.writeFileSync(LAUNCH_AGENT_PLIST, nextPlist, { mode: 0o600 });
    fs.chmodSync(LAUNCH_AGENT_PLIST, 0o600);
  }

  const state = readState();
  const info = getLaunchAgentInfo();

  if (!info.loaded) {
    killPidAndWait(state.caffeinatePid);
    killPidAndWait(state.serverPid);
    bootstrapLaunchAgent();
  } else if (forceRestart || plistChanged) {
    bootoutLaunchAgent();
    bootstrapLaunchAgent();
  } else if (!info.pid || !isPidAlive(info.pid)) {
    execFileSync(LAUNCHCTL_BIN, ["kickstart", LAUNCHD_TARGET], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
  }

  const deadline = Date.now() + 5000;
  let serverPid = null;
  let caffeinatePid = null;
  while (Date.now() < deadline) {
    const cur = getLaunchAgentInfo();
    if (cur.pid && isPidAlive(cur.pid)) {
      serverPid = cur.pid;
      const st = readState();
      if (st.serverPid === serverPid) {
        caffeinatePid = isPidAlive(st.caffeinatePid) ? st.caffeinatePid : null;
        break;
      }
    }
    sleepMs(80);
  }

  if (!serverPid) {
    throw new Error(`LaunchAgent (${LAUNCH_AGENT_LABEL}) did not start. Check ${SERVER_LOG}`);
  }
  return { serverPid, caffeinatePid };
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveState(state) {
  ensureDataDir();
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function ensureToken() {
  if (fs.existsSync(TOKEN_PATH)) {
    const existing = fs.readFileSync(TOKEN_PATH, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  const token = crypto.randomBytes(32).toString("hex");
  ensureDataDir();
  fs.writeFileSync(TOKEN_PATH, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(TOKEN_PATH, 0o600);
  return token;
}

function spawnDetached(cmd, args, logPath) {
  ensureDataDir();
  const out = fs.openSync(logPath, "w");
  const child = spawn(cmd, args, {
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, AGENT_HUB_PORT: String(PORT) },
  });
  child.unref();
  fs.closeSync(out);
  return child.pid;
}

function getTailscaleInfo() {
  try {
    const raw = execFileSync(TAILSCALE_BIN, ["status", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
      env: { ...process.env, TAILSCALE_BE_CLI: "1" },
    });
    const data = JSON.parse(raw);
    const dnsName = String(data.Self?.DNSName || "").replace(/\.$/, "");
    const ip = Array.isArray(data.Self?.TailscaleIPs) ? data.Self.TailscaleIPs[0] : null;
    const state = data.BackendState || "Unknown";
    return { ok: state === "Running" && Boolean(dnsName || ip), state, dnsName, ip };
  } catch (err) {
    return { ok: false, state: "Unavailable", error: err.message };
  }
}

function enableTailscaleServe() {
  try {
    const out = execFileSync(TAILSCALE_BIN, ["serve", "--bg", `http://127.0.0.1:${PORT}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10000,
      env: { ...process.env, TAILSCALE_BE_CLI: "1" },
    });
    return { ok: true, output: out.trim() };
  } catch (err) {
    const combined = `${err.stdout || ""}\n${err.stderr || ""}\n${err.message || ""}`.trim();
    return { ok: false, output: combined };
  }
}

function disableTailscaleServe() {
  try {
    execFileSync(TAILSCALE_BIN, ["serve", "reset"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      env: { ...process.env, TAILSCALE_BE_CLI: "1" },
    });
  } catch {
    // Ignore if not configured.
  }
}

function printLogin(baseUrl, token, showQr = true) {
  const authUrl = `${baseUrl}/?t=${token}`;
  console.log(`\nPrivate Tailscale URL: ${authUrl}`);
  console.log(`Local URL:             http://127.0.0.1:${PORT}/?t=${token}\n`);
  if (showQr) {
    qrcode.generate(authUrl, { small: true });
  }
}

function spawnCaffeinate(serverPid) {
  if (!serverPid || !fs.existsSync(CAFFEINATE_BIN)) return null;
  const child = spawn(CAFFEINATE_BIN, ["-s", "-w", String(serverPid)], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return child.pid;
}

function stopHub() {
  const state = readState();
  if (IS_MACOS) {
    bootoutLaunchAgent();
    if (fs.existsSync(LAUNCH_AGENT_PLIST)) {
      fs.unlinkSync(LAUNCH_AGENT_PLIST);
    }
  }
  for (const key of ["caffeinatePid", "serverPid", "tunnelPid"]) {
    killPidAndWait(state[key]);
  }
  disableTailscaleServe();
  saveState({});
  console.log("Agent Hub stopped (LaunchAgent, Tailscale Serve, and wake lock disabled).");
}

function startHub({ forceRestart = false } = {}) {
  const token = ensureToken();

  let serverPid = null;
  let caffeinatePid = null;
  let managedBy = "detached";

  if (IS_MACOS) {
    const launched = startViaLaunchAgent({ forceRestart });
    serverPid = launched.serverPid;
    caffeinatePid = launched.caffeinatePid;
    managedBy = "launchd";
  } else {
    const state = readState();
    serverPid = isPidAlive(state.serverPid) ? state.serverPid : null;
    if (!serverPid) {
      serverPid = spawnDetached(NODE_BIN, [SERVER_PATH], SERVER_LOG);
    }
    caffeinatePid = isPidAlive(state.caffeinatePid) ? state.caffeinatePid : null;
    if (!caffeinatePid) {
      caffeinatePid = spawnCaffeinate(serverPid);
    }
  }

  const ts = getTailscaleInfo();
  if (!ts.ok) {
    saveState({ ...readState(), serverPid, caffeinatePid, managedBy, startedAt: new Date().toISOString() });
    console.error(`Tailscale is not connected (${ts.state}). Sign in to the Tailscale app first.`);
    console.error(`Server is still running locally at http://127.0.0.1:${PORT}/?t=${token}`);
    process.exit(1);
  }

  const serve = enableTailscaleServe();
  const baseUrl = ts.dnsName ? `https://${ts.dnsName}` : `http://${ts.ip}:${PORT}`;
  if (!serve.ok) {
    console.error("Failed to enable Tailscale HTTPS Serve:\n" + serve.output);
    saveState({
      ...readState(),
      serverPid,
      caffeinatePid,
      managedBy,
      tailscaleUrl: baseUrl,
      serveEnabled: false,
      startedAt: new Date().toISOString(),
    });
    process.exit(1);
  }

  saveState({
    ...readState(),
    serverPid,
    caffeinatePid,
    managedBy,
    tailscaleUrl: baseUrl,
    tailscaleIp: ts.ip,
    serveEnabled: true,
    startedAt: new Date().toISOString(),
  });

  printLogin(baseUrl, token, true);
}

function statusHub(showQr) {
  const state = readState();
  const token = ensureToken();
  const agent = getLaunchAgentInfo();
  const serverPid = agent.loaded && isPidAlive(agent.pid) ? agent.pid : state.serverPid;
  const serverUp = isPidAlive(serverPid);
  const caffUp = isPidAlive(state.caffeinatePid);
  const ts = getTailscaleInfo();
  const mode = agent.loaded ? "LaunchAgent" : "detached";
  const serverStatus = serverUp ? `running (PID ${serverPid}, ${mode})` : "stopped";
  const caffStatus = caffUp ? `active on AC power (caffeinate -s, PID ${state.caffeinatePid})` : "off";
  const tsStatus = ts.ok ? `connected (${ts.dnsName || ts.ip})` : `disconnected (${ts.state})`;
  console.log(`Server:    ${serverStatus}`);
  console.log(`Wake lock: ${caffStatus}`);
  console.log(`Tailscale: ${tsStatus}`);
  if (serverUp && state.tailscaleUrl) {
    printLogin(state.tailscaleUrl, token, showQr);
  } else if (serverUp) {
    console.log(`\nLocal URL: http://127.0.0.1:${PORT}/?t=${token}\n`);
  }
  const sessions = listSessions();
  console.log(`Active tmux sessions (${sessions.length}):`);
  for (const s of sessions) {
    console.log(`  - ${s.name.padEnd(18)} ${s.command.padEnd(12)} ${s.cwd}`);
  }
}

function usage() {
  console.log(`Usage:
  hub start                                  Start private Agent Hub via Tailscale HTTPS and show QR code
  hub stop                                   Stop Agent Hub and disable Tailscale Serve
  hub restart                                Restart Agent Hub server
  hub status [--qr]                          Show status, private link, and active sessions
  hub new <name> [claude|opus|codex|agy|shell] [dir] [--attach]
  hub attach <name>                          Attach your terminal to a tmux session
  hub list                                   List active tmux sessions`);
}

const [cmd, ...rest] = process.argv.slice(2);

if (!cmd || cmd === "help" || cmd === "--help") {
  usage();
  process.exit(0);
}

if (cmd === "start") {
  startHub();
  process.exit(0);
}

if (cmd === "restart") {
  if (IS_MACOS) {
    startHub({ forceRestart: true });
    process.exit(0);
  }
  const state = readState();
  killPidAndWait(state.caffeinatePid);
  killPidAndWait(state.serverPid);
  state.serverPid = null;
  state.caffeinatePid = null;
  saveState(state);
  startHub();
  process.exit(0);
}

if (cmd === "stop") {
  stopHub();
  process.exit(0);
}

if (cmd === "status") {
  statusHub(rest.includes("--qr") || rest.includes("-q"));
  process.exit(0);
}

if (cmd === "list" || cmd === "ls") {
  const sessions = listSessions();
  if (!sessions.length) {
    console.log("No active tmux sessions.");
  } else {
    for (const s of sessions) {
      console.log(`${s.name.padEnd(20)} ${s.command.padEnd(12)} ${s.cwd}`);
    }
  }
  process.exit(0);
}

if (cmd === "new") {
  const attach = rest.includes("--attach") || rest.includes("-a");
  const pos = rest.filter((a) => !a.startsWith("-"));
  const name = pos[0];
  const preset = pos[1] || "claude";
  const cwd = pos[2] || process.cwd();
  if (!name) {
    usage();
    process.exit(1);
  }
  const created = createSession({ name, preset, cwd });
  console.log(`Started session "${created.name}" (${created.provider}) in ${created.cwd}`);
  if (attach) {
    execFileSync(TMUX_BIN, ["attach", "-t", name], { stdio: "inherit" });
  }
  process.exit(0);
}

if (cmd === "attach" || cmd === "a") {
  const name = rest[0];
  if (!name) {
    usage();
    process.exit(1);
  }
  execFileSync(TMUX_BIN, ["attach", "-t", name], { stdio: "inherit" });
  process.exit(0);
}

usage();
process.exit(1);
