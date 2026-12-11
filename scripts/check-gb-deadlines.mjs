import { appendFile, readFile } from "node:fs/promises";
import { geonDeadlineCoverage, coverageDiscordPayload } from "./gb-deadline-coverage.mjs";
import { probeGeonDeadlineDetails } from "./gb-deadline-detail.mjs";
import { fetchProductCatalog, findExactProductUrl } from "./lib/keepodd-events.mjs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { dueGbReminders, discordGbReminder, reservedState, sentState, validateReminderState, shouldSkipEarlyScheduledGbReminder } from "./gb-deadline-core.mjs";

 const STATE_BRANCH = "gb-reminder-state";
const STATE_FILE = "gb-deadline-state.json";
const GEON_RELEASE_PATH = process.env.GEON_RELEASE_STATE_PATH || "geonworks-release-state.json";
const SWAGKEYS_PATH = process.env.SWAGKEYS_STATE_PATH || "swagkeys-state.json";
const SOURCE_WEBHOOK_SECRETS = Object.freeze({
  GEONWORKS: ["GEONWORKS_DISCORD_WEBHOOK_URL"],
  SWAGKEYS: ["SWAGKEYS_DISCORD_WEBHOOK_URL", "SWG_DISCORD_WEBHOOK_URL"],
});
function expectEnvironment(name) {
  const value = (process.env[name] || "").trim();
  if (!value) throw new Error(`GitHub secret/environment ${name} is missing`);
  return value;
}

async function fetchJson(url, options = {}, label = "Request") {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${label} HTTP ${res.status}${data?.code ? ` (${data.code})` : ""}`);
  return data;
}

async function readVerifiedSchedule(path, label) {
  const data = JSON.parse(await readFile(path, "utf8"));
  if (!data || data.version !== 1) throw new Error(`Invalid ${label} watcher-state snapshot`);
  return data;
}

function githubApiUrl(repo) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("Invalid GITHUB_REPOSITORY");
  return `https://api.github.com/repos/${repo}/contents/${STATE_FILE}`;
}

async function readReminderState(repo, token) {
  const url = new URL(githubApiUrl(repo));
  url.searchParams.set("ref", STATE_BRANCH);
  const result = await fetchJson(url.toString(), {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  }, "GitHub reminder state (initialize gb-reminder-state branch and file first)");
  if (typeof result?.sha !== "string" || typeof result.content !== "string") throw new Error("GitHub reminder state file is missing or invalid");
  const state = validateReminderState(JSON.parse(Buffer.from(result.content.replace(/\s/g, ""), "base64").toString("utf8")));
  return { state, sha: result.sha };
}

async function writeReminderState(repo, token, state, sha, label) {
  validateReminderState(state);
  const data = await fetchJson(githubApiUrl(repo), {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: `state(keyboard-alert): GB deadline ${label}`,
      content: Buffer.from(JSON.stringify(state, null, 2) + "\n").toString("base64"),
      branch: STATE_BRANCH,
      sha,
    }),
  }, "GitHub reminder state commit");
  const nextSha = data?.content?.sha;
  if (!nextSha) throw new Error("GitHub reminder state commit response missing file sha");
  return { state, sha: nextSha };
}

function discordWebhookUrl(value, source) {
  const url = new URL(value);
  if (url.protocol !== "https:" || !["discord.com", "discordapp.com"].includes(url.hostname) ||
      !/^\/api\/webhooks\/\d+\/[^/]+\/?$/.test(url.pathname)) {
    throw new Error(`${source} webhook must be an official Discord webhook`);
  }
  url.searchParams.set("wait", "true");
  return url.toString();
}

async function sendDiscordReminder(url, reminder) {
  const body = JSON.stringify(reminder.coverageKind ? coverageDiscordPayload(reminder) : discordGbReminder(reminder));
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return;
    if (response.status === 429 && attempt < 2) {
      const data = await response.json().catch(() => ({}));
      const retryMs = Math.max(1000, Math.min(10_000, Math.ceil(Number(data.retry_after || 1) * 1000)));
      await new Promise(resolve => setTimeout(resolve, retryMs));
      continue;
    }
    throw new Error(`Discord webhook HTTP ${response.status}; reserved entry retained to prevent duplicate sending`);
  }
}

