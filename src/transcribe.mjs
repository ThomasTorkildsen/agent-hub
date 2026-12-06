import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FFMPEG_BIN, WHISPER_BIN, expandHome } from "./paths.mjs";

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

const VOCAB_PROMPT =
  process.env.AGENT_HUB_WHISPER_PROMPT ||
  "Software engineering conversation: Claude, Opus, Sonnet, Haiku, Codex, Antigravity, Gemini, git, PR, worktree, tmux, Tailscale, localhost, Docker, SQL, TypeScript, Python.";

const WHISPER_LANG = process.env.AGENT_HUB_WHISPER_LANG || "auto";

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

export async function transcribeAudioDataUrl(dataUrl) {
  const modelPath = resolveModelPath();
  if (!modelPath) {
    throw new Error(
      "No local Whisper model found. Set AGENT_HUB_WHISPER_MODEL or place a ggml-*.bin model in ~/.local/share/whisper.",
    );
  }
  const match = String(dataUrl || "").match(
    /^data:(?:audio|video|application)\/([^;,]+)(?:;[^,]*)?;base64,(.+)$/i,
  );
  if (!match) {
    throw new Error("Invalid audio format.");
  }

  const id = crypto.randomUUID().slice(0, 8);
  const rawSubtype = match[1].toLowerCase().replace(/^x-/, "").replace(/[^a-z0-9]/g, "").slice(0, 8);
  const extMap = { mpeg: "mp3", mp4: "m4a", webm: "webm", ogg: "ogg", wav: "wav", aac: "aac", m4a: "m4a" };
  const rawExt = extMap[rawSubtype] || rawSubtype || "m4a";
  const inFile = path.join(os.tmpdir(), `agent-hub-in-${id}.${rawExt}`);
  const wavFile = path.join(os.tmpdir(), `agent-hub-wav-${id}.wav`);

  try {
    const buf = Buffer.from(match[2], "base64");
    if (buf.length < 64) {
      throw new Error("Recording was empty.");
    }
    fs.writeFileSync(inFile, buf);

    await execFileAsync(
      FFMPEG_BIN,
      ["-y", "-i", inFile, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavFile],
      { timeout: 30_000 },
    );

    const args = [
      "-m",
      modelPath,
      "-f",
      wavFile,
      "-l",
      WHISPER_LANG,
      "-t",
      "8",
      "--no-prints",
      "--prompt",
      VOCAB_PROMPT,
    ];

    const { stdout } = await execFileAsync(WHISPER_BIN, args, {
      encoding: "utf8",
      timeout: 120_000,
    });

    const text = stdout
      .split("\n")
      .map((line) => line.replace(/^\[[0-9:.]+\s*-->\s*[0-9:.]+\]\s*/g, ""))
      .join(" ")
      .replace(/\[BLANK_AUDIO\]/gi, "")
      .replace(/<\|[^|>]+\|>/g, "")
      .replace(/\s+/g, " ")
      .trim();

    return { text, model: path.basename(modelPath) };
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
