// SWAGKEYS 장기 fallback(저장 데이터 사용) 채팅 알림 — 1단계.
//
// 배경
// - Slow 워크플로는 10분마다 SWAGKEYS 4개 원본을 수집하고, 일부 원본이 실패하면 저장된
//   검증 데이터(fallback)로 계속 돌아간다. 이때 워크플로 자체는 success로 끝난다.
// - swagkeys는 사용자 선택(2026-11-15)에 따라 디스코드 시스템 알림 대상에서 제외돼 있어
//   (system-health.mjs PICKLE_REPORTED_SOURCES) 몇 시간이 지나도 아무 알림이 없다.
// - 그래서 3시간 이상 연속 degraded면 피클 채팅으로 한 번 알리고, episode가 끝나면
//   복구를 한 번 알린다.
//
// 판단 원칙 (ChatGPT 설계 보완 2026-12-03)
// - system-health-slow.json의 updatedAt은 "상태가 바뀐 때"만 갱신되므로 최신 실행 시각이
//   아니다. 이 파일을 신선도 기준으로 쓰면 3시간 알림이 영구 누락될 수 있다. → updatedAt 무시.
// - 신선도는 (1) 최근 완료된 Slow 실행의 결론·종료 시각, (2) 그 실행의 SWAGKEYS 단계 로그
//   (stored fallback 여부·degraded 전이·하드 실패)를 system-health-slow.json의 swagkeys
//   항목과 함께 대조해 판단한다.
// - stale/조회 실패/하드 fail을 "정상 복구"로 해석하지 않는다(모두 hold).
// - 알림 episode의 시계는 degradedSince(PR #40에서 부분 복구에도 유지)를 쓴다.
// - "보낼 대기(pending)"와 "보냄(delivered)" 마커를 분리한다. check 단계는 pending만 남기고,
//   카드 전달이 끝난 실행만 mark --delivered로 완료를 기록한다. 전달 전에 완료를 쓰지 않는다.
import fs from 'node:fs';
import path from 'node:path';

export const DEGRADED_ALERT_AFTER_MS = 3 * 60 * 60 * 1000;
// Slow는 10분 간격. 4~5회 연속 실행을 놓친 상태를 "신선하지 않음"으로 본다.
export const SLOW_RUN_FRESH_WINDOW_MS = 45 * 60 * 1000;
// 전달이 계속 실패하면 매시간 재시도하되, 6회를 넘으면 사용량을 태우지 않고 pending만 남긴다.
export const MAX_DELIVERY_ATTEMPTS = 6;
export const MAX_EPISODES = 30;
export const MARKER_VERSION = 1;

const ACTIONABLE_ACTIONS = new Set(['alert', 'retry-alert', 'recover', 'retry-recover']);
const CLOCK_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

export function isActionableAction(action) {
  return ACTIONABLE_ACTIONS.has(action);
}

export function parseTimeMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function text(value) {
  return String(value ?? '').replace(/\r/g, '').trim();
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function emptyMarker() {
  return { version: MARKER_VERSION, updatedAt: null, episodes: {} };
}

// 손상된 마커 파일(잘린 JSON·잘못된 타입)도 버리지 않고 읽을 수 있는 만큼 살린다.
export function normalizeMarker(raw) {
  const marker = emptyMarker();
  if (!isPlainObject(raw)) return marker;
  marker.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
  if (!isPlainObject(raw.episodes)) return marker;
  for (const [key, value] of Object.entries(raw.episodes)) {
    if (!isPlainObject(value)) continue;
    marker.episodes[key] = clone(value);
  }
  return marker;
}

export function loadMarkerFile(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return emptyMarker();
  }
  return normalizeMarker(raw);
}

