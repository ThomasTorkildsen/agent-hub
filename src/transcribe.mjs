import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { FFMPEG_BIN, PORT, WHISPER_BIN, WHISPER_SERVER_BIN, expandHome } from "./paths.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_MODEL_DIRS = [
  path.join(os.homedir(), ".local/share/whisper"),
  path.join(os.homedir(), "Library/Application Support/whisper"),
  path.join(os.homedir(), "Library/Application Support/Diktat/Models"),
];

const DEFAULT_MODEL_NAMES = [
  "ggml-large-v3-turbo.bin",
  "ggml-large-v3.bin",
  "ggml-medium.bin",
  "ggml-base.bin",
  "nb-whisper-large.bin",
  "nb-whisper-medium.bin",
];

const DEFAULT_VAD_NAMES = ["silero-v6.2.0.bin", "ggml-silero-v5.1.2.bin", "silero-vad.bin"];

const VOCAB_PROMPT =
  process.env.AGENT_HUB_WHISPER_PROMPT ||
  "Software engineering conversation: Claude, Opus, Fable, Sonnet, Haiku, Codex, Antigravity, Gemini, git, PR, worktree, tmux, Tailscale, localhost, Docker, SQL, TypeScript, Python, Linear, Edda.";

const WHISPER_PORT = Number(process.env.AGENT_HUB_WHISPER_PORT || PORT + 1);
const IDLE_SHUTDOWN_MS = 15 * 60_000;

let serverProc = null;
let serverModelPath = null;
let serverReady = false;
let startingPromise = null;
let idleTimer = null;

function resolveModelPath() {
  const configured = expandHome(process.env.AGENT_HUB_WHISPER_MODEL || "");
  if (configured && fs.existsSync(configured)) return configured;

  for (const dir of DEFAULT_MODEL_DIRS) {
    for (const name of DEFAULT_MODEL_NAMES) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function resolveVadModelPath() {
  const configured = expandHome(process.env.AGENT_HUB_WHISPER_VAD_MODEL || "");
  if (configured && fs.existsSync(configured)) return configured;

  for (const dir of DEFAULT_MODEL_DIRS) {
    for (const name of DEFAULT_VAD_NAMES) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function resolveLanguage(modelPath) {
  if (process.env.AGENT_HUB_WHISPER_LANG) return process.env.AGENT_HUB_WHISPER_LANG;
  if (modelPath && path.basename(modelPath).toLowerCase().startsWith("nb-whisper")) return "no";
  return "auto";
}

function cleanTranscriptText(raw) {
  return String(raw || "")
    .split("\n")
    .map((line) => line.replace(/^\[[0-9:.]+\s*-->\s*[0-9:.]+\]\s*/g, ""))
    .join(" ")
    .replace(/\[BLANK_AUDIO\]/gi, "")
    .replace(/\[(?:MUSIC|MUSIKK|STILLHET|SILENCE|APPLAUSE|LAUGHTER)\]/gi, "")
    .replace(/<\|[^|>]+\|>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildPrompt(extraContext) {
  const ctx = String(extraContext || "").replace(/\s+/g, " ").trim().slice(-220);
  return ctx ? `${VOCAB_PROMPT} ${ctx}` : VOCAB_PROMPT;
}

function bumpIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    stopWhisperServer();
  }, IDLE_SHUTDOWN_MS);
  idleTimer.unref?.();
}

export function stopWhisperServer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  serverReady = false;
  serverModelPath = null;
  const proc = serverProc;
  serverProc = null;
  if (proc && !proc.killed) {
    try {
      proc.kill("SIGTERM");
    } catch {
      // Ignore if already exited.
    }
  }
}

process.once("exit", stopWhisperServer);

function hasWhisperServerBinary() {
  return Boolean(WHISPER_SERVER_BIN && path.isAbsolute(WHISPER_SERVER_BIN) && fs.existsSync(WHISPER_SERVER_BIN));
}

async function ensureWhisperServer(modelPath) {
  if (!hasWhisperServerBinary()) return false;
  if (serverProc && !serverProc.killed && serverReady && serverModelPath === modelPath) {
    bumpIdleTimer();
    return true;
  }
  if (startingPromise) return startingPromise;

  startingPromise = (async () => {
    stopWhisperServer();
    const vadPath = resolveVadModelPath();
    const lang = resolveLanguage(modelPath);
    const args = [
      "-m",
      modelPath,
      "-l",
      lang,
      "-t",
      "8",
      "-bs",
      "1",
      "-bo",
      "1",
      "--no-timestamps",
      "--host",
      "127.0.0.1",
      "--port",
      String(WHISPER_PORT),
    ];
    if (vadPath) {
      args.push("--vad", "-vm", vadPath);
    }

    const child = spawn(WHISPER_SERVER_BIN, args, {
      stdio: ["ignore", "ignore", "ignore"],
    });
    serverProc = child;
    serverModelPath = modelPath;
    serverReady = false;

    child.once("exit", () => {
      if (serverProc === child) {
        serverProc = null;
        serverReady = false;
        serverModelPath = null;
      }
    });

    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (serverProc !== child) return false;
      try {
        const res = await fetch(`http://127.0.0.1:${WHISPER_PORT}/`, {
          signal: AbortSignal.timeout(800),
        });
        if (res.ok || res.status === 404 || res.status === 405) {
          serverReady = true;
          bumpIdleTimer();
          return true;
        }
      } catch {
        // Still booting.
      }
      await delay(150);
    }
    stopWhisperServer();
    return false;
  })().finally(() => {
    startingPromise = null;
  });

  return startingPromise;
}

export function warmWhisperServer() {
  const modelPath = resolveModelPath();
  if (!modelPath) return;
  void ensureWhisperServer(modelPath).catch(() => {});
}

async function convertToWavBuffer(buf, ext) {
  const id = crypto.randomUUID().slice(0, 8);
  const inFile = path.join(os.tmpdir(), `agent-hub-in-${id}.${ext}`);
  const wavFile = path.join(os.tmpdir(), `agent-hub-wav-${id}.wav`);
  try {
    fs.writeFileSync(inFile, buf);
    await execFileAsync(
      FFMPEG_BIN,
      ["-y", "-i", inFile, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavFile],
      { timeout: 30_000 },
    );
    return fs.readFileSync(wavFile);
  } finally {
    try {
      fs.unlinkSync(inFile);
    } catch {
      // Ignore cleanup error.
    }
    try {
      fs.unlinkSync(wavFile);
    } catch {
      // Ignore cleanup error.
    }
  }
}

async function inferWithServer(wavBuf, prompt) {
  const form = new FormData();
  form.append("file", new Blob([wavBuf], { type: "audio/wav" }), "audio.wav");
  form.append("response_format", "text");
  form.append("temperature", "0.0");
  if (prompt) form.append("prompt", prompt);

  const res = await fetch(`http://127.0.0.1:${WHISPER_PORT}/inference`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    throw new Error(`Whisper server error (${res.status}).`);
  }
  bumpIdleTimer();
  return cleanTranscriptText(await res.text());
}

async function inferWithCli(wavBuf, modelPath, prompt) {
  const id = crypto.randomUUID().slice(0, 8);
  const wavFile = path.join(os.tmpdir(), `agent-hub-wav-${id}.wav`);
  try {
    fs.writeFileSync(wavFile, wavBuf);
    const vadPath = resolveVadModelPath();
    const args = [
      "-m",
      modelPath,
      "-f",
      wavFile,
      "-l",
      resolveLanguage(modelPath),
      "-t",
      "8",
      "-bs",
      "1",
      "-bo",
      "1",
      "--no-prints",
      "--prompt",
      prompt,
    ];
    if (vadPath) {
      args.push("--vad", "-vm", vadPath);
    }
    const { stdout } = await execFileAsync(WHISPER_BIN, args, {
      encoding: "utf8",
      timeout: 120_000,
    });
    return cleanTranscriptText(stdout);
  } finally {
    try {
      fs.unlinkSync(wavFile);
    } catch {
      // Ignore cleanup error.
    }
  }
}

function isWavBuffer(buf, mimeType) {
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WAVE") {
    return true;
  }
  return /^audio\/(?:wav|x-wav|wave)\b/i.test(String(mimeType || ""));
}

