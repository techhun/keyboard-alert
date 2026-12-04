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
// 판단 원칙 (ChatGPT 설계 보완 2026-12-03, P1 보완 2026-12-04)
// - system-health-slow.json의 updatedAt은 "상태가 바뀐 때"만 갱신되므로 최신 실행 시각이
//   아니다. 이 파일을 신선도 기준으로 쓰면 3시간 알림이 영구 누락될 수 있다. → updatedAt 무시.
// - 신선도는 (1) 최근 완료된 Slow 실행의 결론·종료 시각, (2) 그 실행의 SWAGKEYS 단계 로그
//   (stored fallback 여부·degraded 전이·하드 실패)를 system-health-slow.json의 swagkeys
//   항목과 함께 대조해 판단한다.
// - stale/조회 실패/하드 fail을 "정상 복구"로 해석하지 않는다(모두 hold).
// - 알림 episode의 시계는 degradedSince(PR #40에서 부분 복구에도 유지)를 쓴다.
// - "보낼 대기(pending)"와 "보냄(delivered)" 마커를 분리한다. check 단계는 pending만 남기고,
//   카드 전달이 끝난 실행만 mark --delivered로 완료를 기록한다. 전달 전에 완료를 쓰지 않는다.
//
// P1 보완(2026-12-04, ChatGPT 독립 반례)
// 1. 마커 파일이 잘리거나 스키마가 깨지면 emptyMarker로 버리지 않고 fail-closed(hold)로 멈춘다.
//    버리면 이미 보낸 episode를 다시 보내게 된다.
// 2. mark는 해당 종류의 pending intent가 있을 때만 완료를 기록한다(intent 토큰 일치 요구).
//    pending 없이 recover를 기록하던 경로를 막는다.
// 3. 전달 재시도가 상한에 닿으면 조용히 멈추지 않고 한 번 운영자 카드(escalate)를 연다.
//    복구 시점에 아직 전달되지 못한 알림이 있으면 '회복 전 종료'로 버리지 않고 복구 카드에
//    미전달 사실을 실어 보낸다.
// 4. episode pruning은 닫힌 이력만 줄이고, 열린/pending episode는 상한을 넘어도 삭제하지 않는다.
// 5. 로그의 fallback 원본과 health의 fallbackSources가 서로 어긋나면(교집합 없음) hold,
//    health 항목 스키마가 비었거나 잘못되면 hold, 로그 어느 원본이든 fallback 흔적이 있으면
//    복구로 단정하지 않는다(schedule fallback 포함).
// 6. 전달 전 동시 실행 중복을 막기 위해 pending에 intent 토큰과 lease를 둔다. lease 동안은
//    다시 카드를 열지 않고(delivery-in-flight), lease가 지난 pending만 retry로 센다.
import fs from 'node:fs';
import path from 'node:path';

export const DEGRADED_ALERT_AFTER_MS = 3 * 60 * 60 * 1000;
// Slow는 10분 간격. 4~5회 연속 실행을 놓친 상태를 "신선하지 않음"으로 본다.
export const SLOW_RUN_FRESH_WINDOW_MS = 45 * 60 * 1000;
// 전달이 계속 실패하면 매시간 재시도하되, 6회를 넘으면 사용량을 태우지 않고 운영자 카드 1회만 연다.
export const MAX_DELIVERY_ATTEMPTS = 6;
// 열린 episode는 지우지 않고, 닫힌 이력만 이 개수 안에서 유지한다.
export const MAX_EPISODES = 30;
export const MARKER_VERSION = 2;
// 카드 전달 실행이 살아 있는 동안(같은 시간대의 다른 실행) 카드를 또 열지 않는 유예 시간.
// check.sh의 최악 소요(증거 수집 + 변동 수집)보다 넉넉해야 한다. check.sh 상단의
// BUDGET 주석과 verification/check_sh_scenarios.py의 정합성 검사가 이 값을 함께 본다.
export const DELIVERY_LEASE_MS = 10 * 60 * 1000;
// 이 시간을 넘긴 lock 파일은 실행이 죽은 것으로 보고 회수한다.
export const MARKER_LOCK_STALE_MS = 15 * 60 * 1000;
// 수집 시점 snapshot이 이보다 오래되면 다른 실행의 증거를 재사용한 것으로 보고 멈춘다.
export const SNAPSHOT_STALE_MS = 30 * 60 * 1000;
// health 파일을 만든 commit 시각이 판정 대상 Slow 실행보다 이만큼 더 뒤면 다른(더 새로운)
// 실행의 자료로 본다(시계 오차 허용치). health는 상태 전이 때만 커밋되므로 더 오래된 것은 정상.
export const HEALTH_PERSIST_SKEW_MS = 10 * 60 * 1000;
// Slow 워크플로의 SWAGKEYS 수집 단계 이름(정확히 일치해야 한다).
export const SWAG_STEP_NAME = 'Check SWAGKEYS roadmap';
const FIXED_SHA_RE = /^[0-9a-f]{40}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

const ACTIONABLE_ACTIONS = new Set(['alert', 'retry-alert', 'recover', 'retry-recover', 'escalate']);
const CLOCK_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const HEALTH_STATUSES = new Set(['ok', 'degraded', 'fail']);
const KNOWN_SOURCES = ['roadmap', 'status', 'reservations', 'instock'];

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
// 파일에서 읽을 때는 inspectMarker/readMarkerFile이 손상 여부를 함께 돌려주고,
// 손상이면 판정 자체를 hold로 멈춘다(이미 보낸 알림 재발 방지).
export function normalizeMarker(raw) {
  const marker = emptyMarker();
  if (!isPlainObject(raw)) return marker;
  marker.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
  if (Number.isFinite(Number(raw.version)) && Number(raw.version) <= MARKER_VERSION) {
    marker.version = Math.max(MARKER_VERSION, Number(raw.version));
  }
  if (isPlainObject(raw.pruned)) marker.pruned = clone(raw.pruned);
  if (isPlainObject(raw.overflow)) marker.overflow = clone(raw.overflow);
  if (!isPlainObject(raw.episodes)) return marker;
  for (const [key, value] of Object.entries(raw.episodes)) {
    if (!isPlainObject(value)) continue;
    marker.episodes[key] = clone(value);
  }
  return marker;
}

/**
 * 마커 스키마 검사. corrupt면 그 내용으로는 아무 판정도 하지 않는다(fail-closed).
 * 읽을 수 있는 episode는 marker에 담아 돌려주므로 상태 확인용으로는 쓸 수 있다.
 */
