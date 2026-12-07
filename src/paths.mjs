import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HOME = os.homedir();
export const ROOT_DIR = path.resolve(__dirname, "..");
export const BIN_DIR = path.join(ROOT_DIR, "bin");
export const ASSETS_DIR = path.join(ROOT_DIR, "assets");

export function expandHome(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  if (s === "~") return HOME;
  if (s.startsWith("~/")) return path.join(HOME, s.slice(2));
  return s;
}

export function findBinary(name, candidates = []) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  const envPath = String(process.env.PATH || "");
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return full;
  }
  return name;
}

export const DATA_DIR = path.resolve(expandHome(process.env.AGENT_HUB_HOME || "~/.local/share/agent-hub"));
export const DEFAULT_CWD = path.resolve(expandHome(process.env.AGENT_HUB_DEFAULT_CWD || HOME));
export const PORT = Number(process.env.AGENT_HUB_PORT || process.env.MOBILE_HUB_PORT || 4848);
export const VAPID_SUBJECT = process.env.AGENT_HUB_VAPID_SUBJECT || "mailto:agent-hub@localhost";
export const DELEGATED_RUNS_DIR = path.resolve(
  expandHome(process.env.AGENT_HUB_RUNS_DIR || "~/.local/share/agent-orchestrator/runs"),
);

export const NODE_BIN = process.execPath;
export const CAFFEINATE_BIN = "/usr/bin/caffeinate";

export const TMUX_BIN =
  process.env.AGENT_HUB_TMUX ||
  findBinary("tmux", ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]);

export const TAILSCALE_BIN =
  process.env.AGENT_HUB_TAILSCALE ||
  findBinary("tailscale", [
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
    "/usr/bin/tailscale",
  ]);

export const CLAUDE_BIN =
  process.env.AGENT_HUB_CLAUDE ||
  findBinary("claude", [
    path.join(HOME, ".local/bin/claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ]);

export const CODEX_BIN =
  process.env.AGENT_HUB_CODEX ||
  findBinary("codex", [
    "/opt/homebrew/bin/codex",
    path.join(HOME, ".local/bin/codex"),
    "/usr/local/bin/codex",
  ]);

export const AGY_BIN =
  process.env.AGENT_HUB_AGY ||
  findBinary("agy", [
    path.join(HOME, ".local/bin/agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ]);

export const FFMPEG_BIN =
  process.env.AGENT_HUB_FFMPEG ||
  findBinary("ffmpeg", ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]);

export const WHISPER_BIN =
  process.env.AGENT_HUB_WHISPER ||
  findBinary("whisper-cli", ["/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli", "/usr/bin/whisper-cli"]);

export const WHISPER_SERVER_BIN =
  process.env.AGENT_HUB_WHISPER_SERVER ||
  findBinary("whisper-server", ["/opt/homebrew/bin/whisper-server", "/usr/local/bin/whisper-server", "/usr/bin/whisper-server"]);

export function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  return DATA_DIR;
}

export function dataPath(...segments) {
  return path.join(DATA_DIR, ...segments);
}
