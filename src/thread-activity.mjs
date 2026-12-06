import fs from "node:fs";
import { dataPath, ensureDataDir } from "./paths.mjs";

const stateFile = dataPath("thread-activity.json");
const providers = new Set(["claude", "codex", "agy"]);

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return { baseline: Date.now(), read: {}, notified: {} };
  }
}

const state = loadState();

function saveState() {
  ensureDataDir();
  const temp = `${stateFile}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temp, stateFile);
}

if (!fs.existsSync(stateFile)) saveState();

function keyFor({ provider, id }) {
  return `${provider}:${id}`;
}

export function readAt(thread) {
  return Math.max(state.baseline, state.read[keyFor(thread)] || 0);
}

export function acknowledgeThreads(updates) {
  if (!Array.isArray(updates) || updates.length > 200) throw new Error("Invalid read status payload.");
  let changed = false;
  for (const thread of updates) {
    if (
      !thread ||
      !providers.has(thread.provider) ||
      !/^[a-zA-Z0-9._-]{4,80}$/.test(thread.id || "") ||
      !Number.isSafeInteger(thread.readyAtMs) ||
      thread.readyAtMs <= 0 ||
      thread.readyAtMs > Date.now()
    ) {
      continue;
    }
    if (thread.readyAtMs <= readAt(thread)) continue;
    state.read[keyFor(thread)] = thread.readyAtMs;
    changed = true;
  }
  if (changed) saveState();
}

export function takeNotificationFor(thread, now) {
  if (thread.kind !== "main" || thread.hidden || !thread.readyAtMs) return false;
  const read = readAt(thread);
  const age = now - thread.readyAtMs;
  if (thread.readyAtMs <= read || age < 12_000 || age > 5 * 60_000) return false;
  const key = keyFor(thread);
  if ((state.notified[key] || 0) > read) return false;
  state.notified[key] = thread.readyAtMs;
  saveState();
  return true;
}