export function saveMarkerFile(file, marker) {
  const data = `${JSON.stringify(marker, null, 2)}\n`;
  const dir = path.dirname(file);
  if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/**
 * system-health-slow.json의 swagkeys 항목만 해석한다.
 * updatedAt(파일 전체)은 의도적으로 읽지 않는다 — 상태 변화 시에만 갱신되는 값이다.
 */
export function readSwagkeysHealth(raw) {
  const unknown = {
    available: false,
    reason: 'health-unavailable',
    status: null,
    degraded: false,
    degradedSince: null,
    fallbackSources: [],
    hardFail: false
  };
  if (!isPlainObject(raw) || !isPlainObject(raw.sources)) return unknown;
  const entry = raw.sources.swagkeys;
  if (!isPlainObject(entry)) return { ...unknown, reason: 'health-entry-missing' };

  const degraded = entry.mode === 'degraded' || typeof entry.degradedSince === 'string';
  const degradedSinceMs = parseTimeMs(entry.degradedSince);
  const fallbackSources = Array.isArray(entry.fallbackSources)
    ? entry.fallbackSources.map(text).filter(Boolean)
    : [];
  const consecutiveFailures = Number(entry.consecutiveFailures || 0);
  return {
    available: true,
    reason: '',
    status: typeof entry.status === 'string' ? entry.status : null,
    degraded,
    degradedSince: degradedSinceMs === null ? null : entry.degradedSince,
    fallbackSources,
    hardFail: entry.status === 'fail' || (Number.isFinite(consecutiveFailures) && consecutiveFailures > 0)
  };
}

function flattenSteps(view) {
  const steps = [];
  if (!isPlainObject(view) || !Array.isArray(view.jobs)) return steps;
  for (const job of view.jobs) {
    if (!isPlainObject(job) || !Array.isArray(job.steps)) continue;
    for (const step of job.steps) {
      if (!isPlainObject(step)) continue;
      steps.push({ name: text(step.name), conclusion: text(step.conclusion), job: text(job.name) });
    }
  }
  return steps;
}

/**
 * 최근 Slow 실행 결과를 요약한다. 여기서는 사실만 모으고, 신선도 판정은 decide()에서 한다.
 * raw 형태: { runs: [run list], view: run view jobs, log: "실행 전체 로그 텍스트", lookupError }
 */
export function summarizeSlowRun(raw, nowMs) {
  const unavailable = {
    available: false,
    reason: 'run-lookup-failed',
    detail: '',
    fresh: false,
    freshReason: 'run-lookup-failed',
    runId: null,
    conclusion: null,
    finishedAt: null,
    ageMs: null,
    swagStep: null,
    log: summarizeSwagLog('')
  };
  if (!isPlainObject(raw)) return unavailable;
  if (raw.lookupError) {
    return { ...unavailable, detail: text(raw.lookupError).slice(0, 300) };
  }
  const runs = Array.isArray(raw.runs) ? raw.runs.filter(isPlainObject) : [];
  const completed = runs
    .map((run) => ({
      run,
      finishedMs: parseTimeMs(run.updatedAt) ?? parseTimeMs(run.createdAt)
    }))
    .filter(({ run, finishedMs }) => finishedMs !== null && (text(run.status) === 'completed' || text(run.conclusion)))
    .sort((a, b) => b.finishedMs - a.finishedMs);
  if (!completed.length) return { ...unavailable, available: true, reason: 'no-completed-run', freshReason: 'no-completed-run' };

  const latest = completed[0];
  const conclusion = text(latest.run.conclusion) || 'unknown';
  const runId = latest.run.databaseId ?? null;
  const finishedAt = new Date(latest.finishedMs).toISOString();
  const ageMs = nowMs - latest.finishedMs;

  const view = isPlainObject(raw.view) ? raw.view : null;
  const viewRunId = view?.databaseId ?? null;
  if (!view || (viewRunId !== null && runId !== null && String(viewRunId) !== String(runId))) {
    return {
      ...unavailable,
      available: true,
      reason: 'run-detail-unavailable',
      freshReason: 'run-detail-unavailable',
      runId,
      conclusion,
      finishedAt,
      ageMs,
      log: summarizeSwagLog(raw.log)
    };
  }

  const steps = flattenSteps(view);
  const swagStep = steps.find((step) => /SWAGKEYS/i.test(step.name)) || null;
  const log = summarizeSwagLog(raw.log);

  let freshReason = '';
  if (ageMs < -CLOCK_FUTURE_TOLERANCE_MS) freshReason = 'run-time-invalid';
  else if (ageMs > SLOW_RUN_FRESH_WINDOW_MS) freshReason = 'latest-run-stale';
  else if (conclusion !== 'success') freshReason = 'latest-run-failed';
  else if (!swagStep) freshReason = 'swagkeys-step-missing';
  else if (swagStep.conclusion !== 'success') freshReason = 'swagkeys-step-not-success';
  else if (!log.available) freshReason = 'swag-log-unavailable';

  return {
    available: true,
    reason: '',
    detail: '',
    fresh: freshReason === '',
    freshReason,
    runId,
    conclusion,
    finishedAt,
    ageMs,
    swagStep,
    log
  };
}

/**
 * 한 Slow 실행의 로그에서 SWAGKEYS 수집 상태를 뽑는다.
 * 실제 관측된 줄 모양:
 *   ...Z SWAGKEYS announcement: 업데이트(26.11.20)
 *   ...Z SWAGKEYS announcement: ... (stored fallback)
 *   ...Z SWAGKEYS status rows: 23 (stored fallback)
 *   ...Z [system] SWAGKEYS: degraded fallback; health status preserved as ok
 *   ...Z [system] SWAGKEYS: degraded -> ok
 *   ...Z SWAGKEYS is temporarily unavailable after its built-in retries. ...
 */
export function summarizeSwagLog(logText) {
  const empty = {
    available: false,
    degraded: false,
    degradedRecovered: false,
    hardFail: false,
    roadmapFallback: false,
    statusFallback: false,
    explicitFresh: false
  };
  if (typeof logText !== 'string' || !logText.trim()) return empty;
  const lines = logText.split(/\r?\n/).filter((line) => /SWAGKEYS/i.test(line));
  if (!lines.length) return empty;

  const any = (regex) => lines.some((line) => regex.test(line));
  const announcement = lines.find((line) => /SWAGKEYS announcement:/.test(line)) || '';
  const statusRows = lines.find((line) => /SWAGKEYS status rows:/.test(line)) || '';

  const roadmapFallback = /SWAGKEYS announcement:.*\(stored fallback\)/.test(announcement)
    || /SWAGKEYS announcement:.*stored fallback/.test(announcement);
  const statusFallback = /SWAGKEYS status rows:.*\(stored fallback\)/.test(statusRows)
    || /SWAGKEYS status rows:.*stored fallback/.test(statusRows);
  const degraded = roadmapFallback
    || statusFallback
    || any(/\[system\] SWAGKEYS: degraded fallback/);
  const degradedRecovered = any(/\[system\] SWAGKEYS: degraded -> ok/);
  const hardFail = any(/SWAGKEYS is temporarily unavailable/i)
    || any(/\[system\] SWAGKEYS: .*(fail|failure)/i);

  return {
    available: true,
    degraded,
    degradedRecovered,
    hardFail,
    roadmapFallback,
    statusFallback,
    explicitFresh: Boolean(announcement) && Boolean(statusRows) && !roadmapFallback && !statusFallback && !degraded
  };
}

function episodeKeyFor(degradedSince) {
  return `swagkeys:${degradedSince}`;
}

function openEpisodes(marker) {
  return Object.entries(marker.episodes)
    .filter(([, episode]) => !episode.closedAt && !episode.abandonedAt)
    .sort((a, b) => (parseTimeMs(b[1].degradedSince) ?? 0) - (parseTimeMs(a[1].degradedSince) ?? 0));
}

function pruneEpisodes(marker, nowMs) {
  const entries = Object.entries(marker.episodes);
  if (entries.length <= MAX_EPISODES) return;
  const keep = entries
    .sort((a, b) => {
      const openDiff = Number(Boolean(a[1].closedAt || a[1].abandonedAt)) - Number(Boolean(b[1].closedAt || b[1].abandonedAt));
      if (openDiff !== 0) return openDiff;
      return (parseTimeMs(b[1].degradedSince) ?? 0) - (parseTimeMs(a[1].degradedSince) ?? 0);
    })
    .slice(0, MAX_EPISODES);
  marker.episodes = Object.fromEntries(keep);
  marker.updatedAt = new Date(nowMs).toISOString();
}

function pendingShape(existing, now) {
  return {
    createdAt: existing?.createdAt || now,
    attempts: Number(existing?.attempts || 0) + 1,
    lastAttemptAt: now
  };
}

export function decideDegradedAlert({ health, slowRun, marker, now = new Date().toISOString() } = {}) {
  const nowMs = parseTimeMs(now);
  if (nowMs === null) throw new Error(`Invalid now: ${now}`);
  const next = normalizeMarker(marker);
  const healthInfo = readSwagkeysHealth(health);
  const runInfo = summarizeSlowRun(slowRun, nowMs);
  const evidence = {
    healthStatus: healthInfo.status,
    healthDegradedSince: healthInfo.degradedSince,
    fallbackSources: healthInfo.fallbackSources,
    slowness: runInfo.ageMs === null ? null : Math.round(runInfo.ageMs / 60000),
    runId: runInfo.runId,
    runFinishedAt: runInfo.finishedAt,
    runConclusion: runInfo.conclusion,
    swagStep: runInfo.swagStep ? runInfo.swagStep.conclusion : null,
    log: runInfo.log
  };

  const hold = (reason) => ({ action: 'hold', reason, evidence, marker: next });
  const none = (reason, extra = {}) => ({ action: 'none', reason, evidence, marker: next, ...extra });

  // 1) Slow 실행 자체를 확인할 수 없거나 최신이 아니면 아무것도 판정하지 않는다.
  if (!runInfo.available) return hold(runInfo.reason);
  if (!runInfo.fresh) return hold(runInfo.freshReason);
  if (runInfo.log.hardFail || healthInfo.hardFail) return hold('swagkeys-hard-fail');
  if (!healthInfo.available) return hold(healthInfo.reason);

  const logDegraded = runInfo.log.degraded;
  const logFresh = runInfo.log.explicitFresh;

  if (logDegraded) {
    // 최신 실행이 fallback을 쓰고 있는데 health 상태 파일이 아직 그 전이를 반영하지 못한 경우(push 지연).
    if (!healthInfo.degraded) return hold('state-lag');
    const sinceMs = parseTimeMs(healthInfo.degradedSince);
    if (sinceMs === null || sinceMs > nowMs) return hold('degraded-since-invalid');

    const episodeKey = episodeKeyFor(healthInfo.degradedSince);
    const episode = next.episodes[episodeKey] || { degradedSince: healthInfo.degradedSince, firstSeenAt: now };
    episode.lastSeenAt = now;
    episode.fallbackSources = healthInfo.fallbackSources.length
      ? healthInfo.fallbackSources
      : [...new Set([
        runInfo.log.roadmapFallback ? 'roadmap' : '',
        runInfo.log.statusFallback ? 'status' : ''
      ].filter(Boolean))];
    next.episodes[episodeKey] = episode;

    const ageMs = nowMs - sinceMs;
    const base = {
      episodeKey,
      type: 'degraded',
      degradedSince: healthInfo.degradedSince,
      durationMinutes: Math.max(0, Math.floor(ageMs / 60000)),
      fallbackSources: episode.fallbackSources
    };

    if (ageMs < DEGRADED_ALERT_AFTER_MS) return none('below-threshold', base);
    if (episode.deliveredAlert) return none('already-delivered', base);
    if (Number(episode.pendingAlert?.attempts || 0) >= MAX_DELIVERY_ATTEMPTS) {
      return none('retry-exhausted', { ...base, attempts: episode.pendingAlert.attempts });
    }

    const retrying = Boolean(episode.pendingAlert);
    episode.pendingAlert = pendingShape(episode.pendingAlert, now);
    next.updatedAt = now;
    pruneEpisodes(next, nowMs);
    return {
      action: retrying ? 'retry-alert' : 'alert',
      reason: retrying ? 'retry' : 'threshold-reached',
      evidence,
      marker: next,
      ...base,
      attempts: episode.pendingAlert.attempts
    };
  }

  if (healthInfo.degraded) {
    // 최신 실행은 fallback 흔적이 없는데 상태 파일은 degraded → 서로 어긋나므로 복구로 단정하지 않는다.
    return hold('state-log-mismatch');
  }
  if (!logFresh) return hold('swag-log-inconclusive');

  // 2) 최신 실행이 4개 원본을 fresh로 확인했고 상태 파일도 정상 → episode 종료.
  const [episodeKey, episode] = openEpisodes(next)[0] || [];
  if (!episodeKey) return none('no-episode');

  if (!episode.deliveredAlert) {
    // 3시간을 못 채우고 복구된 episode: 알릴 것이 없으므로 조용히 닫는다(재시작해도 다시 알리지 않음).
    episode.abandonedAt = now;
    episode.abandonedReason = 'recovered-before-alert';
    next.updatedAt = now;
    return {
      action: 'episode-abandoned',
      reason: 'recovered-before-alert',
      evidence,
      marker: next,
      episodeKey,
      type: 'recovered'
    };
  }

  episode.recoveredAt = episode.recoveredAt || now;
  const base = {
    episodeKey,
    type: 'recovered',
    degradedSince: episode.degradedSince,
    durationMinutes: parseTimeMs(episode.degradedSince) === null
      ? null
      : Math.max(0, Math.floor((parseTimeMs(episode.recoveredAt) - parseTimeMs(episode.degradedSince)) / 60000)),
    fallbackSources: episode.fallbackSources
  };
  if (episode.deliveredRecovery) return none('recovery-already-delivered', base);
  if (Number(episode.pendingRecovery?.attempts || 0) >= MAX_DELIVERY_ATTEMPTS) {
    return none('retry-exhausted', { ...base, attempts: episode.pendingRecovery.attempts });
  }

  const retrying = Boolean(episode.pendingRecovery);
  episode.pendingRecovery = pendingShape(episode.pendingRecovery, now);
  next.updatedAt = now;
  pruneEpisodes(next, nowMs);
  return {
    action: retrying ? 'retry-recover' : 'recover',
    reason: retrying ? 'retry' : 'episode-ended',
    evidence,
    marker: next,
    ...base,
    attempts: episode.pendingRecovery.attempts
  };
}

/**
 * 채팅 카드 전달이 실제로 끝난 뒤에만 호출한다. 전달 전에 완료를 쓰면 알림이 영구히 사라진다.
 */
export function markDelivered(marker, { episodeKey, kind, now = new Date().toISOString(), channel = 'chat' } = {}) {
  const nowMs = parseTimeMs(now);
  if (nowMs === null) throw new Error(`Invalid now: ${now}`);
  if (!episodeKey) throw new Error('episodeKey is required');
  if (!['alert', 'recover'].includes(kind)) throw new Error(`Unknown kind: ${kind}`);
  const next = normalizeMarker(marker);
  const episode = next.episodes[episodeKey];
  if (!episode) return { marker: next, updated: false, reason: 'episode-not-found' };

  if (kind === 'alert') {
    if (episode.deliveredAlert) return { marker: next, updated: false, reason: 'already-delivered' };
    episode.deliveredAlert = {
      notifiedAt: now,
      channel,
      attempts: Number(episode.pendingAlert?.attempts || 0) || 1
    };
    delete episode.pendingAlert;
  } else {
    if (episode.deliveredRecovery) return { marker: next, updated: false, reason: 'already-delivered' };
    episode.deliveredRecovery = {
      notifiedAt: now,
      channel,
      attempts: Number(episode.pendingRecovery?.attempts || 0) || 1
    };
    delete episode.pendingRecovery;
    episode.recoveredAt = episode.recoveredAt || now;
    episode.closedAt = now;
  }

  next.updatedAt = now;
  return { marker: next, updated: true, reason: '' };
}

export function summarizeMarker(marker) {
  const normalized = normalizeMarker(marker);
  return {
    updatedAt: normalized.updatedAt,
    episodes: Object.entries(normalized.episodes)
      .map(([key, episode]) => ({
        key,
        degradedSince: episode.degradedSince || null,
        open: !episode.closedAt && !episode.abandonedAt,
        alertDeliveredAt: episode.deliveredAlert?.notifiedAt || null,
        alertPendingAttempts: Number(episode.pendingAlert?.attempts || 0),
        recoveryDeliveredAt: episode.deliveredRecovery?.notifiedAt || null,
        recoveryPendingAttempts: Number(episode.pendingRecovery?.attempts || 0),
        abandonedAt: episode.abandonedAt || null,
        closedAt: episode.closedAt || null
      }))
      .sort((a, b) => String(a.degradedSince).localeCompare(String(b.degradedSince)))
  };
}
