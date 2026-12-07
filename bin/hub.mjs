#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import qrcode from "qrcode-terminal";
import {
  CAFFEINATE_BIN,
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
  for (const key of ["caffeinatePid", "serverPid", "tunnelPid"]) {
    if (isPidAlive(state[key])) {
      try {
        process.kill(state[key], "SIGTERM");
      } catch {
        // Already exited.
      }
    }
  }
  disableTailscaleServe();
  saveState({});
  console.log("Agent Hub stopped (Tailscale Serve and wake lock disabled).");
}

function startHub() {
  const state = readState();
  const token = ensureToken();

  let serverPid = isPidAlive(state.serverPid) ? state.serverPid : null;
  if (!serverPid) {
    serverPid = spawnDetached(NODE_BIN, [SERVER_PATH], SERVER_LOG);
  }
  let caffeinatePid = isPidAlive(state.caffeinatePid) ? state.caffeinatePid : null;
  if (!caffeinatePid) {
    caffeinatePid = spawnCaffeinate(serverPid);
  }

  const ts = getTailscaleInfo();
  if (!ts.ok) {
    saveState({ serverPid, caffeinatePid, startedAt: new Date().toISOString() });
    console.error(`Tailscale is not connected (${ts.state}). Sign in to the Tailscale app first.`);
    console.error(`Server is still running locally at http://127.0.0.1:${PORT}/?t=${token}`);
    process.exit(1);
  }

  const serve = enableTailscaleServe();
  const baseUrl = ts.dnsName ? `https://${ts.dnsName}` : `http://${ts.ip}:${PORT}`;
  if (!serve.ok) {
    console.error("Failed to enable Tailscale HTTPS Serve:\n" + serve.output);
    saveState({ serverPid, caffeinatePid, tailscaleUrl: baseUrl, serveEnabled: false, startedAt: new Date().toISOString() });
    process.exit(1);
  }

  saveState({
    serverPid,
    caffeinatePid,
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
  const serverUp = isPidAlive(state.serverPid);
  const caffUp = isPidAlive(state.caffeinatePid);
  const ts = getTailscaleInfo();
  console.log(`Server:    ${serverUp ? `running (PID ${state.serverPid})` : "stopped"}`);
  console.log(`Wake lock: ${caffUp ? `active on AC power (caffeinate -s, PID ${state.caffeinatePid})` : "off"}`);
  console.log(`Tailscale: ${ts.ok ? `connected (${ts.dnsName || ts.ip})` : `disconnected (${ts.state})`}`);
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
  const state = readState();
  const prevPid = state.serverPid;
  for (const key of ["caffeinatePid", "serverPid"]) {
    if (isPidAlive(state[key])) {
      try {
        process.kill(state[key], "SIGTERM");
      } catch {
        // Already stopped.
      }
    }
  }
  const deadline = Date.now() + 3000;
  while (prevPid && isPidAlive(prevPid) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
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