function inspectPending(pending, label, issues) {
  if (typeof pending.intentId !== 'string' || !pending.intentId.trim()) {
    issues.push({ code: 'pending-intent-missing', detail: label });
  }
  const attempts = Number(pending.attempts);
  if (!Number.isFinite(attempts) || attempts < 0) {
    issues.push({ code: 'pending-attempts-invalid', detail: label });
  }
  if (pending.createdAt !== undefined && pending.createdAt !== null && parseTimeMs(pending.createdAt) === null) {
    issues.push({ code: 'pending-created-at-invalid', detail: label });
  }
  if (pending.leaseUntil !== undefined && pending.leaseUntil !== null && parseTimeMs(pending.leaseUntil) === null) {
    issues.push({ code: 'pending-lease-invalid', detail: label });
  }
}

function inspectDelivered(delivered, label, issues) {
  if (parseTimeMs(delivered.notifiedAt) === null) {
    issues.push({ code: 'delivered-time-invalid', detail: label });
  }
  if (delivered.attempts !== undefined && !Number.isFinite(Number(delivered.attempts))) {
    issues.push({ code: 'delivered-attempts-invalid', detail: label });
  }
}

export function inspectMarker(raw) {
  const issues = [];
  const marker = emptyMarker();
  if (!isPlainObject(raw)) {
    issues.push({ code: 'marker-not-object', detail: typeof raw });
    return { marker, corrupt: true, issues };
  }
  if (raw.version !== undefined && raw.version !== null) {
    const version = Number(raw.version);
    if (!Number.isFinite(version) || version > MARKER_VERSION) {
      issues.push({ code: 'marker-version-unsupported', detail: String(raw.version) });
    }
  }
  if (raw.updatedAt !== undefined && raw.updatedAt !== null && parseTimeMs(raw.updatedAt) === null) {
    issues.push({ code: 'marker-updated-at-invalid' });
  }
  marker.updatedAt = parseTimeMs(raw.updatedAt) === null ? null : raw.updatedAt;
  if (raw.pruned !== undefined && isPlainObject(raw.pruned)) marker.pruned = clone(raw.pruned);
  if (raw.overflow !== undefined && isPlainObject(raw.overflow)) marker.overflow = clone(raw.overflow);

  if (!isPlainObject(raw.episodes)) {
    if (raw.episodes !== undefined) issues.push({ code: 'episodes-not-object', detail: typeof raw.episodes });
    else if (Number(raw.version) === MARKER_VERSION) issues.push({ code: 'episodes-missing' });
    return { marker, corrupt: issues.length > 0, issues };
  }

  for (const [key, value] of Object.entries(raw.episodes)) {
    if (!isPlainObject(value)) {
      issues.push({ code: 'episode-not-object', detail: key });
      continue;
    }
    if (parseTimeMs(value.degradedSince) === null) {
      issues.push({ code: 'episode-degraded-since-invalid', detail: key });
      continue;
    }
    if (!key.startsWith('swagkeys:')) {
      issues.push({ code: 'episode-key-invalid', detail: key });
    } else {
      const keyMs = parseTimeMs(key.slice('swagkeys:'.length));
      if (keyMs === null) issues.push({ code: 'episode-key-invalid', detail: key });
      else if (keyMs !== parseTimeMs(value.degradedSince)) issues.push({ code: 'episode-key-mismatch', detail: key });
    }
    if (value.closedAt !== undefined && value.closedAt !== null) {
      const closedMs = parseTimeMs(value.closedAt);
      if (closedMs === null) issues.push({ code: 'episode-closed-at-invalid', detail: key });
      else if (closedMs < parseTimeMs(value.degradedSince)) issues.push({ code: 'episode-closed-before-start', detail: key });
    }
    if (value.abandonedAt !== undefined && value.abandonedAt !== null && parseTimeMs(value.abandonedAt) === null) {
      issues.push({ code: 'episode-abandoned-at-invalid', detail: key });
    }
    for (const field of ['pendingAlert', 'pendingRecovery', 'deliveredAlert', 'deliveredRecovery', 'pendingEscalate', 'deliveredEscalate']) {
      if (value[field] !== undefined && !isPlainObject(value[field])) {
        issues.push({ code: 'episode-field-invalid', detail: `${key}.${field}` });
      }
    }
    for (const field of ['pendingAlert', 'pendingRecovery', 'pendingEscalate']) {
      if (isPlainObject(value[field])) inspectPending(value[field], `${key}.${field}`, issues);
    }
    for (const field of ['deliveredAlert', 'deliveredRecovery', 'deliveredEscalate']) {
      if (isPlainObject(value[field])) inspectDelivered(value[field], `${key}.${field}`, issues);
    }
    if (isPlainObject(value.pendingEscalate)
      && !['alert', 'recovery'].includes(value.pendingEscalate.source)) {
      issues.push({ code: 'escalate-source-invalid', detail: key });
    }
    if (isPlainObject(value.deliveredAlert) && isPlainObject(value.pendingAlert)) {
      issues.push({ code: 'episode-alert-contradiction', detail: key });
    }
    if (isPlainObject(value.deliveredRecovery) && isPlainObject(value.pendingRecovery)) {
      issues.push({ code: 'episode-recovery-contradiction', detail: key });
    }
    if (isPlainObject(value.deliveredEscalate) && isPlainObject(value.pendingEscalate)) {
      issues.push({ code: 'episode-escalate-contradiction', detail: key });
    }
    marker.episodes[key] = clone(value);
  }
  return { marker, corrupt: issues.length > 0, issues };
}

/**
 * 마커 파일을 상태와 함께 읽는다.
 * status: 'ok' | 'missing'(첫 실행) | 'corrupt'(읽거나 해석할 수 없음 → hold)
 */
export function readMarkerFile(file) {
  if (!file) return { status: 'missing', marker: emptyMarker(), error: '', issues: [] };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'missing', marker: emptyMarker(), error: '', issues: [] };
    return {
      status: 'corrupt',
      marker: emptyMarker(),
      error: String(error?.message || error),
      issues: [{ code: 'marker-read-failed' }]
    };
  }
  if (!raw.trim()) {
    return { status: 'corrupt', marker: emptyMarker(), error: 'empty marker file', issues: [{ code: 'marker-empty' }] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      status: 'corrupt',
      marker: emptyMarker(),
      error: String(error?.message || error),
      issues: [{ code: 'marker-json-invalid' }]
    };
  }
  const inspected = inspectMarker(parsed);
  return {
    status: inspected.corrupt ? 'corrupt' : 'ok',
    marker: inspected.marker,
    error: inspected.corrupt ? 'schema' : '',
    issues: inspected.issues
  };
}