// 성공으로 끝나는 실행에서도 무엇이 빠졌는지 남긴다(이전에는 fallback skip이 success로 숨었다).
async function writeStepSummary({ degradedSources, skippedSources, sourceCounts }) {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (!path || (!degradedSources.length && !skippedSources.length)) return;
  const lines = [
    "### GB closing reminders",
    `- verified due: GEONWORKS ${sourceCounts.GEONWORKS}, SWAGKEYS ${sourceCounts.SWAGKEYS}`,
    ...degradedSources.map((item) => `- ⚠ degraded ${item.source}: stored schedule ${item.dataAgeHours}h old (${item.reason})`),
    ...skippedSources.map((item) => `- ⚠ skipped ${item.source}: ${item.reason}`),
  ];
  try {
    await appendFile(path, `${lines.join("\n")}\n`);
  } catch (error) {
    console.warn(`Keyboard Alert GB step summary write failed: ${error?.message || error}`);
  }
}

export async function runGbDeadlineCheck(now = new Date()) {
  const dryRun = (process.env.DRY_RUN ?? "").trim().toLowerCase() !== "false";
  if (shouldSkipEarlyScheduledGbReminder(now, process.env.GITHUB_EVENT_NAME, dryRun)) {
    console.log("Keyboard Alert GB scheduled backup skipped: before 08:00 KST; no Discord messages or state changes.");
    return { dryRun: false, due: 0, sent: 0, skipped: 0, skipReason: "scheduled-before-primary", degraded: [], skippedSources: [] };
  }
  // Read only the two verified watcher snapshots; no inventory/API lookups.
  // A vendor whose snapshot cannot be read is contained to that vendor.
  const readErrors = new Map();
  const readSource = async (source, path, label) => {
    try {
      return await readVerifiedSchedule(path, label);
    } catch (error) {
      readErrors.set(source, error instanceof Error ? error.message : String(error));
      return null;
    }
  };
  const [geonRelease, swagkeys] = await Promise.all([
    readSource("GEONWORKS", GEON_RELEASE_PATH, "GEONWORKS release"),
    readSource("SWAGKEYS", SWAGKEYS_PATH, "SWAGKEYS roadmap"),
  ]);
  // Skipped/degraded 소스는 러너를 실패시키지 않되 워크플로 화면에 경고로 남긴다.
  const degradedSources = [];
  const skippedSources = [];
  const annotate = (level, message) => {
    console.log(`::${level} title=Keyboard Alert GB deadlines::${message.replace(/[\r\n]+/g, " ")}`);
  };
  const due = dueGbReminders(geonRelease, swagkeys, now, {
    onSourceStatus: ({ source, ok, due: count, error, degraded, health }) => {
      if (!ok) {
        const reason = readErrors.get(source) ?? error.message;
        skippedSources.push({ source, reason });
        console.warn(`Keyboard Alert GB ${source} deadline check skipped: ${reason}`);
        annotate("warning", `${source} deadline check skipped: ${reason}`);
        return;
      }
      if (degraded) {
        degradedSources.push({ source, reason: health?.reason ?? "stored schedule", dataAgeHours: health?.dataAgeHours ?? 0 });
        console.warn(`Keyboard Alert GB ${source} deadline check degraded: ${health?.reason ?? "stored schedule"} (${health?.dataAgeHours ?? 0}h old)`);
        annotate("warning", `${source} deadline check used a stored schedule (${health?.dataAgeHours ?? 0}h old); ${count} reminder(s) computed from it`);
      }
      console.log(`Keyboard Alert GB ${source}: ${count} verified due reminder(s).`);
    },
  });
  const sourceCounts = {
    GEONWORKS: due.filter(item => item.source === "GEONWORKS").length,
    SWAGKEYS: due.filter(item => item.source === "SWAGKEYS").length,
  };
  console.log(`Keyboard Alert GB closing check: verified due GEONWORKS=${sourceCounts.GEONWORKS}, SWAGKEYS=${sourceCounts.SWAGKEYS} (KST); degraded=${degradedSources.map((item) => item.source).join(",") || "none"}, skipped=${skippedSources.map((item) => item.source).join(",") || "none"}.`);
  await writeStepSummary({ degradedSources, skippedSources, sourceCounts });
  if (due.length > 50) throw new Error("More than 50 GB reminders due; investigate before sending to prevent floods");

  // Compare the independent GB status schedule with the confirmed release dates.
  // Advisory notices use the existing reserve-before-send ledger, but separate keys.
  // Failure or unexpectedly many gaps must not suppress existing confirmed reminders.
  if (process.env.GEON_GB_STATE_PATH) {
    let coverage;
    try {
      const gb = await readVerifiedSchedule(process.env.GEON_GB_STATE_PATH, "GEONWORKS GB");
      coverage = geonDeadlineCoverage(gb, geonRelease, now);
    } catch (error) {
      coverage = { available: false, reason: error instanceof Error ? error.message : "GB coverage read failed", gaps: [], notices: [] };
    }
    const accepted = coverage.available && coverage.notices.length <= 20 && due.length + coverage.notices.length <= 50;
    const reason = !coverage.available ? coverage.reason : !accepted ? "coverage flood guard; existing confirmed reminders preserved" : null;
    if (reason) annotate("warning", `GEONWORKS deadline coverage: ${reason}`);
    if (accepted) due.push(...coverage.notices);
    // Opt-in, read-only trial. Never use unreviewed HTML dates for a live alert.
    // The scheduled production workflow does not set this flag.
    if (dryRun && process.env.GEON_DETAIL_PROBE === "true" && coverage.available && coverage.gaps.length) {
      try {
        const detailEvidence = await probeGeonDeadlineDetails(coverage.gaps, { fetchProductCatalog, findExactProductUrl, now });
        console.log(`GEON_DEADLINE_DETAIL_SHADOW=${JSON.stringify(detailEvidence)}`);
      } catch {
        annotate("warning", "GEONWORKS deadline detail shadow probe unavailable; existing reminder calculation unchanged");
      }
    }

    console.log(`GEONWORKS deadline coverage: gaps=${coverage.gaps.length}, advisory=${accepted ? coverage.notices.length : 0}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        await appendFile(process.env.GITHUB_STEP_SUMMARY, `\n### GEONWORKS deadline coverage\n- Gaps: ${coverage.gaps.length}\n- Advisory candidates: ${accepted ? coverage.notices.length : 0}\n${reason ? `- Warning: ${String(reason).replace(/[\r\n]+/g, " ")}\n` : ""}`);
      } catch { console.warn("GB coverage summary unavailable"); }
    }
  }


  if (dryRun) {
    for (const item of due) {
      const label = item.coverageKind === "gap" ? "deadline coverage gap" : `${item.coverageKind === "global" ? "global advisory " : ""}${item.offset === 0 ? "today" : `D-${item.offset}`}`;
      console.log(`DRY RUN ${item.source} ${label}: ${item.name} (${item.endDay ?? "local deadline unconfirmed"})`);
    }
    console.log(`DRY RUN: ${due.length} eligible GB reminders; no Discord messages or state changes.`);
    return { dryRun: true, due: due.length, sent: 0, degraded: degradedSources.map((item) => item.source), skippedSources: skippedSources.map((item) => item.source) };
  }

  // Resolve and validate every required webhook before reserving any message.
  const webhooks = {};
  for (const source of new Set(due.map(item => item.source))) {
    const names = SOURCE_WEBHOOK_SECRETS[source];
    if (!names) throw new Error(`Unsupported GB reminder source ${source}`);
    const webhook = names.map(name => (process.env[name] || "").trim()).find(Boolean);
    if (!webhook) throw new Error(`Missing existing Discord webhook secret for ${source}: ${names.join(" / ")}`);
    webhooks[source] = discordWebhookUrl(webhook, source);
  }
  const ghToken = expectEnvironment("GITHUB_TOKEN");
  const repo = expectEnvironment("GITHUB_REPOSITORY");
  let saved = await readReminderState(repo, ghToken);
  let sent = 0, skipped = 0;

  for (const reminder of due) {
    if (Object.hasOwn(saved.state.entries, reminder.key)) {
      skipped++;
      continue;
    }
    // Reserve durably BEFORE posting. A crash or uncertain HTTP result cannot auto-resend an already attempted alert.
    const next = reservedState(saved.state, reminder, now);
    if (!next) { skipped++; continue; }
    saved = await writeReminderState(repo, ghToken, next, saved.sha, "reserve");
    await sendDiscordReminder(webhooks[reminder.source], reminder);
    saved = await writeReminderState(repo, ghToken, sentState(saved.state, reminder.key), saved.sha, "sent");
    sent++;
    // Avoid hitting Discord per-webhook rate limits on busy GB days.
    await new Promise(resolve => setTimeout(resolve, 1200));
  }

  console.log(`Keyboard Alert GB deadline results: sent=${sent}, already-handled=${skipped}.`);
  return { dryRun: false, due: due.length, sent, skipped, degraded: degradedSources.map((item) => item.source), skippedSources: skippedSources.map((item) => item.source) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runGbDeadlineCheck().catch(error => {
    console.error(`Keyboard Alert GB reminder failed: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  });
}