function extFromMime(mimeType) {
  const match = String(mimeType || "").match(/\/([^;,\s]+)/);
  const rawSubtype = (match ? match[1] : "m4a").toLowerCase().replace(/^x-/, "").replace(/[^a-z0-9]/g, "").slice(0, 8);
  const extMap = { mpeg: "mp3", mp4: "m4a", webm: "webm", ogg: "ogg", wav: "wav", aac: "aac", m4a: "m4a" };
  return extMap[rawSubtype] || rawSubtype || "m4a";
}

export async function transcribeAudioBuffer(buf, mimeType = "audio/wav", { prompt = "" } = {}) {
  const modelPath = resolveModelPath();
  if (!modelPath) {
    throw new Error(
      "No local Whisper model found. Set AGENT_HUB_WHISPER_MODEL or place a ggml-*.bin model in ~/.local/share/whisper.",
    );
  }
  if (!buf || buf.length < 64) {
    throw new Error("Recording was empty.");
  }

  const wavBuf = isWavBuffer(buf, mimeType) ? buf : await convertToWavBuffer(buf, extFromMime(mimeType));
  const fullPrompt = buildPrompt(prompt);

  let text = "";
  if (await ensureWhisperServer(modelPath)) {
    try {
      text = await inferWithServer(wavBuf, fullPrompt);
    } catch {
      stopWhisperServer();
      text = await inferWithCli(wavBuf, modelPath, fullPrompt);
    }
  } else {
    text = await inferWithCli(wavBuf, modelPath, fullPrompt);
  }

  return { text, model: path.basename(modelPath) };
}

export async function transcribeAudioDataUrl(dataUrl, { prompt = "" } = {}) {
  const match = String(dataUrl || "").match(
    /^data:((?:audio|video|application)\/[^;,]+)(?:;[^,]*)?;base64,(.+)$/i,
  );
  if (!match) {
    throw new Error("Invalid audio format.");
  }
  const buf = Buffer.from(match[2], "base64");
  return transcribeAudioBuffer(buf, match[1], { prompt });
}