export function loadMarkerFile(file) {
  return readMarkerFile(file).marker;
}

/**
 * 원자적 저장. 임시 파일 이름은 프로세스·시각마다 달라 동시 실행이 서로의 임시 파일을
 * 덮어쓰지 않는다. 저장 자체는 rename으로 끝나므로 중간 상태가 남지 않는다.
 */
export function saveMarkerFile(file, marker) {
  const normalized = normalizeMarker(marker);
  const data = `${JSON.stringify(normalized, null, 2)}\n`;
  const dir = path.dirname(file);
  if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * 마커 read-modify-write를 감싸는 advisory lock. 같은 시간대의 두 실행이 동시에
 * pending을 만들거나 지우지 않게 한다. lock을 못 잡으면 hold로 멈춘다.
 */
export function acquireMarkerLock(file, { now = new Date().toISOString(), staleMs = MARKER_LOCK_STALE_MS } = {}) {
  const release = () => {};
  if (!file) return { acquired: true, lockFile: null, release };
  const lockFile = `${file}.lock`;
  const dir = path.dirname(file);
  if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
  const nowMs = parseTimeMs(now) ?? Date.now();
  const token = `${process.pid}-${nowMs}`;
  const observe = () => {
    try {
      return { raw: fs.readFileSync(lockFile, 'utf8'), stat: fs.statSync(lockFile) };
    } catch {
      return null;
    }
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: now }));
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        acquired: true,
        lockFile,
        release() {
          if (released) return;
          released = true;
          try {
            const held = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
            if (held?.token && held.token !== token) return;
          } catch {
            // 읽을 수 없는 lock은 우리가 만든 것으로 보고 정리한다.
          }
          try {
            fs.unlinkSync(lockFile);
          } catch {
            // 이미 없으면 그만.
          }
        }
      };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        return { acquired: false, reason: 'marker-lock-error', detail: String(error?.message || error), lockFile, release };
      }
      const observed = observe();
      let held = null;
      try {
        held = observed ? JSON.parse(observed.raw) : null;
      } catch {
        held = null;
      }
      const heldMs = parseTimeMs(held?.at) ?? parseTimeMs(held?.atIso)
        ?? (observed ? Math.floor(observed.stat.mtimeMs) : null);
      const ageMs = heldMs === null ? null : nowMs - heldMs;
      const stale = ageMs !== null && ageMs > staleMs;
      const pid = Number(held?.pid);
      const alive = Number.isInteger(pid) && pid > 0 ? isProcessAlive(pid) : null;
      // 살아 있는 pid가 보유한 lock은 두 배로 오래된 경우에만 회수한다(실행 중인 mark/check 보호).
      const reclaimable = stale && (alive !== true || ageMs > staleMs * 2);
      if (attempt < 2 && reclaimable && observed) {
        // 회수 경합: reclaim guard를 잡은 한 프로세스만, 자신이 관찰한 lock 그대로일 때만 지운다.
        // (그 사이 새로 잡힌 lock을 훔치지 않는다.)
        const guardFile = `${lockFile}.reclaim`;
        let guard = null;
        try {
          guard = fs.openSync(guardFile, 'wx');
        } catch {
          guard = null;
        }
        if (guard !== null) {
          try {
            const again = observe();
            if (again && again.raw === observed.raw) {
              try {
                fs.unlinkSync(lockFile);
              } catch {
                // 다른 실행이 먼저 회수했으면 다시 잡아 본다.
              }
            }
          } finally {
            fs.closeSync(guard);
            try {
              fs.unlinkSync(guardFile);
            } catch {
              // 이미 없으면 그만.
            }
          }
          continue;
        }
      }
      return {
        acquired: false,
        reason: 'marker-locked',
        detail: held?.at ? `held since ${held.at}` : 'lock file unreadable',
        lockFile,
        release
      };
    }
  }
  return { acquired: false, reason: 'marker-locked', lockFile, release };
}

/**
 * system-health-slow.json의 swagkeys 항목만 해석한다.
 * updatedAt(파일 전체)은 의도적으로 읽지 않는다 — 상태 변화 시에만 갱신되는 값이다.
 * 스키마가 비었거나 알 수 없는 상태값이면 available=false로 돌려 hold로 이어진다.
 */
