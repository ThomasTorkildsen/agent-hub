#!/usr/bin/env node
import { collectAllUsage, formatResetClock, formatTimeRemaining, progressBar } from "../src/usage.mjs";

const args = new Set(process.argv.slice(2));
const force = args.has("--refresh") || args.has("-r");
const asJson = args.has("--json");

const data = await collectAllUsage({ force });

if (asJson) {
  console.log(JSON.stringify(data, null, 2));
  process.exit(0);
}

for (const provider of data.providers) {
  const metaParts = [provider.meta?.email, provider.meta?.plan].filter(Boolean);
  const metaText = metaParts.length > 0 ? ` (${metaParts.join(" · ")})` : "";
  const stale = provider.stale ? " [cache]" : "";
  console.log(`\n${provider.name} — ${provider.provider}${metaText}${stale}`);
  if (provider.error) {
    console.log(`  ! ${provider.error}`);
  }
  for (const w of provider.windows) {
    const bar = progressBar(w.usedPercent, 12);
    const rem = formatTimeRemaining(w.resetsAt);
    const clock = formatResetClock(w.resetsAt);
    const resetText = rem ? `resets in ${rem} (${clock})` : "no active reset";
    console.log(
      `  ${w.label.padEnd(26)} ${bar} ${String(w.usedPercent).padStart(3)}% used (${String(w.remainingPercent).padStart(3)}% left)  ${resetText}`,
    );
  }
  if (provider.bankedResets) {
    const expRem = formatTimeRemaining(provider.bankedResets.nextExpiresAt);
    const expClock = formatResetClock(provider.bankedResets.nextExpiresAt);
    const expText = expRem ? `  expires in ${expRem} (${expClock})` : "";
    console.log(
      `  ${"Banked resets".padEnd(26)} ${provider.bankedResets.available} available (${provider.bankedResets.applicableNow} usable now)${expText}`,
    );
  }
}
console.log("");
