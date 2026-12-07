import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AGY_BIN, dataPath, ensureDataDir } from "./paths.mjs";

const execFileAsync = promisify(execFile);
export const CACHE_PATH = dataPath("usage-cache.json");
const CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 12_000;

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  try {
    ensureDataDir();
    fs.writeFileSync(`${filePath}.tmp`, JSON.stringify(data, null, 2));
    fs.renameSync(`${filePath}.tmp`, filePath);
  } catch {
    // Ignore cache write errors.
  }
}

export function formatTimeRemaining(isoOrMs) {
  if (!isoOrMs) return null;
  const targetMs = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(targetMs) || targetMs < 946684800000) return null;
  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) return "now";
  const totalMin = Math.round(diffMs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function formatResetClock(isoOrMs) {
  if (!isoOrMs) return null;
  const targetMs = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(targetMs) || targetMs < 946684800000) return null;
  const date = new Date(targetMs);
  const timeFmt = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return timeFmt.format(date).replace(",", "");
}

export function progressBar(usedPercent, width = 10) {
  const clamped = Math.max(0, Math.min(100, Number(usedPercent) || 0));
  const filled = Math.round((clamped / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function windowDurationLabel(seconds) {
  if (!seconds) return "Quota";
  if (seconds <= 21600) return `${Math.round(seconds / 3600)}-hour quota`;
  if (seconds <= 90000) return "Daily quota";
  if (seconds <= 620000) return "Weekly quota";
  return `${Math.round(seconds / 86400)}-day quota`;
}

function getClaudeAccessToken() {
  try {
    const raw = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 },
    );
    const oauth = JSON.parse(raw).claudeAiOauth;
    if (!oauth?.accessToken || (oauth.expiresAt && oauth.expiresAt <= Date.now())) {
      return null;
    }
    return oauth.accessToken;
  } catch {
    return null;
  }
}

async function fetchClaude(previousCache) {
  const account = readJsonSafe(path.join(os.homedir(), ".claude.json"), {})?.oauthAccount;
  const meta = {
    email: account?.emailAddress || null,
    plan: account?.seatTier || account?.organizationName || null,
  };

  const token = getClaudeAccessToken();
  if (!token) {
    return {
      id: "claude",
      name: "Claude",
      provider: "Anthropic",
      status: "error",
      error: "No valid Claude credentials found in macOS Keychain",
      meta,
      windows: [],
      bankedResets: null,
      extraUsage: null,
      fetchedAt: new Date().toISOString(),
    };
  }

  try {
    const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-code/2.1.322",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const data = await res.json();
    const windows = [];

    if (data.five_hour && data.five_hour.utilization != null) {
      windows.push({
        id: "five_hour",
        label: "5-hour session",
        usedPercent: Math.round(data.five_hour.utilization),
        usedPrecise: data.five_hour.utilization_precise ?? data.five_hour.utilization,
        remainingPercent: Math.max(0, Math.round(100 - data.five_hour.utilization)),
        resetsAt: data.five_hour.resets_at || null,
      });
    }

    if (data.seven_day && data.seven_day.utilization != null) {
      windows.push({
        id: "seven_day",
        label: "Weekly (all models)",
        usedPercent: Math.round(data.seven_day.utilization),
        usedPrecise: data.seven_day.utilization_precise ?? data.seven_day.utilization,
        remainingPercent: Math.max(0, Math.round(100 - data.seven_day.utilization)),
        resetsAt: data.seven_day.resets_at || null,
      });
    }

    if (Array.isArray(data.limits)) {
      for (const limit of data.limits) {
        if (limit.kind === "weekly_scoped" && limit.scope?.model?.display_name) {
          const modelName = limit.scope.model.display_name;
          windows.push({
            id: `weekly_${modelName.toLowerCase()}`,
            label: `${modelName} (weekly)`,
            usedPercent: Math.round(limit.percent),
            usedPrecise: limit.percent_precise ?? limit.percent,
            remainingPercent: Math.max(0, Math.round(100 - limit.percent)),
            resetsAt: limit.resets_at || null,
          });
        }
      }
    }

    const extraUsage = data.extra_usage
      ? {
          enabled: Boolean(data.extra_usage.is_enabled),
          reason: data.extra_usage.disabled_reason || null,
          usedCredits: data.extra_usage.used_credits ?? null,
          monthlyLimit: data.extra_usage.monthly_limit ?? null,
          currency: data.extra_usage.currency || "USD",
        }
      : null;

    return {
      id: "claude",
      name: "Claude",
      provider: "Anthropic",
      status: "ok",
      stale: false,
      error: null,
      meta,
      windows,
      bankedResets: null,
      extraUsage,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (previousCache && previousCache.windows?.length > 0) {
      return {
        ...previousCache,
        stale: true,
        error: `Using cache (${err.message})`,
      };
    }

    return {
      id: "claude",
      name: "Claude",
      provider: "Anthropic",
      status: "error",
      error: err.message,
      meta,
      windows: [],
      bankedResets: null,
      extraUsage: null,
      fetchedAt: new Date().toISOString(),
    };
  }
}

async function fetchCodex(previousCache) {
  const authPath = path.join(os.homedir(), ".codex/auth.json");
  const auth = readJsonSafe(authPath, null);
  const token = auth?.tokens?.access_token;
  const accountId = auth?.tokens?.account_id;

  if (!token) {
    return {
      id: "codex",
      name: "Codex",
      provider: "OpenAI",
      status: "error",
      error: "Missing token in ~/.codex/auth.json",
      meta: {},
      windows: [],
      bankedResets: null,
      extraUsage: null,
      fetchedAt: new Date().toISOString(),
    };
  }

  try {
    const headers = {
      Authorization: `Bearer ${token}`,
      "User-Agent": "codex-cli",
      Accept: "application/json",
    };
    if (accountId) headers["ChatGPT-Account-Id"] = accountId;

    const [res, creditsRes] = await Promise.all([
      fetch("https://chatgpt.com/backend-api/wham/usage", {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
      fetch("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch(() => null),
    ]);

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const data = await res.json();
    let creditsData = null;
    if (creditsRes && creditsRes.ok) {
      try {
        creditsData = await creditsRes.json();
      } catch {
        creditsData = null;
      }
    }
    const windows = [];

    const primary = data.rate_limit?.primary_window;
    if (primary && primary.used_percent != null) {
      windows.push({
        id: "primary",
        label: windowDurationLabel(primary.limit_window_seconds),
        usedPercent: Math.round(primary.used_percent),
        usedPrecise: primary.used_percent,
        remainingPercent: Math.max(0, Math.round(100 - primary.used_percent)),
        resetsAt: primary.reset_at ? new Date(primary.reset_at * 1000).toISOString() : null,
      });
    }

    const secondary = data.rate_limit?.secondary_window;
    if (secondary && secondary.used_percent != null) {
      windows.push({
        id: "secondary",
        label: windowDurationLabel(secondary.limit_window_seconds),
        usedPercent: Math.round(secondary.used_percent),
        usedPrecise: secondary.used_percent,
        remainingPercent: Math.max(0, Math.round(100 - secondary.used_percent)),
        resetsAt: secondary.reset_at ? new Date(secondary.reset_at * 1000).toISOString() : null,
      });
    }

    const review = data.code_review_rate_limit?.primary_window;
    if (review && review.used_percent != null) {
      windows.push({
        id: "code_review",
        label: "Code Review",
        usedPercent: Math.round(review.used_percent),
        usedPrecise: review.used_percent,
        remainingPercent: Math.max(0, Math.round(100 - review.used_percent)),
        resetsAt: review.reset_at ? new Date(review.reset_at * 1000).toISOString() : null,
      });
    }

    const resetCredits = data.rate_limit_reset_credits;
    const availableCredits = Array.isArray(creditsData?.credits)
      ? creditsData.credits
          .filter((c) => c && c.status === "available")
          .map((c) => ({
            id: c.id || null,
            title: c.title || "Full reset",
            grantedAt: c.granted_at || null,
            expiresAt: c.expires_at || null,
          }))
          .sort((a, b) => (Date.parse(a.expiresAt || "") || Infinity) - (Date.parse(b.expiresAt || "") || Infinity))
      : [];
    const bankedResets =
      resetCredits || availableCredits.length > 0
        ? {
            available: resetCredits?.available_count ?? availableCredits.length,
            applicableNow: resetCredits?.applicable_available_count ?? 0,
            nextExpiresAt: availableCredits[0]?.expiresAt || null,
            credits: availableCredits,
          }
        : null;

    const extraUsage = data.credits
      ? {
          enabled: Boolean(data.credits.has_credits || data.credits.unlimited),
          unlimited: Boolean(data.credits.unlimited),
          balance: data.credits.balance ?? "0",
        }
      : null;

    return {
      id: "codex",
      name: "Codex",
      provider: "OpenAI",
      status: "ok",
      stale: false,
      error: null,
      meta: {
        email: data.email || null,
        plan: data.plan_type || null,
        limitReached: Boolean(data.rate_limit?.limit_reached),
      },
      windows,
      bankedResets,
      extraUsage,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (previousCache && previousCache.windows?.length > 0) {
      return {
        ...previousCache,
        stale: true,
        error: `Using cache (${err.message})`,
      };
    }
    return {
      id: "codex",
      name: "Codex",
      provider: "OpenAI",
      status: "error",
      error: err.message,
      meta: {},
      windows: [],
      bankedResets: null,
      extraUsage: null,
      fetchedAt: new Date().toISOString(),
    };
  }
}

function parseAgyTimestamp(raw) {
  const clean = String(raw || "").trim();
  if (!clean || clean.startsWith("1970-01-01")) return null;
  const directMs = Date.parse(clean);
  if (Number.isFinite(directMs) && directMs > 946684800000) {
    return new Date(directMs).toISOString();
  }
  const match = clean.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?:\s+(CET|CEST|UTC))?$/);
  if (!match) return null;
  const [, datePart, timePart, tz] = match;
  let offset = "+01:00";
  if (tz === "CEST") offset = "+02:00";
  if (tz === "UTC") offset = "Z";
  const iso = `${datePart}T${timePart}:00${offset}`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function getAgyEmail() {
  const logPath = path.join(os.homedir(), ".gemini/antigravity-cli/cli.log");
  try {
    const content = fs.readFileSync(logPath, "utf8");
    const matches = [...content.matchAll(/authenticated successfully as ([^\s,]+@[^\s,]+)/g)];
    if (matches.length > 0) return matches[matches.length - 1][1];
    const fallback = [...content.matchAll(/applyAuthResult:\s*email=([^\s,]+@[^\s,]+)/g)];
    if (fallback.length > 0) return fallback[fallback.length - 1][1];
    return null;
  } catch {
    return null;
  }
}

async function fetchAgy(previousCache) {
  const email = getAgyEmail();
  try {
    const { stdout } = await execFileAsync(AGY_BIN, ["usage"], {
      encoding: "utf8",
      timeout: REQUEST_TIMEOUT_MS,
      env: { ...process.env, NO_COLOR: "1" },
    });

    const cleaned = stdout.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\r/g, "\n");
    const windows = [];

    for (const line of cleaned.split("\n")) {
      const match = line.match(
        /^\s*(Gemini Models|Claude and GPT models)\s+(Weekly Limit Remaining|Five Hour Limit Remaining)\s+(\d+)%\s+(.+?)\s*$/i,
      );
      if (!match) continue;
      const [, group, kind, remainingStr, resetRaw] = match;
      const remaining = Number(remainingStr);
      const used = Math.max(0, 100 - remaining);
      const shortGroup = group.toLowerCase().startsWith("gemini") ? "Gemini" : "Claude/GPT (AGY)";
      const shortKind = kind.toLowerCase().includes("weekly") ? "Weekly" : "5-hour";

      windows.push({
        id: `${shortGroup.toLowerCase().replace(/[^a-z]/g, "_")}_${shortKind.toLowerCase().replace(/[^a-z0-9]/g, "_")}`,
        label: `${shortGroup} — ${shortKind}`,
        usedPercent: used,
        usedPrecise: used,
        remainingPercent: remaining,
        resetsAt: parseAgyTimestamp(resetRaw),
      });
    }

    return {
      id: "agy",
      name: "Antigravity",
      provider: "Google",
      status: "ok",
      stale: false,
      error: null,
      meta: { email },
      windows,
      bankedResets: null,
      extraUsage: null,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (previousCache && previousCache.windows?.length > 0) {
      return {
        ...previousCache,
        stale: true,
        error: `Using cache (${err.message})`,
      };
    }
    return {
      id: "agy",
      name: "Antigravity",
      provider: "Google",
      status: "error",
      error: err.message,
      meta: {},
      windows: [],
      bankedResets: null,
      extraUsage: null,
      fetchedAt: new Date().toISOString(),
    };
  }
}

export async function collectAllUsage({ force = false } = {}) {
  const cached = readJsonSafe(CACHE_PATH, null);
  if (!force && cached?.updatedAt && Date.now() - Date.parse(cached.updatedAt) < CACHE_TTL_MS) {
    return { ...cached, fromCache: true };
  }

  const prevById = Object.fromEntries((cached?.providers || []).map((p) => [p.id, p]));
  const [claude, codex, agy] = await Promise.all([
    fetchClaude(prevById.claude),
    fetchCodex(prevById.codex),
    fetchAgy(prevById.agy),
  ]);

  const result = {
    updatedAt: new Date().toISOString(),
    fromCache: false,
    providers: [claude, codex, agy],
  };

  writeJsonSafe(CACHE_PATH, result);
  return result;
}