export function readSwagkeysHealth(raw) {
  const unknown = {
    available: false,
    reason: 'health-unavailable',
    status: null,
    degraded: false,
    degradedSince: null,
    fallbackSources: [],
    hardFail: false,
    issues: []
  };
  if (!isPlainObject(raw) || !isPlainObject(raw.sources)) return unknown;
  const entry = raw.sources.swagkeys;
  if (!isPlainObject(entry)) return { ...unknown, reason: 'health-entry-missing' };

  const status = typeof entry.status === 'string' ? entry.status : null;
  const issues = [];
  const degraded = entry.mode === 'degraded' || typeof entry.degradedSince === 'string';
  const degradedSinceMs = parseTimeMs(entry.degradedSince);

  // degraded 항목은 system-health.mjs가 mode/degradedSince만 덧붙이고 status·changedAt은
  // 이전 값을 그대로 둔다(첫 상태가 degraded면 status가 없을 수 있다). 그래서 degraded 판정은
  // degradedSince 유효성으로 하고, status는 있을 때만 검사한다.
  if (degraded) {
    if (typeof entry.degradedSince !== 'string' || degradedSinceMs === null) {
      issues.push({ code: 'degraded-since-invalid', detail: String(entry.degradedSince) });
    }
    if (status !== null && !HEALTH_STATUSES.has(status)) issues.push({ code: 'status-invalid', detail: status });
  } else {
    // 정상(ok) 항목은 상태값과 바뀐 시각이 있어야 한다. 빈 항목({})을 정상으로 읽으면
    // 근거 없는 복구 판정이 된다.
    if (status === null || !HEALTH_STATUSES.has(status)) {
      issues.push({ code: 'status-invalid', detail: String(entry.status) });
    } else if (status === 'ok' && parseTimeMs(entry.changedAt) === null) {
      issues.push({ code: 'changed-at-invalid' });
    }
  }
  const fallbackSources = Array.isArray(entry.fallbackSources)
    ? entry.fallbackSources.map(text).filter(Boolean)
    : [];
  const consecutiveFailures = Number(entry.consecutiveFailures || 0);

  return {
    available: issues.length === 0,
    reason: issues.length === 0 ? '' : 'health-schema-invalid',
    status,
    degraded,
    degradedSince: degradedSinceMs === null ? null : entry.degradedSince,
    fallbackSources,
    hardFail: status === 'fail' || (Number.isFinite(consecutiveFailures) && consecutiveFailures > 0),
    issues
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
    attempt: null,
    conclusion: null,
    startedAt: null,
    finishedAt: null,
    createdMs: null,
    finishedMs: null,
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
  const startedMs = parseTimeMs(latest.run.createdAt);
  const startedAt = startedMs === null ? null : new Date(startedMs).toISOString();
  const finishedAt = new Date(latest.finishedMs).toISOString();
  const ageMs = nowMs - latest.finishedMs;
  const listAttempt = Number(latest.run.attempt);

  const view = isPlainObject(raw.view) ? raw.view : null;
  const viewRunId = view?.databaseId ?? null;
  // 실행 상세는 반드시 같은 실행 ID를 스스로 가져야 한다(ID가 없는 상세는 다른 실행일 수 있다).
  if (!view || viewRunId === null || String(viewRunId).length === 0
    || (runId !== null && String(viewRunId) !== String(runId))) {
    return {
      ...unavailable,
      available: true,
      reason: 'run-detail-unavailable',
      freshReason: 'run-detail-unavailable',
      runId,
      attempt: Number.isFinite(listAttempt) ? listAttempt : null,
      conclusion,
      startedAt,
      finishedAt,
      createdMs: startedMs,
      finishedMs: latest.finishedMs,
      ageMs,
      log: summarizeSwagLog(raw.log)
    };
  }
  const viewAttempt = Number(view.attempt);
  if (Number.isFinite(listAttempt) && Number.isFinite(viewAttempt) && listAttempt !== viewAttempt) {
    return {
      ...unavailable,
      available: true,
      reason: 'run-attempt-mismatch',
      freshReason: 'run-attempt-mismatch',
      runId,
      attempt: listAttempt,
      conclusion,
      startedAt,
      finishedAt,
      createdMs: startedMs,
      finishedMs: latest.finishedMs,
      ageMs,
      log: summarizeSwagLog(raw.log)
    };
  }
  const attempt = Number.isFinite(viewAttempt) ? viewAttempt : (Number.isFinite(listAttempt) ? listAttempt : null);
  const viewUpdatedMs = parseTimeMs(view.updatedAt);
  if (viewUpdatedMs !== null && Math.abs(viewUpdatedMs - latest.finishedMs) > 1000) {
    return {
      ...unavailable,
      available: true,
      reason: 'run-detail-mismatch',
      freshReason: 'run-detail-mismatch',
      runId,
      attempt,
      conclusion,
      startedAt,
      finishedAt,
      createdMs: startedMs,
      finishedMs: latest.finishedMs,
      ageMs,
      log: summarizeSwagLog(raw.log)
    };
  }

  const steps = flattenSteps(view);
  // 단계 이름은 정확히 일치해야 한다(다른 이름의 단계를 SWAGKEYS 수집으로 오인하지 않는다).
  const swagStep = steps.find((step) => step.name === SWAG_STEP_NAME) || null;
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
    attempt,
    conclusion,
    startedAt,
    finishedAt,
    createdMs: startedMs,
    finishedMs: latest.finishedMs,
    ageMs,
    swagStep,
    log
  };
}

function stripAnsi(text) {
  return String(text).replace(/\u001b\[[0-9;]*m/g, '');
}

/**
 * `gh run view --log`는 각 줄을 `<job>\t<step>\t<timestamp> <message>`로 준다.
 * 실제 실행 로그에는 (1) 다른 단계의 npm 테스트 이름·Checkout 브랜치 목록에도 "SWAGKEYS"가
 * 들어가고, (2) 워크플로 YAML의 `run:` 블록(echo 'SWAGKEYS is temporarily unavailable…')이
 * `##[group]Run` ~ `##[endgroup]` 사이에 그대로 찍힌다. 그 줄들을 판정에 쓰면 항상 하드 실패로
 * 보이므로, SWAGKEYS 수집 단계 안에서 group 블록을 제외한 줄만 쓴다.
 * step 컬럼이 없는 합성 로그(테스트·수동 캡처)는 전체 줄을 그대로 본다.
 */
function relevantSwagLines(logText) {
  const out = [];
  let inGroup = false;
  let sawStepColumn = false;
  for (const rawLine of logText.split(/\r?\n/)) {
    const match = rawLine.match(/^[^\t]*\t([^\t]+)\t(.*)$/);
    if (match) {
      sawStepColumn = true;
      const step = stripAnsi(match[1]).trim();
      if (step !== SWAG_STEP_NAME) continue;
      const message = match[2];
      if (/##\[group\]Run\b/.test(message)) {
        inGroup = true;
        continue;
      }
      if (inGroup) {
        if (/##\[endgroup\]/.test(message)) inGroup = false;
        continue;
      }
      out.push(message);
      continue;
    }
    if (!sawStepColumn) out.push(rawLine);
  }
  return out
    .map(stripAnsi)
    .filter((line) => /SWAGKEYS/i.test(line))
    // 워크플로 스크립트가 echo로 출력하는 줄(실패 메시지 원문)은 실행 결과가 아니다.
    .filter((line) => !/(^|\s)echo\s+['"]/.test(line));
}

/**
 * 한 Slow 실행의 로그에서 SWAGKEYS 수집 상태를 뽑는다.
 * 실제 관측된 줄 모양(scripts/check-swagkeys.mjs):
 *   ...Z SWAGKEYS announcement: 업데이트(26.11.20)                 ← 로드맵 fresh
 *   ...Z SWAGKEYS announcement: ...(stored fallback)               ← 로드맵 fallback
 *   ...Z SWAGKEYS status rows: 23                                  ← 진행현황 fresh
 *   ...Z SWAGKEYS status rows: 23 (stored fallback)                ← 진행현황 fallback
 *   ...Z SWAGKEYS 예약판매 품목 현황: 45 rows (fresh)               ← 예약판매 fresh
 *   ...Z SWAGKEYS 예약판매 품목 현황 unavailable; reusing 45 stored rows: ...  ← 예약판매 fallback
 *   ...Z SWAGKEYS 일반 품목 입고 현황: fresh data recovered; fallback timer cleared.
 *   ...Z SWAGKEYS roadmap and status table are both using bounded stored fallback for this run.
 *   ...Z [system] SWAGKEYS: degraded fallback; health status preserved as ok
 *   ...Z [system] SWAGKEYS: degraded -> ok
 *   ...Z SWAGKEYS is temporarily unavailable after its built-in retries. ...
 * schedule 원본(예약판매/입고)의 fallback 줄도 반드시 degraded 근거로 읽는다. 놓치면
 * 구조만 정상인 로그를 복구로 오판한다.
 */
export function summarizeSwagLog(logText) {
  const empty = {
    available: false,
    degraded: false,
    degradedRecovered: false,
    hardFail: false,
    roadmapFallback: false,
    statusFallback: false,
    explicitFresh: false,
    fallbackSources: [],
    freshSources: [],
    unattributedFallback: false,
    systemDegraded: false,
    systemRecovered: false
  };
  if (typeof logText !== 'string' || !logText.trim()) return empty;
  const lines = relevantSwagLines(logText);
  if (!lines.length) return empty;

  const fallbackSources = new Set();
  const freshSources = new Set();
  let unattributedFallback = false;
  let systemDegraded = false;
  let systemRecovered = false;
  let hardFail = false;
  let degradedRecovered = false;

  const sourceLabel = (line) => {
    if (/예약판매 품목 현황|reservations/i.test(line)) return 'reservations';
    if (/일반 품목 입고 현황|instock/i.test(line)) return 'instock';
    return '';
  };

  for (const line of lines) {
    if (/SWAGKEYS is temporarily unavailable/i.test(line)
      || /\[system\] SWAGKEYS:.*(fail|failure)/i.test(line)) {
      hardFail = true;
    }
    if (/\[system\] SWAGKEYS: degraded fallback/i.test(line)) systemDegraded = true;
    if (/\[system\] SWAGKEYS: degraded -> ok/i.test(line)) {
      systemRecovered = true;
      degradedRecovered = true;
    }
    if (/roadmap and status table are both using bounded stored fallback/i.test(line)) {
      fallbackSources.add('roadmap');
      fallbackSources.add('status');
      continue;
    }
    if (/SWAGKEYS announcement:/i.test(line)) {
      if (/stored fallback/i.test(line)) fallbackSources.add('roadmap');
      else freshSources.add('roadmap');
      continue;
    }
    if (/SWAGKEYS status rows:/i.test(line)) {
      if (/stored fallback/i.test(line)) fallbackSources.add('status');
      else freshSources.add('status');
      continue;
    }
    const label = sourceLabel(line);
    if (label) {
      if (/fresh data recovered/i.test(line)) {
        freshSources.add(label);
        degradedRecovered = true;
        continue;
      }
      if (/unavailable|stored fallback|reusing/i.test(line)) {
        fallbackSources.add(label);
        continue;
      }
      if (/\(fresh\)|rows \(fresh\)/i.test(line)) {
        freshSources.add(label);
        continue;
      }
    }
    if (/stored fallback|reusing/i.test(line)) unattributedFallback = true;
  }

  const degraded = fallbackSources.size > 0 || unattributedFallback || systemDegraded;
  const explicitFresh = freshSources.has('roadmap')
    && freshSources.has('status')
    && !degraded
    && !unattributedFallback;

  return {
    available: true,
    degraded,
    degradedRecovered,
    hardFail,
    roadmapFallback: fallbackSources.has('roadmap'),
    statusFallback: fallbackSources.has('status'),
    explicitFresh,
    fallbackSources: [...fallbackSources].sort(),
    freshSources: [...freshSources].sort(),
    unattributedFallback,
    systemDegraded,
    systemRecovered
  };
}

function episodeKeyFor(degradedSince) {
  return `swagkeys:${degradedSince}`;
}

function isEpisodeOpen(episode) {
  return !episode.closedAt && !episode.abandonedAt;
}

function openEpisodes(marker) {
  return Object.entries(marker.episodes)
    .filter(([, episode]) => isEpisodeOpen(episode))
    .sort((a, b) => (parseTimeMs(b[1].degradedSince) ?? 0) - (parseTimeMs(a[1].degradedSince) ?? 0));
}

/**
 * 닫힌 이력만 상한 안에서 줄인다. 열린/pending episode는 상한을 넘어도 지우지 않고
 * marker.overflow에 남겨 운영자가 볼 수 있게 한다(P1: 오래된 미완료 pending 삭제 금지).
 */
function pruneEpisodes(marker, nowMs) {
  const entries = Object.entries(marker.episodes);
  if (entries.length <= MAX_EPISODES) {
    if (marker.overflow) delete marker.overflow;
    return;
  }
  const open = entries
    .filter(([, episode]) => isEpisodeOpen(episode))
    .sort((a, b) => (parseTimeMs(b[1].degradedSince) ?? 0) - (parseTimeMs(a[1].degradedSince) ?? 0));
  const closed = entries
    .filter(([, episode]) => !isEpisodeOpen(episode))
    .sort((a, b) => (parseTimeMs(b[1].degradedSince) ?? 0) - (parseTimeMs(a[1].degradedSince) ?? 0));
  const room = Math.max(0, MAX_EPISODES - open.length);
  const keptClosed = closed.slice(0, room);
  const dropped = closed.length - keptClosed.length;
  marker.episodes = Object.fromEntries([...open, ...keptClosed]);
  if (open.length > MAX_EPISODES) {
    marker.overflow = {
      at: new Date(nowMs).toISOString(),
      openEpisodes: open.length,
      note: 'open/pending episodes are never pruned; review state/degraded-alert.json'
    };
  } else if (marker.overflow) {
    delete marker.overflow;
  }
  marker.updatedAt = new Date(nowMs).toISOString();
  if (dropped > 0) {
    marker.pruned = { at: new Date(nowMs).toISOString(), droppedEpisodes: dropped };
  }
}

function pendingShape(existing, now, nowMs, { episodeKey, kind }) {
  const attempts = Number(existing?.attempts || 0) + 1;
  return {
    intentId: `${episodeKey}|${kind}|${attempts}`,
    createdAt: existing?.createdAt || now,
    attempts,
    lastAttemptAt: now,
    leaseUntil: new Date(nowMs + DELIVERY_LEASE_MS).toISOString()
  };
}

function isLeaseActive(pending, nowMs) {
  const leaseMs = parseTimeMs(pending?.leaseUntil);
  return leaseMs !== null && leaseMs > nowMs;
}

export function decideDegradedAlert({
  health,
  slowRun,
  marker,
  markerStatus = 'ok',
  snapshot = null,
  healthDigest = '',
  now = new Date().toISOString()
} = {}) {
  const nowMs = parseTimeMs(now);
  if (nowMs === null) throw new Error(`Invalid now: ${now}`);
  const next = normalizeMarker(marker);
  if (markerStatus === 'corrupt') {
    // 잘린/깨진 마커로 판정하면 이미 보낸 알림을 다시 보낸다. 아무것도 쓰지 않고 멈춘다.
    return {
      action: 'hold',
      reason: 'marker-corrupt',
      evidence: { markerStatus },
      marker: next
    };
  }
  const healthInfo = readSwagkeysHealth(health);
  const runInfo = summarizeSlowRun(slowRun, nowMs);
  const evidence = {
    markerStatus,
    healthStatus: healthInfo.status,
    healthReason: healthInfo.reason,
    healthDegradedSince: healthInfo.degradedSince,
    healthFallbackSources: healthInfo.fallbackSources,
    healthIssues: healthInfo.issues,
    fallbackSources: healthInfo.fallbackSources,
    slowness: runInfo.ageMs === null ? null : Math.round(runInfo.ageMs / 60000),
    runId: runInfo.runId,
    runFinishedAt: runInfo.finishedAt,
    runConclusion: runInfo.conclusion,
    swagStep: runInfo.swagStep ? runInfo.swagStep.conclusion : null,
    log: runInfo.log,
    logFallbackSources: runInfo.log.fallbackSources,
    snapshot: snapshot
      ? {
        runId: snapshot.runId ?? null,
        attempt: snapshot.attempt ?? null,
        healthRef: snapshot.healthRef ?? null,
        healthCommitAt: snapshot.healthCommitAt ?? null,
        collectedAt: snapshot.collectedAt ?? null
      }
      : null
  };

  const hold = (reason, extra = {}) => ({ action: 'hold', reason, evidence, marker: next, ...extra });
  const none = (reason, extra = {}) => ({ action: 'none', reason, evidence, marker: next, ...extra });

  // 재시도 상한을 넘긴 알림/복구 카드를 운영자에게 한 번 더 알리는 카드(escalate).
  // 카드 자체도 pending/intent/lease로 다룬다: 전달 전에 사라진 경우(출력 후 강제 종료)와
  // 전달했는데 mark 전에 끝난 경우를 구분하고, 제한적으로 재시도한다.
  const escalated = ({ episode, episodeKey, base, source, attempts, at }) => {
    const pending = episode.pendingEscalate;
    const delivered = episode.deliveredEscalate;
    const payload = (extra) => ({ ...base, type: 'delivery-failed', escalateSource: source, ...extra });
    if (delivered && delivered.source === source) {
      return none('escalate-already-delivered', payload({ attempts }));
    }
    if (pending && isLeaseActive(pending, nowMs)) {
      return none('delivery-in-flight', payload({
        attempts,
        escalateAttempts: pending.attempts,
        intentId: pending.intentId,
        leaseUntil: pending.leaseUntil
      }));
    }
    if (pending && pending.source === source && Number(pending.attempts || 0) >= MAX_DELIVERY_ATTEMPTS) {
      return none('escalate-retry-exhausted', payload({
        attempts,
        escalateAttempts: pending.attempts,
        intentId: pending.intentId
      }));
    }
    const retrying = Boolean(pending && pending.source === source);
    const nextPending = pendingShape(retrying ? pending : null, at, nowMs, { episodeKey, kind: `escalate:${source}` });
    nextPending.source = source;
    episode.pendingEscalate = nextPending;
    next.updatedAt = at;
    pruneEpisodes(next, nowMs);
    return {
      action: 'escalate',
      reason: retrying ? 'retry-escalate' : (source === 'alert' ? 'alert-retry-exhausted' : 'recovery-retry-exhausted'),
      evidence,
      marker: next,
      ...payload({
        attempts,
        escalateAttempts: nextPending.attempts,
        intentId: nextPending.intentId,
        leaseUntil: nextPending.leaseUntil
      })
    };
  };

  // 1) Slow 실행 자체를 확인할 수 없거나 최신이 아니면 아무것도 판정하지 않는다.
  if (!runInfo.available) return hold(runInfo.reason);
  if (!runInfo.fresh) return hold(runInfo.freshReason);
  // 수집 시점에 묶은 실행·attempt·상태 파일 참조가 다르면 서로 다른 snapshot을 비교한 것이므로 멈춘다.
  // healthRef는 이동하는 ref 이름이 아니라 수집 시점에 고정한 commit SHA여야 한다(다음 fetch로
  // origin/watcher-state가 움직여도 같은 내용을 읽도록).
  if (snapshot) {
    if (snapshot.runId === undefined || snapshot.runId === null || String(snapshot.runId).length === 0) {
      return hold('run-snapshot-missing');
    }
    if (String(snapshot.runId) !== String(runInfo.runId ?? '')) return hold('run-snapshot-mismatch');
    if (!FIXED_SHA_RE.test(String(snapshot.healthRef || ''))) return hold('health-ref-not-fixed');
    const attempt = Number(snapshot.attempt);
    if (snapshot.attempt === undefined || snapshot.attempt === null || snapshot.attempt === ''
      || !Number.isFinite(attempt)) return hold('run-attempt-missing');
    if (runInfo.attempt === null || attempt !== Number(runInfo.attempt)) return hold('run-attempt-mismatch');
    const collectedMs = parseTimeMs(snapshot.collectedAt);
    if (collectedMs === null || collectedMs > nowMs + CLOCK_FUTURE_TOLERANCE_MS) {
      return hold('snapshot-collected-at-invalid');
    }
    if (nowMs - collectedMs > SNAPSHOT_STALE_MS) return hold('snapshot-stale');
    const commitMs = parseTimeMs(snapshot.healthCommitAt);
    if (commitMs === null) return hold('health-commit-missing');
    // health 파일은 상태가 바뀔 때만 다시 커밋된다(system-health transition이 unchanged면 저장 안 함).
    // 따라서 커밋 시각이 판정 대상 실행보다 오래된 것은 정상이다. 더 새로운 실행의 커밋이면
    // 서로 다른 실행의 자료를 섞은 것이므로 멈춘다.
    if (runInfo.finishedMs !== null && commitMs > runInfo.finishedMs + HEALTH_PERSIST_SKEW_MS) {
      return hold('health-persist-newer');
    }
    if (!SHA256_RE.test(String(snapshot.healthSha256 || '')) || !SHA256_RE.test(String(healthDigest || ''))) {
      return hold('health-digest-missing');
    }
    if (String(snapshot.healthSha256).toLowerCase() !== String(healthDigest).toLowerCase()) {
      return hold('health-digest-mismatch');
    }
  }
  if (runInfo.log.hardFail || healthInfo.hardFail) return hold('swagkeys-hard-fail');
  if (!healthInfo.available) return hold(healthInfo.reason);

  const logDegraded = runInfo.log.degraded;
  const logFresh = runInfo.log.explicitFresh;
  const logSources = runInfo.log.fallbackSources;
  const healthSources = healthInfo.fallbackSources;

  if (logDegraded) {
    // 최신 실행이 fallback을 쓰고 있는데 health 상태 파일이 아직 그 전이를 반영하지 못한 경우(push 지연).
    if (!healthInfo.degraded) return hold('state-lag');
    // 두 근거가 서로 다른 원본을 fallback이라고 하면(교집합 없음) 어느 쪽도 믿지 않는다.
    if (logSources.length && healthSources.length) {
      const overlap = logSources.filter((source) => healthSources.includes(source));
      if (!overlap.length) return hold('fallback-source-mismatch');
    }
    const sinceMs = parseTimeMs(healthInfo.degradedSince);
    if (sinceMs === null || sinceMs > nowMs) return hold('degraded-since-invalid');

    const episodeKey = episodeKeyFor(healthInfo.degradedSince);
    const episode = next.episodes[episodeKey] || { degradedSince: healthInfo.degradedSince, firstSeenAt: now };
    episode.lastSeenAt = now;
    episode.fallbackSources = [...new Set([
      ...healthSources,
      ...logSources
    ])];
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

    const pending = episode.pendingAlert;
    if (pending && isLeaseActive(pending, nowMs)) {
      // 같은 시간대의 다른 실행이 카드를 보내는 중이다. attempts를 올리지 않고 비켜준다.
      return none('delivery-in-flight', {
        ...base,
        attempts: pending.attempts,
        intentId: pending.intentId,
        leaseUntil: pending.leaseUntil
      });
    }
    if (pending && Number(pending.attempts || 0) >= MAX_DELIVERY_ATTEMPTS) {
      // 재시도를 조용히 멈추면 사용자는 영원히 모른다. 운영자 카드(escalate)를 연다.
      if (!episode.alertExhaustedAt) episode.alertExhaustedAt = now;
      return escalated({ episode, episodeKey, base, source: 'alert', attempts: pending.attempts, at: now });
    }

    const retrying = Boolean(pending);
    episode.pendingAlert = pendingShape(pending, now, nowMs, { episodeKey, kind: 'alert' });
    next.updatedAt = now;
    pruneEpisodes(next, nowMs);
    return {
      action: retrying ? 'retry-alert' : 'alert',
      reason: retrying ? 'retry' : 'threshold-reached',
      evidence,
      marker: next,
      ...base,
      attempts: episode.pendingAlert.attempts,
      intentId: episode.pendingAlert.intentId,
      leaseUntil: episode.pendingAlert.leaseUntil
    };
  }

  if (healthInfo.degraded) {
    // 최신 실행은 fallback 흔적이 없는데 상태 파일은 degraded → 서로 어긋나므로 복구로 단정하지 않는다.
    return hold('state-log-mismatch');
  }
  if (runInfo.log.unattributedFallback) return hold('swag-log-inconclusive');
  if (!logFresh) return hold('swag-log-inconclusive');

  // 2) 최신 실행이 원본을 fresh로 확인했고 상태 파일도 정상 → episode 종료.
  const [episodeKey, episode] = openEpisodes(next)[0] || [];
  if (!episodeKey) return none('no-episode');

  const alertedOnce = Boolean(episode.deliveredAlert);
  const alertWasDue = alertedOnce || Boolean(episode.pendingAlert) || Boolean(episode.alertExhaustedAt);

  if (!alertWasDue) {
    // 3시간을 못 채우고 복구된 episode: 알릴 것이 없으므로 조용히 닫는다(재시작해도 다시 알리지 않음).
    episode.abandonedAt = now;
    episode.abandonedReason = 'recovered-before-alert';
    next.updatedAt = now;
    pruneEpisodes(next, nowMs);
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
  const recoveredMs = parseTimeMs(episode.recoveredAt);
  const base = {
    episodeKey,
    type: 'recovered',
    degradedSince: episode.degradedSince,
    durationMinutes: parseTimeMs(episode.degradedSince) === null || recoveredMs === null
      ? null
      : Math.max(0, Math.floor((recoveredMs - parseTimeMs(episode.degradedSince)) / 60000)),
    fallbackSources: episode.fallbackSources,
    // 알림을 한 번도 전달하지 못한 채 복구된 경우: '회복 전 종료'로 버리지 않고 카드에 싣는다.
    undeliveredAlert: !alertedOnce
  };
  if (episode.deliveredRecovery) return none('recovery-already-delivered', base);

  // 알림 카드가 아직 전달 중(lease)이면 복구 카드를 먼저 열지 않고 전달 결과를 기다린다.
  if (episode.pendingAlert && isLeaseActive(episode.pendingAlert, nowMs)) {
    return none('alert-delivery-in-flight', {
      ...base,
      attempts: episode.pendingAlert.attempts,
      intentId: episode.pendingAlert.intentId
    });
  }
  // lease가 지난 pendingAlert는 전달 여부를 확인할 수 없다 → 미전달로 간주하고 정리한다.
  // 카드가 실제로 도착했더라도 복구 카드가 미전달 사실을 한 번 더 알리므로 사용자는 놓치지 않는다.
  if (episode.pendingAlert) {
    episode.undeliveredAlertAttempts = Number(episode.pendingAlert.attempts || 0);
    delete episode.pendingAlert;
  }

  const pending = episode.pendingRecovery;
  if (pending && isLeaseActive(pending, nowMs)) {
    return none('delivery-in-flight', { ...base, attempts: pending.attempts, intentId: pending.intentId, leaseUntil: pending.leaseUntil });
  }
  if (pending && Number(pending.attempts || 0) >= MAX_DELIVERY_ATTEMPTS) {
    if (!episode.recoveryExhaustedAt) episode.recoveryExhaustedAt = now;
    return escalated({ episode, episodeKey, base, source: 'recovery', attempts: pending.attempts, at: now });
  }

  const retrying = Boolean(pending);
  episode.pendingRecovery = pendingShape(pending, now, nowMs, { episodeKey, kind: 'recover' });
  next.updatedAt = now;
  pruneEpisodes(next, nowMs);
  return {
    action: retrying ? 'retry-recover' : 'recover',
    reason: retrying
      ? 'retry'
      : (alertedOnce ? 'episode-ended' : 'episode-ended-with-undelivered-alert'),
    evidence,
    marker: next,
    ...base,
    attempts: episode.pendingRecovery.attempts,
    intentId: episode.pendingRecovery.intentId,
    leaseUntil: episode.pendingRecovery.leaseUntil
  };
}

/**
 * 채팅 카드 전달이 실제로 끝난 뒤에만 호출한다. 전달 전에 완료를 쓰면 알림이 영구히 사라진다.
 * 해당 종류의 pending intent가 없으면 기록하지 않는다(P1: pending 없는 recover 완료 기록 금지).
 * intentId를 넘기면 현재 pending과 일치해야 한다(다른 실행의 오래된 mark 차단).
 */
export function markDelivered(marker, { episodeKey, kind, intentId = '', now = new Date().toISOString(), channel = 'chat' } = {}) {
  const nowMs = parseTimeMs(now);
  if (nowMs === null) throw new Error(`Invalid now: ${now}`);
  if (!episodeKey) throw new Error('episodeKey is required');
  if (!['alert', 'recover', 'escalate'].includes(kind)) throw new Error(`Unknown kind: ${kind}`);
  const next = normalizeMarker(marker);
  const episode = next.episodes[episodeKey];
  if (!episode) return { marker: next, updated: false, reason: 'episode-not-found' };
  if (episode.abandonedAt) return { marker: next, updated: false, reason: 'episode-abandoned' };

  if (kind === 'escalate') {
    if (episode.deliveredEscalate) return { marker: next, updated: false, reason: 'already-delivered' };
    if (episode.closedAt) return { marker: next, updated: false, reason: 'episode-closed' };
    const escalatePending = episode.pendingEscalate;
    if (!isPlainObject(escalatePending)) return { marker: next, updated: false, reason: 'no-pending-intent' };
    if (intentId && escalatePending.intentId && intentId !== escalatePending.intentId) {
      return { marker: next, updated: false, reason: 'intent-mismatch', expectedIntentId: escalatePending.intentId };
    }
    episode.deliveredEscalate = {
      notifiedAt: now,
      channel,
      attempts: Number(escalatePending.attempts || 0) || 1,
      intentId: escalatePending.intentId || null,
      source: escalatePending.source || 'alert'
    };
    delete episode.pendingEscalate;
    if (episode.deliveredEscalate.source === 'recovery') {
      // 복구 카드도 상한을 넘겨 더 보낼 카드가 없다. 열린 episode가 영원히 남지 않게 닫는다.
      episode.closedAt = now;
      episode.closedReason = episode.deliveredAlert ? 'delivery-failed-closed' : 'alert-undelivered-delivery-failed';
    }
    next.updatedAt = now;
    return { marker: next, updated: true, reason: '' };
  }

  const pendingField = kind === 'alert' ? 'pendingAlert' : 'pendingRecovery';
  const deliveredField = kind === 'alert' ? 'deliveredAlert' : 'deliveredRecovery';
  const pending = episode[pendingField];

  if (episode[deliveredField]) return { marker: next, updated: false, reason: 'already-delivered' };
  // 닫힌 episode의 늦은 알림 mark는 기록하지 않는다(복구 카드가 미전달 사실을 이미 알렸다).
  if (episode.closedAt) return { marker: next, updated: false, reason: 'episode-closed' };
  if (!isPlainObject(pending)) return { marker: next, updated: false, reason: 'no-pending-intent' };
  if (intentId && pending.intentId && intentId !== pending.intentId) {
    return { marker: next, updated: false, reason: 'intent-mismatch', expectedIntentId: pending.intentId };
  }

  if (kind === 'alert') {
    episode.deliveredAlert = {
      notifiedAt: now,
      channel,
      attempts: Number(pending.attempts || 0) || 1,
      intentId: pending.intentId || null
    };
    delete episode.pendingAlert;
    delete episode.alertExhaustedAt;
  } else {
    episode.deliveredRecovery = {
      notifiedAt: now,
      channel,
      attempts: Number(pending.attempts || 0) || 1,
      intentId: pending.intentId || null
    };
    delete episode.pendingRecovery;
    delete episode.recoveryExhaustedAt;
    // 복구 중에도 전달되지 않은 알림 intent가 남아 있으면 시도 횟수만 남기고 정리한다.
    if (isPlainObject(episode.pendingAlert)) {
      episode.undeliveredAlertAttempts = Number(episode.pendingAlert.attempts || 0);
      delete episode.pendingAlert;
    }
    episode.recoveredAt = episode.recoveredAt || now;
    episode.closedAt = now;
    episode.closedReason = episode.deliveredAlert ? 'delivered' : 'alert-undelivered';
  }

  next.updatedAt = now;
  return { marker: next, updated: true, reason: '' };
}

export function summarizeMarker(marker) {
  const normalized = normalizeMarker(marker);
  return {
    updatedAt: normalized.updatedAt,
    pruned: normalized.pruned || null,
    overflow: normalized.overflow || null,
    episodes: Object.entries(normalized.episodes)
      .map(([key, episode]) => ({
        key,
        degradedSince: episode.degradedSince || null,
        open: isEpisodeOpen(episode),
        alertDeliveredAt: episode.deliveredAlert?.notifiedAt || null,
        alertPendingAttempts: Number(episode.pendingAlert?.attempts || 0),
        alertPendingIntent: episode.pendingAlert?.intentId || null,
        alertPendingLeaseUntil: episode.pendingAlert?.leaseUntil || null,
        alertExhaustedAt: episode.alertExhaustedAt || null,
        recoveryDeliveredAt: episode.deliveredRecovery?.notifiedAt || null,
        recoveryPendingAttempts: Number(episode.pendingRecovery?.attempts || 0),
        recoveryPendingIntent: episode.pendingRecovery?.intentId || null,
        escalateDeliveredAt: episode.deliveredEscalate?.notifiedAt || null,
        escalateSource: episode.deliveredEscalate?.source || episode.pendingEscalate?.source || null,
        escalatePendingAttempts: Number(episode.pendingEscalate?.attempts || 0),
        escalatePendingIntent: episode.pendingEscalate?.intentId || null,
        undeliveredAlertAttempts: Number(episode.undeliveredAlertAttempts || 0),
        undeliveredAlert: Boolean(isEpisodeOpen(episode) ? !episode.deliveredAlert && (episode.pendingAlert || episode.alertExhaustedAt) : episode.closedReason === 'alert-undelivered'),
        abandonedAt: episode.abandonedAt || null,
        abandonedReason: episode.abandonedReason || null,
        closedAt: episode.closedAt || null,
        closedReason: episode.closedReason || null
      }))
      .sort((a, b) => String(a.degradedSince).localeCompare(String(b.degradedSince)))
  };
}
