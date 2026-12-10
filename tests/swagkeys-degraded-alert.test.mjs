import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import {
  DEGRADED_ALERT_AFTER_MS,
  MAX_DELIVERY_ATTEMPTS,
  acquireMarkerLock,
  decideDegradedAlert as decide,
  recordDelivery,
  emptyMarker,
  inspectMarker,
  markDelivered,
  normalizeMarker,
  readMarkerFile,
  readSwagkeysHealth,
  saveMarkerFile,
  summarizeSlowRun,
  summarizeSwagLog,
  summarizeMarker
} from '../scripts/lib/swagkeys-degraded-alert.mjs';

const NOW = '2026-12-04T00:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const CLI = 'scripts/swagkeys-degraded-alert.mjs';
// system-health-slow.json의 updatedAt은 상태가 바뀔 때만 갱신된다. 실제 파일은 하루 이상 낡은
// 값이 정상일 수 있으므로, 모든 픽스처에 일부러 아주 낡은 updatedAt을 넣는다.
const STALE_FILE_UPDATED_AT = '2026-11-01T00:00:00.000Z';

const minutesAgo = (minutes) => new Date(NOW_MS - minutes * 60 * 1000).toISOString();
const hoursAgo = (hours) => minutesAgo(hours * 60);

function healthDegraded({ since, sources = ['status'], status = 'ok', consecutiveFailures = 0, updatedAt = STALE_FILE_UPDATED_AT }) {
  return {
    version: 1,
    initialized: true,
    updatedAt,
    sources: {
      swagkeys: {
        status,
        mode: 'degraded',
        degradedSince: since,
        fallbackSources: sources,
        ...(consecutiveFailures ? { consecutiveFailures } : {})
      }
    }
  };
}

function healthOk({ updatedAt = STALE_FILE_UPDATED_AT, consecutiveFailures = 0 } = {}) {
  return {
    version: 1,
    initialized: true,
    updatedAt,
    sources: {
      swagkeys: {
        status: 'ok',
        changedAt: '2026-11-17T19:01:50.656Z',
        ...(consecutiveFailures ? { consecutiveFailures } : {})
      }
    }
  };
}

const LOG_DEGRADED_STATUS = [
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6800000Z SWAGKEYS 예약판매 품목 현황: 45 rows (fresh)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6800000Z SWAGKEYS 일반 품목 입고 현황: 50 rows (fresh)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS announcement: 업데이트(26.11.20)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6817466Z SWAGKEYS status rows: 23 (stored fallback)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6832348Z SWAGKEYS product changes: 0',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6899999Z [system] SWAGKEYS: degraded fallback; health status preserved as ok'
].join('\n');

const LOG_DEGRADED_ROADMAP_ONLY = [
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6800000Z SWAGKEYS 예약판매 품목 현황: 45 rows (fresh)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6800000Z SWAGKEYS 일반 품목 입고 현황: 50 rows (fresh)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS announcement: 업데이트(26.11.20) (stored fallback)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6817466Z SWAGKEYS status rows: 23',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6899999Z [system] SWAGKEYS: degraded fallback; health status preserved as ok'
].join('\n');

const LOG_FRESH = [
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6800000Z SWAGKEYS 예약판매 품목 현황: 45 rows (fresh)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6800000Z SWAGKEYS 일반 품목 입고 현황: 50 rows (fresh)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS announcement: 업데이트(26.11.20)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6817466Z SWAGKEYS status rows: 23',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6832348Z SWAGKEYS product changes: 0',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6833958Z No SWAGKEYS state update needed.'
].join('\n');

const LOG_RECOVERED = [
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6800000Z SWAGKEYS 예약판매 품목 현황: 45 rows (fresh)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6800000Z SWAGKEYS 일반 품목 입고 현황: 50 rows (fresh)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS announcement: 업데이트(26.11.20)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6817466Z SWAGKEYS status rows: 23',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6899999Z [system] SWAGKEYS: degraded -> ok'
].join('\n');

const LOG_HARD_FAIL = [
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS is temporarily unavailable after its built-in retries. Keeping the previous verified state and continuing.',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6899999Z [system] SWAGKEYS: ok -> fail after 3 consecutive runs'
].join('\n');

function slowRun({ nowMs = NOW_MS, ageMinutes = 4, conclusion = 'success', stepConclusion = 'success', log = LOG_FRESH, runId = 47223215878, attempt = 1 } = {}) {
  const finishedAt = new Date(nowMs - ageMinutes * 60 * 1000).toISOString();
  return {
    runs: [{ databaseId: runId, attempt, status: 'completed', conclusion, createdAt: finishedAt, updatedAt: finishedAt }],
    view: {
      databaseId: runId,
      attempt,
      updatedAt: finishedAt,
      jobs: [{ name: 'monitor-slow', steps: [{ name: 'Check SWAGKEYS roadmap', conclusion: stepConclusion }] }]
    },
    log
  };
}

function snapshotFor(run, healthDigest, collectedAt) {
  return {
    runId: run.view.databaseId,
    attempt: run.view.attempt,
    runUpdatedAt: run.view.updatedAt,
    healthRef: 'a'.repeat(40),
    healthCommitAt: run.view.updatedAt,
    healthSha256: healthDigest,
    logSha256: digest(run.log),
    collectedAt
  };
}

const digest = data => createHash('sha256').update(data).digest('hex');
function decideDegradedAlert(input) {
  const healthDigest = input.healthDigest ?? digest(JSON.stringify(input.health ?? null));
  const snapshot = input.slowRun?.view ? snapshotFor(input.slowRun, healthDigest, input.now) : null;
  return decide({ healthDigest, snapshot, ...input });
}

function confirmedFailure(decision, kind, now = NOW) {
  const marked = recordDelivery(decision.marker, {
    episodeKey: decision.episodeKey, kind, intentId: decision.intentId, now, outcome: 'failed'
  });
  assert.equal(marked.updated, true, marked.reason);
  return marked.marker;
}

function markerWith(episode) {
  const marker = emptyMarker();
  marker.episodes[episode.key] = episode.value;
  return marker;
}

test('health parser ignores the file-level updatedAt and reads only the swagkeys entry', () => {
  const parsed = readSwagkeysHealth(healthDegraded({ since: hoursAgo(5) }));
  assert.equal(parsed.available, true);
  assert.equal(parsed.degraded, true);
  assert.equal(parsed.degradedSince, hoursAgo(5));
  assert.deepEqual(parsed.fallbackSources, ['status']);
  assert.equal(Object.hasOwn(parsed, 'updatedAt'), false);

  const missing = readSwagkeysHealth({ version: 1, updatedAt: NOW, sources: {} });
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'health-entry-missing');
  assert.equal(readSwagkeysHealth(null).reason, 'health-unavailable');
});

test('a very old system-health-slow.json updatedAt does not block the 3h degraded alert', () => {
  const decision = decideDegradedAlert({
    health: healthDegraded({ since: hoursAgo(4), updatedAt: STALE_FILE_UPDATED_AT }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(decision.action, 'alert');
  assert.equal(decision.durationMinutes, 240);
});

test('a fresh updatedAt with a stale Slow run is still held', () => {
  const decision = decideDegradedAlert({
    health: healthDegraded({ since: hoursAgo(4), updatedAt: NOW }),
    slowRun: slowRun({ ageMinutes: 70, log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(decision.action, 'hold');
  assert.equal(decision.reason, 'latest-run-stale');
});

test('log parser reads the real Slow SWAGKEYS lines', () => {
  const emptyLog = summarizeSwagLog('');
  assert.equal(emptyLog.available, false);
  assert.equal(emptyLog.degraded, false);
  assert.equal(emptyLog.explicitFresh, false);
  assert.deepEqual(emptyLog.fallbackSources, []);
  const degraded = summarizeSwagLog(LOG_DEGRADED_STATUS);
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.statusFallback, true);
  assert.equal(degraded.explicitFresh, false);
  assert.deepEqual(degraded.fallbackSources, ['status']);
  const roadmapOnly = summarizeSwagLog(LOG_DEGRADED_ROADMAP_ONLY);
  assert.equal(roadmapOnly.roadmapFallback, true);
  assert.equal(roadmapOnly.statusFallback, false);
  assert.deepEqual(roadmapOnly.fallbackSources, ['roadmap']);
  const fresh = summarizeSwagLog(LOG_FRESH);
  assert.equal(fresh.degraded, false);
  assert.equal(fresh.explicitFresh, true);
  const recovered = summarizeSwagLog(LOG_RECOVERED);
  assert.equal(recovered.degradedRecovered, true);
  assert.equal(recovered.explicitFresh, true);
  const hardFail = summarizeSwagLog(LOG_HARD_FAIL);
  assert.equal(hardFail.hardFail, true);
});

test('summarizeSlowRun reports freshness facts without guessing', () => {
  const fresh = summarizeSlowRun(slowRun({ log: LOG_DEGRADED_STATUS }), NOW_MS);
  assert.equal(fresh.fresh, true);
  assert.equal(fresh.runId, 47223215878);
  assert.equal(fresh.swagStep.conclusion, 'success');

  assert.equal(summarizeSlowRun({ lookupError: 'gh: HTTP 502' }, NOW_MS).reason, 'run-lookup-failed');
  assert.equal(summarizeSlowRun({ runs: [] }, NOW_MS).freshReason, 'no-completed-run');
  assert.equal(summarizeSlowRun(slowRun({ conclusion: 'failure' }), NOW_MS).freshReason, 'latest-run-failed');
  assert.equal(summarizeSlowRun(slowRun({ stepConclusion: 'skipped' }), NOW_MS).freshReason, 'swagkeys-step-not-success');
  assert.equal(summarizeSlowRun({ ...slowRun(), view: { ...slowRun().view, jobs: [{ name: 'monitor-slow', steps: [] }] } }, NOW_MS).freshReason, 'swagkeys-step-missing');
  assert.equal(summarizeSlowRun(slowRun({ log: '' }), NOW_MS).freshReason, 'swag-log-unavailable');
  assert.equal(summarizeSlowRun(slowRun({ nowMs: NOW_MS + 3600 * 1000 }), NOW_MS).freshReason, 'run-time-invalid');
  assert.equal(summarizeSlowRun({ ...slowRun(), view: { databaseId: 999, jobs: [] } }, NOW_MS).freshReason, 'run-detail-unavailable');
});

test('below three hours nothing is sent and the marker keeps no pending', () => {
  const decision = decideDegradedAlert({
    health: healthDegraded({ since: minutesAgo(179) }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(decision.action, 'none');
  assert.equal(decision.reason, 'below-threshold');
  assert.deepEqual(Object.keys(decision.marker.episodes), ['swagkeys:' + minutesAgo(179)]);
  assert.equal(decision.marker.episodes['swagkeys:' + minutesAgo(179)].pendingAlert, undefined);
});

test('at three hours the pending marker is written before any card is sent', () => {
  const since = hoursAgo(3);
  const decision = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(decision.action, 'alert');
  assert.equal(decision.type, 'degraded');
  assert.equal(decision.episodeKey, `swagkeys:${since}`);
  const episode = decision.marker.episodes[`swagkeys:${since}`];
  assert.equal(episode.pendingAlert.attempts, 1);
  assert.equal(episode.deliveredAlert, undefined, 'delivery must not be recorded before the card is sent');
});

test('a confirmed failed pending retries once per evaluation inside a single episode', () => {
  const since = hoursAgo(4);
  const first = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  const second = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(-60)), log: LOG_DEGRADED_STATUS }),
    marker: confirmedFailure(first, 'alert'),
    now: minutesAgo(-60)
  });
  assert.equal(second.action, 'retry-alert');
  assert.equal(second.attempts, 2);
  assert.equal(Object.keys(second.marker.episodes).length, 1);
  assert.equal(second.marker.episodes[`swagkeys:${since}`].deliveredAlert, undefined);
});

test('after the card is delivered the same episode is never sent again', () => {
  const since = hoursAgo(4);
  const first = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  const delivered = markDelivered(first.marker, { episodeKey: first.episodeKey, kind: 'alert', intentId: first.intentId, now: NOW });
  assert.equal(delivered.updated, true);
  const again = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(-60)), log: LOG_DEGRADED_STATUS }),
    marker: delivered.marker,
    now: minutesAgo(-60)
  });
  assert.equal(again.action, 'none');
  assert.equal(again.reason, 'already-delivered');
  assert.equal(again.marker.episodes[`swagkeys:${since}`].pendingAlert, undefined);
});

test('partial recovery keeps the continuous clock and the original degradedSince', () => {
  const since = hoursAgo(5);
  // partway through: only the status table still used stored data (health agrees).
  const partial = decideDegradedAlert({
    health: healthDegraded({ since, sources: ['status'] }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(partial.action, 'alert');
  assert.equal(partial.durationMinutes, 300);
  assert.deepEqual(partial.fallbackSources, ['status']);
  assert.equal(partial.episodeKey, `swagkeys:${since}`);
});

test('P1: log fallback sources and health fallback sources must match exactly before an alert', () => {
  const since = hoursAgo(5);
  // 로그는 roadmap만 fallback, health는 status만 degraded → 같은 실행의 근거가 아니다.
  const mismatch = decideDegradedAlert({
    health: healthDegraded({ since, sources: ['status'] }),
    slowRun: slowRun({ log: LOG_DEGRADED_ROADMAP_ONLY }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(mismatch.action, 'hold');
  assert.equal(mismatch.reason, 'fallback-source-mismatch');
  assert.deepEqual(mismatch.evidence.logFallbackSources, ['roadmap']);
  assert.deepEqual(mismatch.evidence.healthFallbackSources, ['status']);

  // A partial overlap cannot prove two records describe the same run.
  const overlapping = decideDegradedAlert({
    health: healthDegraded({ since, sources: ['roadmap', 'status'] }),
    slowRun: slowRun({ log: LOG_DEGRADED_ROADMAP_ONLY }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(overlapping.action, 'hold');
  assert.equal(overlapping.reason, 'fallback-source-mismatch');
});

test('full recovery sends exactly one recovery card after a delivered alert', () => {
  const since = hoursAgo(5);
  const alerted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(90)), log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: minutesAgo(90)
  });
  assert.equal(alerted.action, 'alert');
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', intentId: alerted.intentId, now: minutesAgo(90) });

  const recovery = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ log: LOG_RECOVERED }),
    marker: delivered.marker,
    now: NOW
  });
  assert.equal(recovery.action, 'recover');
  assert.equal(recovery.type, 'recovered');
  assert.ok(recovery.durationMinutes >= 300);
  const episode = recovery.marker.episodes[`swagkeys:${since}`];
  assert.equal(episode.pendingRecovery.attempts, 1);
  assert.equal(episode.deliveredRecovery, undefined);
  assert.equal(episode.closedAt, undefined, 'the episode must stay open until the recovery card is delivered');

  const retried = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(-60)), log: LOG_FRESH }),
    marker: confirmedFailure(recovery, 'recover'),
    now: minutesAgo(-60)
  });
  assert.equal(retried.action, 'retry-recover');

  const done = markDelivered(retried.marker, { episodeKey: retried.episodeKey, kind: 'recover', intentId: retried.intentId, now: minutesAgo(-60) });
  assert.equal(done.updated, true);
  assert.equal(done.marker.episodes[`swagkeys:${since}`].closedAt, minutesAgo(-60));

  const afterwards = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(-120)), log: LOG_FRESH }),
    marker: done.marker,
    now: minutesAgo(-120)
  });
  assert.equal(afterwards.action, 'none');
  assert.equal(afterwards.reason, 'no-episode');
});

test('recovery after a fresh run without a transition line still closes the episode once', () => {
  const since = hoursAgo(5);
  const alerted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(120)), log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: minutesAgo(120)
  });
  assert.equal(alerted.action, 'alert');
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', intentId: alerted.intentId, now: minutesAgo(120) });
  const recovery = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ log: LOG_FRESH }),
    marker: delivered.marker,
    now: NOW
  });
  assert.equal(recovery.action, 'recover');
});

test('an episode that ends before three hours is closed silently and never announced later', () => {
  const since = minutesAgo(90);
  const decision = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ log: LOG_FRESH }),
    marker: markerWith({
      key: `swagkeys:${since}`,
      value: { degradedSince: since, firstSeenAt: since, lastSeenAt: since, fallbackSources: ['status'] }
    }),
    now: NOW
  });
  assert.equal(decision.action, 'episode-abandoned');
  assert.equal(decision.marker.episodes[`swagkeys:${since}`].abandonedAt, NOW);

  const again = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(-60)), log: LOG_FRESH }),
    marker: decision.marker,
    now: minutesAgo(-60)
  });
  assert.equal(again.action, 'none');
  assert.equal(again.reason, 'no-episode');
});

test('lookup failures hold without touching the marker or faking recovery', () => {
  const since = hoursAgo(5);
  const alerted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(60)), log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: minutesAgo(60)
  });
  assert.equal(alerted.action, 'alert');
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', intentId: alerted.intentId, now: minutesAgo(60) });
  const before = JSON.parse(JSON.stringify(delivered.marker));

  const runLookupFailed = decideDegradedAlert({
    health: healthOk(),
    slowRun: { lookupError: 'gh: API rate limit exceeded' },
    marker: delivered.marker,
    now: NOW
  });
  assert.equal(runLookupFailed.action, 'hold');
  assert.equal(runLookupFailed.reason, 'run-lookup-failed');
  assert.deepEqual(runLookupFailed.marker, before);

  const healthMissing = decideDegradedAlert({
    health: null,
    slowRun: slowRun({ log: LOG_FRESH }),
    marker: delivered.marker,
    now: NOW
  });
  assert.equal(healthMissing.action, 'hold');
  assert.equal(healthMissing.reason, 'health-unavailable');
  assert.deepEqual(healthMissing.marker, before);

  const logMissing = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ log: '' }),
    marker: delivered.marker,
    now: NOW
  });
  assert.equal(logMissing.action, 'hold');
  assert.equal(logMissing.reason, 'swag-log-unavailable');
  assert.deepEqual(logMissing.marker, before);

  const mismatched = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ log: '# nothing about swagkeys' }),
    marker: delivered.marker,
    now: NOW
  });
  assert.equal(mismatched.action, 'hold');
  assert.equal(mismatched.marker.episodes[`swagkeys:${since}`].closedAt, undefined);
});

test('a hard SWAGKEYS failure is neither a degraded alert nor a recovery', () => {
  const since = hoursAgo(5);
  const decision = decideDegradedAlert({
    health: healthDegraded({ since, status: 'fail', consecutiveFailures: 3 }),
    slowRun: slowRun({ conclusion: 'success', log: LOG_HARD_FAIL }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(decision.action, 'hold');
  assert.equal(decision.reason, 'swagkeys-hard-fail');

  const firstFailure = decideDegradedAlert({
    health: healthDegraded({ since, consecutiveFailures: 1 }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(firstFailure.action, 'hold');
  assert.equal(firstFailure.reason, 'swagkeys-hard-fail');
});

test('state file and run log must agree before either direction is announced', () => {
  const lagged = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(lagged.action, 'hold');
  assert.equal(lagged.reason, 'state-lag');

  const mismatched = decideDegradedAlert({
    health: healthDegraded({ since: hoursAgo(4) }),
    slowRun: slowRun({ log: LOG_FRESH }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(mismatched.action, 'hold');
  assert.equal(mismatched.reason, 'state-log-mismatch');
});

test('an invalid or future degradedSince can never produce an alert', () => {
  const cases = [
    ['not-a-date', 'health-schema-invalid'],
    [new Date(NOW_MS + 60 * 60 * 1000).toISOString(), 'degraded-since-invalid']
  ];
  for (const [since, reason] of cases) {
    const decision = decideDegradedAlert({
      health: healthDegraded({ since }),
      slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
      marker: emptyMarker(),
      now: NOW
    });
    assert.equal(decision.action, 'hold', String(since));
    assert.equal(decision.reason, reason, String(since));
  }
});

test('P1: a delivery that exhausted its retries raises one operator card, then stays quiet', () => {
  const since = hoursAgo(9);
  const marker = markerWith({
    key: `swagkeys:${since}`,
    value: {
      degradedSince: since,
      firstSeenAt: since,
      lastSeenAt: since,
      fallbackSources: ['status'],
      pendingAlert: {
        intentId: `swagkeys:${since}|alert|6`,
        createdAt: since,
        attempts: MAX_DELIVERY_ATTEMPTS,
        lastAttemptAt: minutesAgo(60),
        outcome: 'failed', outcomeAt: minutesAgo(59),
        leaseUntil: minutesAgo(50)
      }
    }
  });
  const decision = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker,
    now: NOW
  });
  assert.equal(decision.action, 'escalate');
  assert.equal(decision.reason, 'alert-retry-exhausted');
  assert.equal(decision.type, 'delivery-failed');
  assert.equal(decision.attempts, MAX_DELIVERY_ATTEMPTS);
  assert.ok(decision.marker.episodes[`swagkeys:${since}`].alertExhaustedAt);
  assert.equal(decision.marker.episodes[`swagkeys:${since}`].pendingAlert.attempts, MAX_DELIVERY_ATTEMPTS);
  const escalatePending = decision.marker.episodes[`swagkeys:${since}`].pendingAlertEscalate;
  assert.match(escalatePending.intentId, /\|escalate:alert\|1$/);
  assert.equal(escalatePending.attempts, 1);
  assert.equal(escalatePending.intentId, decision.intentId);

  // 전달 전 lease 동안은 운영자 카드를 다시 열지 않는다.
  const inFlight = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(-5)), log: LOG_DEGRADED_STATUS }),
    marker: decision.marker,
    now: minutesAgo(-5)
  });
  assert.equal(inFlight.action, 'none');
  assert.equal(inFlight.reason, 'delivery-in-flight');
  assert.equal(inFlight.marker.episodes[`swagkeys:${since}`].pendingAlertEscalate.attempts, 1);
  assert.equal(inFlight.escalateAttempts, 1);

  // lease가 지나면 같은 운영자 카드를 한 번 더 열 수 있다(전달 실패 자동 재개).
  const retried = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(-61)), log: LOG_DEGRADED_STATUS }),
    marker: confirmedFailure(decision, 'escalate'),
    now: minutesAgo(-61)
  });
  assert.equal(retried.action, 'escalate');
  assert.equal(retried.reason, 'retry-escalate');
  assert.equal(retried.attempts, MAX_DELIVERY_ATTEMPTS);
  assert.equal(retried.escalateAttempts, 2);

  // 운영자 카드를 실제로 보냈다면 mark --kind escalate로 닫고, 그 뒤에는 조용하다.
  const marked = markDelivered(decision.marker, {
    episodeKey: decision.episodeKey,
    kind: 'escalate',
    intentId: decision.intentId,
    now: NOW
  });
  assert.equal(marked.updated, true);
  assert.equal(marked.marker.episodes[`swagkeys:${since}`].deliveredAlertEscalate.intentId, decision.intentId);
  assert.equal(marked.marker.episodes[`swagkeys:${since}`].pendingAlertEscalate, undefined);
  assert.equal(marked.marker.episodes[`swagkeys:${since}`].closedAt, undefined, '알림 episode는 복구 전까지 열린 채로 둔다');

  const again = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(-120)), log: LOG_DEGRADED_STATUS }),
    marker: marked.marker,
    now: minutesAgo(-120)
  });
  assert.equal(again.action, 'none');
  assert.equal(again.reason, 'escalate-already-delivered');

  // escalate를 보내지 못한 채 6회가 지나면 조용히 멈추고 status에만 남긴다.
  const stuck = markerWith({
    key: `swagkeys:${since}`,
    value: {
      degradedSince: since,
      firstSeenAt: since,
      fallbackSources: ['status'],
      alertExhaustedAt: since,
      pendingAlert: {
        intentId: `swagkeys:${since}|alert|6`,
        createdAt: since,
        attempts: 6,
        lastAttemptAt: minutesAgo(60), outcome: 'failed', outcomeAt: minutesAgo(59),
        leaseUntil: minutesAgo(50)
      },
      pendingAlertEscalate: {
        intentId: `swagkeys:${since}|escalate:alert|6`,
        source: 'alert',
        createdAt: since,
        attempts: MAX_DELIVERY_ATTEMPTS,
        lastAttemptAt: minutesAgo(60), outcome: 'failed', outcomeAt: minutesAgo(59),
        leaseUntil: minutesAgo(50)
      }
    }
  });
  const exhausted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: stuck,
    now: NOW
  });
  assert.equal(exhausted.action, 'none');
  assert.equal(exhausted.reason, 'escalate-retry-exhausted');
});

test('markDelivered is idempotent and refuses unknown episodes', () => {
  const since = hoursAgo(4);
  const alerted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  const first = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', intentId: alerted.intentId, now: NOW });
  const second = markDelivered(first.marker, { episodeKey: alerted.episodeKey, kind: 'alert', intentId: alerted.intentId, now: NOW });
  assert.equal(second.updated, false);
  assert.equal(second.reason, 'already-delivered');
  assert.equal(first.marker.episodes[alerted.episodeKey].pendingAlert, undefined);
  assert.equal(first.marker.episodes[alerted.episodeKey].deliveredAlert.attempts, 1);

  const unknown = markDelivered(first.marker, { episodeKey: 'swagkeys:nope', kind: 'alert', intentId: alerted.intentId, now: NOW });
  assert.equal(unknown.updated, false);
  assert.equal(unknown.reason, 'episode-not-found');
});

test('marker parsing survives truncated or malformed files', () => {
  assert.deepEqual(normalizeMarker(null).episodes, {});
  assert.deepEqual(normalizeMarker([]).episodes, {});
  const normalized = normalizeMarker({ version: 1, episodes: { a: 'junk', b: { degradedSince: 'x' } } });
  assert.deepEqual(Object.keys(normalized.episodes), ['b']);
});

test('old closed episodes are pruned while open ones stay', () => {
  const marker = emptyMarker();
  for (let index = 0; index < 30; index += 1) {
    const key = `swagkeys:2026-11-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`;
    marker.episodes[key] = { degradedSince: key.slice(9), firstSeenAt: NOW, fallbackSources: ['status'], deliveredAlert: { notifiedAt: NOW, channel: 'chat', attempts: 1, intentId: `${key}|alert|1` }, recoveredAt: NOW, deliveredRecovery: { notifiedAt: NOW, channel: 'chat', attempts: 1, intentId: `${key}|recover|1` }, closedAt: NOW, closedReason: 'delivered' };
  }
  const since = hoursAgo(4);
  const decision = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker,
    now: NOW
  });
  assert.equal(decision.action, 'alert');
  assert.equal(Object.keys(decision.marker.episodes).length, 30);
  assert.ok(decision.marker.episodes[`swagkeys:${since}`]);
});

test('deciding never mutates the marker it was given', () => {
  const since = hoursAgo(4);
  const marker = emptyMarker();
  const snapshot = JSON.parse(JSON.stringify(marker));
  decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker,
    now: NOW
  });
  assert.deepEqual(marker, snapshot);
});

test('the alert path contains no network, Discord or webhook code', () => {
  for (const file of ['scripts/lib/swagkeys-degraded-alert.mjs', CLI]) {
    const source = fs.readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    assert.doesNotMatch(source, /\bfetch\s*\(/, file);
    assert.doesNotMatch(source, /discord\.com/i, file);
    assert.doesNotMatch(source, /WEBHOOK/i, file);
    assert.doesNotMatch(source, /https?:\/\//, file);
  }
});

test('CLI restart: pending survives a new process, delivery is recorded once, no duplicate cards', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-cli-'));
  const healthFile = path.join(dir, 'system-health-slow.json');
  const runFile = path.join(dir, 'slow-run.json');
  const logFile = path.join(dir, 'slow.log');
  const markerFile = path.join(dir, 'degraded-alert.json');
  const since = hoursAgo(4);

  fs.writeFileSync(healthFile, JSON.stringify(healthDegraded({ since })));
  const writeRun = (nowIso) => {
    const run = slowRun({ nowMs: Date.parse(nowIso) });
    fs.writeFileSync(runFile, JSON.stringify({ runs: run.runs, view: run.view }));
  };
  writeRun(minutesAgo(60));
  fs.writeFileSync(logFile, LOG_DEGRADED_STATUS);

  const run = (args) => {
    try {
      return { code: 0, stdout: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }) };
    } catch (error) {
      return { code: error.status, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
    }
  };
  const check = (now) => {
    writeRun(now);
    const snapshot = path.join(dir, 'snapshot.json');
    const evidence = { ...JSON.parse(fs.readFileSync(runFile, 'utf8')), log: fs.readFileSync(logFile, 'utf8') };
    fs.writeFileSync(snapshot, JSON.stringify(snapshotFor(evidence, digest(fs.readFileSync(healthFile)), now)));
    return run(['check', '--snapshot', snapshot, '--health', healthFile, '--slow-run', runFile, '--swag-log', logFile, '--marker', markerFile, '--now', now]);
  };

  // first process: alert + pending marker
  const first = check(minutesAgo(60));
  assert.equal(first.code, 0);
  const payload = JSON.parse(first.stdout.trim().slice('SWAGKEYS_DEGRADED_ALERT_JSON='.length));
  assert.equal(payload.action, 'alert');
  assert.equal(payload.episodeKey, `swagkeys:${since}`);
  assert.equal(payload.durationMinutes, 180);
  const afterFirst = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.equal(afterFirst.episodes[payload.episodeKey].pendingAlert.attempts, 1);
  assert.equal(afterFirst.episodes[payload.episodeKey].deliveredAlert, undefined);

  const failed = run(['mark', '--episode', payload.episodeKey, '--kind', 'alert', '--intent', payload.intentId, '--outcome', 'failed', '--marker', markerFile, '--now', minutesAgo(59)]);
  assert.equal(failed.code, 0);
  // A confirmed failure survives restart and is retried in the same episode.
  const second = check(NOW);
  assert.equal(second.code, 0);
  const secondPayload = JSON.parse(second.stdout.trim().slice('SWAGKEYS_DEGRADED_ALERT_JSON='.length));
  assert.equal(secondPayload.action, 'retry-alert');
  assert.equal(secondPayload.attempts, 2);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(markerFile, 'utf8')).episodes).length, 1);

  // the card was sent: mark delivered, then a later process must stay quiet
  const mark = run(['mark', '--episode', payload.episodeKey, '--kind', 'alert', '--intent', secondPayload.intentId, '--marker', markerFile, '--now', NOW]);
  assert.equal(mark.code, 0);
  assert.equal(JSON.parse(mark.stdout).updated, true);
  const third = check(minutesAgo(-60));
  assert.equal(third.code, 1);
  assert.match(third.stderr, /already-delivered/);

  // whole recovery through the CLI
  fs.writeFileSync(healthFile, JSON.stringify(healthOk()));
  fs.writeFileSync(logFile, LOG_RECOVERED);
  const recovery = check(minutesAgo(-120));
  assert.equal(recovery.code, 0);
  const recoveryPayload = JSON.parse(recovery.stdout.trim().slice('SWAGKEYS_DEGRADED_ALERT_JSON='.length));
  assert.equal(recoveryPayload.type, 'recovered');
  const markRecovery = run(['mark', '--episode', payload.episodeKey, '--kind', 'recover', '--intent', recoveryPayload.intentId, '--marker', markerFile, '--now', minutesAgo(-120)]);
  assert.equal(markRecovery.code, 0);
  const status = JSON.parse(execFileSync(process.execPath, [CLI, 'status', '--marker', markerFile], { encoding: 'utf8' }));
  assert.equal(status.episodes.length, 1);
  assert.equal(status.episodes[0].open, false);
  assert.equal(status.episodes[0].alertDeliveredAt, NOW);
  assert.equal(status.episodes[0].recoveryDeliveredAt, minutesAgo(-120));
});

test('CLI treats an unreadable run file as a lookup failure instead of a recovery', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-cli-'));
  const markerFile = path.join(dir, 'degraded-alert.json');
  fs.writeFileSync(markerFile, JSON.stringify(emptyMarker()));
  let code = 0;
  let stderr = '';
  try {
    execFileSync(process.execPath, [CLI, 'check', '--slow-run', path.join(dir, 'missing.json'), '--marker', markerFile, '--now', NOW], { encoding: 'utf8' });
  } catch (error) {
    code = error.status;
    stderr = String(error.stderr || '');
  }
  assert.equal(code, 1);
  assert.match(stderr, /run-lookup-failed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(markerFile, 'utf8')), emptyMarker());
});

test('summarizeMarker reports open and delivered state for operators', () => {
  const since = hoursAgo(4);
  const decision = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  const summary = summarizeMarker(decision.marker);
  assert.equal(summary.episodes.length, 1);
  assert.equal(summary.episodes[0].open, true);
  assert.equal(summary.episodes[0].alertPendingAttempts, 1);
  assert.equal(summary.episodes[0].alertDeliveredAt, null);
});

test('three-hour threshold constant matches the approved design', () => {
  assert.equal(DEGRADED_ALERT_AFTER_MS, 3 * 60 * 60 * 1000);
});

// ─────────────────────────────────────────────────────────────────────────────
// ChatGPT P1 반례 회귀 (2026-12-04)
// ─────────────────────────────────────────────────────────────────────────────

const LOG_SCHEDULE_FALLBACK = [
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS announcement: 업데이트(26.11.20)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6817466Z SWAGKEYS status rows: 23',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6820000Z SWAGKEYS 예약판매 품목 현황 unavailable; reusing 45 stored rows: timeout',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6821000Z SWAGKEYS 일반 품목 입고 현황: 50 rows (fresh)'
].join('\n');

function writeInputs(dir, { healthRaw, log, runIso }) {
  const healthFile = path.join(dir, 'system-health-slow.json');
  const runFile = path.join(dir, 'slow-run.json');
  const logFile = path.join(dir, 'slow.log');
  fs.writeFileSync(healthFile, JSON.stringify(healthRaw));
  const run = slowRun({ nowMs: Date.parse(runIso), log });
  fs.writeFileSync(runFile, JSON.stringify({ runs: run.runs, view: run.view }));
  fs.writeFileSync(logFile, log);
  const snapshotFile = path.join(dir, 'snapshot.json');
  fs.writeFileSync(snapshotFile, JSON.stringify(snapshotFor(run, digest(fs.readFileSync(healthFile)), runIso)));
  return { healthFile, runFile, logFile, snapshotFile };
}

function runCli(args) {
  try {
    return { code: 0, stdout: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }), stderr: '' };
  } catch (error) {
    return { code: error.status, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
  }
}

test('P1: a truncated marker file holds and is never replaced by an empty marker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-corrupt-'));
  const markerFile = path.join(dir, 'degraded-alert.json');
  const since = hoursAgo(4);
  const alerted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(30)), log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: minutesAgo(30)
  });
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', intentId: alerted.intentId, now: minutesAgo(30) });
  const full = `${JSON.stringify(delivered.marker, null, 2)}\n`;
  fs.writeFileSync(markerFile, full.slice(0, Math.floor(full.length / 2)));
  const corruptBytes = fs.readFileSync(markerFile, 'utf8');

  const inputs = writeInputs(dir, { healthRaw: healthDegraded({ since }), log: LOG_DEGRADED_STATUS, runIso: NOW });
  const result = runCli(['check', '--health', inputs.healthFile, '--slow-run', inputs.runFile, '--swag-log', inputs.logFile, '--snapshot', inputs.snapshotFile, '--marker', markerFile, '--now', NOW]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /marker-corrupt/);
  assert.equal(fs.readFileSync(markerFile, 'utf8'), corruptBytes, 'the corrupt marker must stay untouched for inspection');

  const status = JSON.parse(runCli(['status', '--marker', markerFile]).stdout);
  assert.equal(status.markerStatus, 'corrupt');
});

test('P1: a marker whose episode entry is not an object is corrupt, not normalised away', () => {
  const inspected = inspectMarker({ version: 2, episodes: { 'swagkeys:x': 'junk' } });
  assert.equal(inspected.corrupt, true);
  assert.equal(inspected.issues[0].code, 'episode-not-object');
  const decision = decideDegradedAlert({
    health: healthDegraded({ since: hoursAgo(4) }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    markerStatus: 'corrupt',
    now: NOW
  });
  assert.equal(decision.action, 'hold');
  assert.equal(decision.reason, 'marker-corrupt');
});

test('readMarkerFile tells a missing file apart from a corrupt one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-marker-'));
  const markerFile = path.join(dir, 'degraded-alert.json');
  assert.equal(readMarkerFile(markerFile).status, 'missing');
  fs.writeFileSync(markerFile, '');
  assert.equal(readMarkerFile(markerFile).status, 'corrupt');
  fs.writeFileSync(markerFile, '{not json');
  assert.equal(readMarkerFile(markerFile).status, 'corrupt');
  fs.writeFileSync(markerFile, JSON.stringify(emptyMarker()));
  assert.equal(readMarkerFile(markerFile).status, 'ok');
});

test('P1: mark refuses a recovery that was never requested', () => {
  const since = hoursAgo(4);
  const alerted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', intentId: alerted.intentId, now: NOW });
  const wrongRecovery = markDelivered(delivered.marker, { episodeKey: alerted.episodeKey, kind: 'recover', intentId: alerted.intentId, now: NOW });
  assert.equal(wrongRecovery.updated, false);
  assert.equal(wrongRecovery.reason, 'no-pending-intent');
  const episode = wrongRecovery.marker.episodes[alerted.episodeKey];
  assert.equal(episode.closedAt, undefined, 'a recovery without a pending card must not close the episode');
  assert.equal(episode.deliveredRecovery, undefined);
});

test('P1: mark only accepts the intent that was handed out with the pending card', () => {
  const since = hoursAgo(4);
  const alerted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.ok(alerted.intentId);
  const stale = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', intentId: 'swagkeys:stale|alert|9', now: NOW });
  assert.equal(stale.updated, false);
  assert.equal(stale.reason, 'intent-mismatch');
  assert.equal(stale.expectedIntentId, alerted.intentId);
  assert.equal(stale.marker.episodes[alerted.episodeKey].deliveredAlert, undefined);

  const accepted = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', intentId: alerted.intentId, now: NOW });
  assert.equal(accepted.updated, true);
  assert.equal(accepted.marker.episodes[alerted.episodeKey].deliveredAlert.intentId, alerted.intentId);
});

test('P1: an alert that never reached the chat is not called "recovered before alert"', () => {
  const since = hoursAgo(4);
  const marker = markerWith({
    key: `swagkeys:${since}`,
    value: {
      degradedSince: since,
      firstSeenAt: since,
      fallbackSources: ['status'],
      pendingAlert: { intentId: `swagkeys:${since}|alert|2`, createdAt: since, attempts: 2, lastAttemptAt: minutesAgo(70), leaseUntil: minutesAgo(60), outcome: 'failed', outcomeAt: minutesAgo(69) }
    }
  });
  const recovery = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ log: LOG_FRESH }),
    marker,
    now: NOW
  });
  assert.equal(recovery.action, 'recover');
  assert.equal(recovery.undeliveredAlert, true);
  assert.equal(recovery.reason, 'episode-ended-with-undelivered-alert');
  assert.equal(recovery.marker.episodes[`swagkeys:${since}`].abandonedAt, undefined);
  assert.equal(recovery.durationMinutes, 240);

  const closed = markDelivered(recovery.marker, { episodeKey: recovery.episodeKey, kind: 'recover', intentId: recovery.intentId, now: NOW });
  assert.equal(closed.updated, true);
  assert.equal(closed.marker.episodes[`swagkeys:${since}`].closedReason, 'alert-undelivered');
});

test('P1: pruning never deletes an open pending episode, even past the cap', () => {
  const marker = emptyMarker();
  for (let index = 0; index < 30; index += 1) {
    const key = `swagkeys:2026-11-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`;
    marker.episodes[key] = {
      degradedSince: key.slice(9),
      firstSeenAt: NOW,
      fallbackSources: ['status'],
      pendingAlert: { intentId: `${key}|alert|1`, createdAt: NOW, attempts: 1, lastAttemptAt: NOW, leaseUntil: minutesAgo(-10) }
    };
  }
  const since = hoursAgo(4);
  const decision = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker,
    now: NOW
  });
  assert.equal(decision.action, 'alert');
  assert.equal(Object.keys(decision.marker.episodes).length, 31);
  assert.ok(decision.marker.episodes['swagkeys:2026-11-01T00:00:00.000Z'], 'the oldest open pending must survive');
  assert.ok(decision.marker.episodes['swagkeys:2026-11-01T00:00:00.000Z'].pendingAlert);
  assert.ok(decision.marker.overflow);
  assert.equal(decision.marker.overflow.openEpisodes, 31);
  assert.equal(decision.marker.pruned, undefined);
});

test('P1: a stored fallback in the schedule sources is never read as recovery', () => {
  const since = hoursAgo(4);
  const alerted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(60)), log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: minutesAgo(60)
  });
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', intentId: alerted.intentId, now: minutesAgo(60) });

  const log = summarizeSwagLog(LOG_SCHEDULE_FALLBACK);
  assert.equal(log.degraded, true);
  assert.deepEqual(log.fallbackSources, ['reservations']);
  assert.equal(log.explicitFresh, false);

  // health는 정상인데 로그는 일정 원본 fallback → 복구로 단정하지 않는다(상태 파일 지연 hold).
  const mismatch = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ log: LOG_SCHEDULE_FALLBACK }),
    marker: delivered.marker,
    now: NOW
  });
  assert.equal(mismatch.action, 'hold');
  assert.equal(mismatch.reason, 'state-lag');
  assert.equal(mismatch.marker.episodes[`swagkeys:${since}`].closedAt, undefined);

  // health가 같은 원본을 fallback으로 보고하면 정상적으로 알림 경로를 탄다.
  const consistent = decideDegradedAlert({
    health: healthDegraded({ since, sources: ['reservations'] }),
    slowRun: slowRun({ log: LOG_SCHEDULE_FALLBACK }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(consistent.action, 'alert');
  assert.deepEqual(consistent.fallbackSources, ['reservations']);
});

test('P1: an empty or invalid health entry cannot justify a recovery', () => {
  const since = hoursAgo(4);
  const delivered = markDelivered(
    decideDegradedAlert({
      health: healthDegraded({ since }),
      slowRun: slowRun({ nowMs: Date.parse(minutesAgo(60)), log: LOG_DEGRADED_STATUS }),
      marker: emptyMarker(),
      now: minutesAgo(60)
    }).marker,
    { episodeKey: `swagkeys:${since}`, kind: 'alert', now: minutesAgo(60) }
  );
  for (const entry of [{}, { status: 'weird', changedAt: NOW }, { status: 'ok' }]) {
    const decision = decideDegradedAlert({
      health: { version: 1, initialized: true, updatedAt: STALE_FILE_UPDATED_AT, sources: { swagkeys: entry } },
      slowRun: slowRun({ log: LOG_FRESH }),
      marker: delivered.marker,
      now: NOW
    });
    assert.equal(decision.action, 'hold', JSON.stringify(entry));
    assert.equal(decision.reason, 'health-schema-invalid', JSON.stringify(entry));
  }
});

test('P1: a second evaluation inside the delivery lease does not open a duplicate card', () => {
  const since = hoursAgo(4);
  const first = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(NOW), log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(first.action, 'alert');
  const intent = first.intentId;

  const fiveMinutesLater = minutesAgo(-5);
  const inFlight = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(fiveMinutesLater), log: LOG_DEGRADED_STATUS }),
    marker: first.marker,
    now: fiveMinutesLater
  });
  assert.equal(inFlight.action, 'none');
  assert.equal(inFlight.reason, 'delivery-in-flight');
  assert.equal(inFlight.marker.episodes[`swagkeys:${since}`].pendingAlert.attempts, 1);
  assert.equal(inFlight.marker.episodes[`swagkeys:${since}`].pendingAlert.intentId, intent);

  const nextHour = minutesAgo(-61);
  const expired = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(nextHour), log: LOG_DEGRADED_STATUS }),
    marker: first.marker,
    now: nextHour
  });
  assert.equal(expired.action, 'none');
  assert.equal(expired.reason, 'delivery-outcome-unknown');
  assert.equal(expired.attempts, 1);
  assert.equal(expired.intentId, intent);
  assert.equal(expired.marker.episodes[first.episodeKey].pendingAlert.outcome, 'unknown');
});

test('P1: the collected snapshot must belong to the run being judged', () => {
  const since = hoursAgo(4);
  const sha = 'a'.repeat(40);
  const digest = 'b'.repeat(64);
  const base = {
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    healthDigest: digest,
    now: NOW
  };
  const snapshot = (extra = {}) => ({
    runId: 47223215878,
    attempt: 1,
    healthRef: sha,
    healthCommitAt: minutesAgo(4),
    healthSha256: digest,
    logSha256: createHash('sha256').update(LOG_DEGRADED_STATUS).digest('hex'),
    runUpdatedAt: minutesAgo(4),
    collectedAt: NOW,
    ...extra
  });

  const bound = decideDegradedAlert({ ...base, snapshot: snapshot() });
  assert.equal(bound.action, 'alert');

  const wrongRun = decideDegradedAlert({ ...base, snapshot: snapshot({ runId: 999 }) });
  assert.equal(wrongRun.action, 'hold');
  assert.equal(wrongRun.reason, 'run-snapshot-mismatch');

  // 이동하는 ref 이름은 고정 SHA가 아니다.
  const refName = decideDegradedAlert({ ...base, snapshot: snapshot({ healthRef: 'origin/watcher-state' }) });
  assert.equal(refName.action, 'hold');
  assert.equal(refName.reason, 'health-ref-not-fixed');

  const noRef = decideDegradedAlert({ ...base, snapshot: snapshot({ healthRef: '' }) });
  assert.equal(noRef.action, 'hold');
  assert.equal(noRef.reason, 'health-ref-not-fixed');

  const noRun = decideDegradedAlert({ ...base, snapshot: snapshot({ runId: null }) });
  assert.equal(noRun.action, 'hold');
  assert.equal(noRun.reason, 'run-snapshot-missing');

  const noAttempt = decideDegradedAlert({ ...base, snapshot: snapshot({ attempt: null }) });
  assert.equal(noAttempt.action, 'hold');
  assert.equal(noAttempt.reason, 'run-attempt-missing');

  const wrongAttempt = decideDegradedAlert({ ...base, snapshot: snapshot({ attempt: 2 }) });
  assert.equal(wrongAttempt.action, 'hold');
  assert.equal(wrongAttempt.reason, 'run-attempt-mismatch');

  // health commit이 판정 대상 실행보다 뒤에 찍혔으면 다른(더 새로운) 실행의 상태 파일이다.
  const newer = decideDegradedAlert({ ...base, snapshot: snapshot({ healthCommitAt: minutesAgo(-30) }) });
  assert.equal(newer.action, 'hold');
  assert.equal(newer.reason, 'health-persist-newer');

  const slowerRun = slowRun({ ageMinutes: 20, log: LOG_DEGRADED_STATUS });
  for (const [run, healthCommitAt] of [
    [slowerRun, minutesAgo(5)], // Before collection but more than 10 minutes after the run.
    [base.slowRun, minutesAgo(-0.25)] // Within the run skew allowance but after collection.
  ]) {
    const result = decideDegradedAlert({
      ...base,
      slowRun: run,
      snapshot: snapshot({ runUpdatedAt: run.view.updatedAt, healthCommitAt })
    });
    assert.equal(result.action, 'hold');
    assert.equal(result.reason, 'health-persist-newer');
    assert.deepEqual(result.marker, base.marker);
  }

  // health는 상태 전이 때만 커밋되므로 오래된 commit은 정상이다(오래된 updatedAt과 같은 이유).
  const oldCommit = decideDegradedAlert({ ...base, snapshot: snapshot({ healthCommitAt: since }) });
  assert.equal(oldCommit.action, 'alert');
  assert.equal(oldCommit.durationMinutes, 240);
  assert.equal(oldCommit.intentId, bound.intentId);

  const digestMismatch = decideDegradedAlert({ ...base, snapshot: snapshot({ healthSha256: 'c'.repeat(64) }) });
  assert.equal(digestMismatch.action, 'hold');
  assert.equal(digestMismatch.reason, 'health-digest-mismatch');

  const noDigest = decideDegradedAlert({ ...base, healthDigest: '', snapshot: snapshot() });
  assert.equal(noDigest.action, 'hold');
  assert.equal(noDigest.reason, 'health-digest-missing');

  const staleSnapshot = decideDegradedAlert({
    ...base,
    now: minutesAgo(-90),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(-54)), log: LOG_DEGRADED_STATUS }),
    snapshot: snapshot({ runUpdatedAt: minutesAgo(-50), collectedAt: minutesAgo(-55) })
  });
  assert.equal(staleSnapshot.action, 'hold');
  assert.equal(staleSnapshot.reason, 'snapshot-stale');
});

test('P1: a held lock blocks a second process from rewriting the marker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-lock-'));
  const markerFile = path.join(dir, 'degraded-alert.json');
  fs.writeFileSync(markerFile, JSON.stringify(emptyMarker()));
  const before = fs.readFileSync(markerFile, 'utf8');
  fs.writeFileSync(`${markerFile}.lock`, JSON.stringify({ pid: 1, token: 'other', at: new Date().toISOString() }));

  const since = hoursAgo(4);
  const inputs = writeInputs(dir, { healthRaw: healthDegraded({ since }), log: LOG_DEGRADED_STATUS, runIso: new Date().toISOString() });
  const result = runCli(['check', '--health', inputs.healthFile, '--slow-run', inputs.runFile, '--swag-log', inputs.logFile, '--snapshot', inputs.snapshotFile, '--marker', markerFile]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /marker-locked/);
  assert.equal(fs.readFileSync(markerFile, 'utf8'), before);

  // 오래된 lock은 회수하고 정상 판정한다.
  const staleLock = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  fs.writeFileSync(`${markerFile}.lock`, JSON.stringify({ pid: 2147483647, token: 'stale', at: staleLock }));
  const recovered = runCli(['check', '--health', inputs.healthFile, '--slow-run', inputs.runFile, '--swag-log', inputs.logFile, '--snapshot', inputs.snapshotFile, '--marker', markerFile]);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(JSON.parse(fs.readFileSync(markerFile, 'utf8')).episodes[`swagkeys:${since}`].pendingAlert.attempts, 1);
});

test('marker saves are atomic and leave no temporary files behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-save-'));
  const markerFile = path.join(dir, 'nested', 'degraded-alert.json');
  const marker = emptyMarker();
  marker.episodes['swagkeys:2026-12-01T00:00:00.000Z'] = { degradedSince: '2026-12-01T00:00:00.000Z', firstSeenAt: NOW, fallbackSources: ['status'] };
  saveMarkerFile(markerFile, marker);
  const left = fs.readdirSync(path.dirname(markerFile));
  assert.deepEqual(left, ['degraded-alert.json']);
  assert.equal(readMarkerFile(markerFile).status, 'ok');
  assert.deepEqual(Object.keys(readMarkerFile(markerFile).marker.episodes), ['swagkeys:2026-12-01T00:00:00.000Z']);
});

test('an acquired lock can be released and re-acquired', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-lock2-'));
  const markerFile = path.join(dir, 'degraded-alert.json');
  const first = acquireMarkerLock(markerFile, { now: NOW });
  assert.equal(first.acquired, true);
  const second = acquireMarkerLock(markerFile, { now: NOW });
  assert.equal(second.acquired, false);
  assert.equal(second.reason, 'marker-locked');
  first.release();
  const third = acquireMarkerLock(markerFile, { now: NOW });
  assert.equal(third.acquired, true);
  third.release();
});

// ─────────────────────────────────────────────────────────────────────────────
// ChatGPT #50 추가 P1 보완 회귀 (2026-12-04, 두 번째 묶음)
// ─────────────────────────────────────────────────────────────────────────────

test('P2: a syntactically valid but contradictory marker is corrupt (fail-closed)', () => {
  const since = hoursAgo(4);
  const key = `swagkeys:${since}`;

  const noEpisodes = inspectMarker({ version: 2, updatedAt: NOW });
  assert.equal(noEpisodes.corrupt, true);
  assert.ok(noEpisodes.issues.some((issue) => issue.code === 'episodes-missing'));

  const emptyDelivered = inspectMarker({
    version: 2,
    episodes: { [key]: { degradedSince: since, deliveredAlert: {} } }
  });
  assert.equal(emptyDelivered.corrupt, true);
  assert.ok(emptyDelivered.issues.some((issue) => issue.code === 'delivered-record-invalid'));

  const missingIntent = inspectMarker({
    version: 2,
    episodes: { [key]: { degradedSince: since, pendingAlert: { createdAt: since, attempts: 2 } } }
  });
  assert.equal(missingIntent.corrupt, true);
  assert.ok(missingIntent.issues.some((issue) => issue.code === 'pending-intent-invalid'));

  const keyMismatch = inspectMarker({
    version: 2,
    episodes: { 'swagkeys:2026-01-01T00:00:00.000Z': { degradedSince: since } }
  });
  assert.equal(keyMismatch.corrupt, true);
  assert.ok(keyMismatch.issues.some((issue) => issue.code === 'episode-key-mismatch'));

  const contradiction = inspectMarker({
    version: 2,
    episodes: {
      [key]: {
        degradedSince: since,
        deliveredAlert: { notifiedAt: NOW, attempts: 1, intentId: `${key}|alert|1` },
        pendingAlert: { intentId: `${key}|alert|2`, createdAt: NOW, attempts: 2, leaseUntil: NOW }
      }
    }
  });
  assert.equal(contradiction.corrupt, true);
  assert.ok(contradiction.issues.some((issue) => issue.code === 'episode-lane-contradiction'));

  const closedBeforeStart = inspectMarker({
    version: 2,
    episodes: { [key]: { degradedSince: since, closedAt: hoursAgo(6) } }
  });
  assert.equal(closedBeforeStart.corrupt, true);
  assert.ok(closedBeforeStart.issues.some((issue) => issue.code === 'episode-closed-before-start'));

  const healthy = inspectMarker({
    version: 2,
    episodes: { [key]: { degradedSince: since, firstSeenAt: since, fallbackSources: ['status'], pendingAlert: { intentId: `${key}|alert|1`, createdAt: since, attempts: 1, lastAttemptAt: minutesAgo(10), leaseUntil: NOW } } }
  });
  assert.equal(healthy.corrupt, false);
});

test('P2: run detail must be the same run with the exact SWAGKEYS step', () => {
  const since = hoursAgo(4);
  const base = { health: healthDegraded({ since }), marker: emptyMarker(), now: NOW };

  const noId = slowRun({ log: LOG_DEGRADED_STATUS });
  delete noId.view.databaseId;
  const missingId = decideDegradedAlert({ ...base, slowRun: noId });
  assert.equal(missingId.action, 'hold');
  assert.equal(missingId.reason, 'run-detail-unavailable');

  const renamed = slowRun({ log: LOG_DEGRADED_STATUS });
  renamed.view.jobs[0].steps[0].name = 'Check SWAGKEYS roadmap (renamed)';
  const renamedStep = decideDegradedAlert({ ...base, slowRun: renamed });
  assert.equal(renamedStep.action, 'hold');
  assert.equal(renamedStep.reason, 'swagkeys-step-missing');

  const attemptMismatch = slowRun({ log: LOG_DEGRADED_STATUS });
  attemptMismatch.view.attempt = 2;
  const attemptDecision = decideDegradedAlert({ ...base, slowRun: attemptMismatch });
  assert.equal(attemptDecision.action, 'hold');
  assert.equal(attemptDecision.reason, 'run-attempt-mismatch');

  const updatedMismatch = slowRun({ log: LOG_DEGRADED_STATUS });
  updatedMismatch.view.updatedAt = minutesAgo(30);
  const updatedDecision = decideDegradedAlert({ ...base, slowRun: updatedMismatch });
  assert.equal(updatedDecision.action, 'hold');
  assert.equal(updatedDecision.reason, 'run-detail-mismatch');
});

test('P2: recovery waits for an in-flight alert card and does not close over it silently', () => {
  const since = hoursAgo(4);
  const marker = markerWith({
    key: `swagkeys:${since}`,
    value: {
      degradedSince: since,
      firstSeenAt: since,
      fallbackSources: ['status'],
      pendingAlert: {
        intentId: `swagkeys:${since}|alert|2`,
        createdAt: since,
        attempts: 2,
        lastAttemptAt: minutesAgo(5),
        leaseUntil: minutesAgo(-5)
      }
    }
  });

  const inFlight = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ log: LOG_FRESH }),
    marker,
    now: NOW
  });
  assert.equal(inFlight.action, 'none');
  assert.equal(inFlight.reason, 'alert-delivery-in-flight');

  const later = minutesAgo(-30);
  const recovered = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ nowMs: Date.parse(later), log: LOG_FRESH }),
    marker,
    now: later
  });
  assert.equal(recovered.action, 'recover');
  assert.equal(recovered.undeliveredAlert, false);
  assert.equal(recovered.alertDeliveryUnknown, true);
  const episode = recovered.marker.episodes[`swagkeys:${since}`];
  assert.equal(episode.pendingAlert, undefined, '전달 여부를 확인할 수 없는 알림 intent는 미전달로 정리한다');
  assert.equal(episode.unresolvedAlert.attempts, 2);
  assert.equal(episode.unresolvedAlert.outcome, 'unknown');
  assert.equal(episode.deliveredAlert, undefined);

  const closed = markDelivered(recovered.marker, {
    episodeKey: recovered.episodeKey,
    kind: 'recover',
    intentId: recovered.intentId,
    now: later
  });
  assert.equal(closed.updated, true);
  assert.equal(closed.marker.episodes[`swagkeys:${since}`].closedReason, 'alert-delivery-unknown');

  // 닫힌 뒤 도착한 알림 mark는 닫힌 episode를 되돌리지 않는다.
  const late = markDelivered(closed.marker, {
    episodeKey: recovered.episodeKey,
    kind: 'alert',
    intentId: `swagkeys:${since}|alert|2`,
    now: minutesAgo(-20)
  });
  assert.equal(late.updated, false);
  assert.equal(late.reason, 'episode-closed');
});

test('P2: a recovery escalate that is delivered closes the episode instead of leaving it open forever', () => {
  const since = hoursAgo(6);
  const marker = markerWith({
    key: `swagkeys:${since}`,
    value: {
      degradedSince: since,
      firstSeenAt: since,
      fallbackSources: ['status'],
      deliveredAlert: { notifiedAt: hoursAgo(5), channel: 'chat', attempts: 1, intentId: `swagkeys:${since}|alert|1` },
      recoveredAt: hoursAgo(1),
      pendingRecovery: {
        intentId: `swagkeys:${since}|recover|6`,
        createdAt: hoursAgo(1),
        attempts: MAX_DELIVERY_ATTEMPTS,
        lastAttemptAt: minutesAgo(60), outcome: 'failed', outcomeAt: minutesAgo(59),
        leaseUntil: minutesAgo(50)
      }
    }
  });
  const decision = decideDegradedAlert({
    health: healthOk(),
    slowRun: slowRun({ log: LOG_FRESH }),
    marker,
    now: NOW
  });
  assert.equal(decision.action, 'escalate');
  assert.equal(decision.reason, 'recovery-retry-exhausted');
  assert.equal(decision.escalateSource, 'recovery');
  assert.equal(decision.marker.episodes[`swagkeys:${since}`].pendingRecoveryEscalate.intentId, decision.intentId);

  const marked = markDelivered(decision.marker, {
    episodeKey: decision.episodeKey,
    kind: 'escalate',
    intentId: decision.intentId,
    now: NOW
  });
  assert.equal(marked.updated, true);
  assert.equal(marked.marker.episodes[`swagkeys:${since}`].closedReason, 'delivery-failed-closed');
  assert.equal(marked.marker.episodes[`swagkeys:${since}`].closedAt, NOW);
});

test('P2: CLI mark requires the intent token handed out with the pending card', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-intent-'));
  const markerFile = path.join(dir, 'degraded-alert.json');
  const since = hoursAgo(4);
  const alerted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  saveMarkerFile(markerFile, alerted.marker);

  const noIntent = runCli(['mark', '--episode', alerted.episodeKey, '--kind', 'alert', '--marker', markerFile, '--now', NOW]);
  assert.equal(noIntent.code, 2);
  assert.match(noIntent.stderr, /requires --intent/);
  assert.equal(JSON.parse(fs.readFileSync(markerFile, 'utf8')).episodes[alerted.episodeKey].deliveredAlert, undefined);

  const withIntent = runCli(['mark', '--episode', alerted.episodeKey, '--kind', 'alert', '--intent', alerted.intentId, '--marker', markerFile, '--now', NOW]);
  assert.equal(withIntent.code, 0, withIntent.stderr);
  assert.equal(JSON.parse(withIntent.stdout).updated, true);
});

test('P2: CLI holds when the snapshot file is missing and ties the health digest to the snapshot', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-snapshot-'));
  const since = hoursAgo(4);
  const inputs = writeInputs(dir, { healthRaw: healthDegraded({ since }), log: LOG_DEGRADED_STATUS, runIso: NOW });
  const markerFile = path.join(dir, 'degraded-alert.json');
  const run = JSON.parse(fs.readFileSync(inputs.runFile, 'utf8'));

  const missing = runCli([
    'check', '--health', inputs.healthFile, '--slow-run', inputs.runFile, '--swag-log', inputs.logFile,
    '--snapshot', path.join(dir, 'missing-snapshot.json'), '--marker', markerFile, '--now', NOW
  ]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /run-snapshot-missing/);
  assert.equal(fs.existsSync(markerFile), false, '증거 없이 pending을 만들지 않는다');

  const digest = createHash('sha256').update(fs.readFileSync(inputs.healthFile)).digest('hex');
  const snapshot = {
    runId: run.runs[0].databaseId,
    attempt: run.runs[0].attempt,
    healthRef: 'e'.repeat(40),
    healthCommitAt: run.runs[0].createdAt,
    healthSha256: digest,
    logSha256: createHash('sha256').update(LOG_DEGRADED_STATUS).digest('hex'),
    runUpdatedAt: run.view.updatedAt,
    collectedAt: NOW
  };
  const snapshotFile = path.join(dir, 'snapshot.json');
  fs.writeFileSync(snapshotFile, JSON.stringify(snapshot));
  const bound = runCli([
    'check', '--health', inputs.healthFile, '--slow-run', inputs.runFile, '--swag-log', inputs.logFile,
    '--snapshot', snapshotFile, '--marker', markerFile, '--now', NOW
  ]);
  assert.equal(bound.code, 0, bound.stderr);
  assert.equal(JSON.parse(bound.stdout.trim().slice('SWAGKEYS_DEGRADED_ALERT_JSON='.length)).action, 'alert');

  const wrongDigest = { ...snapshot, healthSha256: 'f'.repeat(64) };
  fs.writeFileSync(snapshotFile, JSON.stringify(wrongDigest));
  const mismatched = runCli([
    'check', '--health', inputs.healthFile, '--slow-run', inputs.runFile, '--swag-log', inputs.logFile,
    '--snapshot', snapshotFile, '--marker', path.join(dir, 'other-marker.json'), '--now', NOW
  ]);
  assert.equal(mismatched.code, 1);
  assert.match(mismatched.stderr, /health-digest-mismatch/);
});

test('P2: a stale unreadable lock is reclaimed without leaving a guard file behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-lock3-'));
  const markerFile = path.join(dir, 'degraded-alert.json');
  const lockFile = `${markerFile}.lock`;
  fs.writeFileSync(lockFile, 'not-json');
  const old = new Date(NOW_MS - 2 * 60 * 60 * 1000);
  fs.utimesSync(lockFile, old, old);
  const lock = acquireMarkerLock(markerFile, { now: NOW });
  assert.equal(lock.acquired, true);
  lock.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('P2: real gh logs — script echo and other steps are not SWAGKEYS failures', () => {
  const realLog = [
    'monitor-slow\tCheckout\t2026-12-04T09:40:25.8594354Z  * [new branch]        feat/swagkeys-degraded-chat-alert -> origin/feat/swagkeys-degraded-chat-alert',
    'monitor-slow\tRun regression tests\t2026-12-04T09:40:29.7619973Z ✔ SWAGKEYS stored fallback sources do not produce events (0.153317ms)',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:03.2750927Z ##[group]Run status=ok',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:03.2752271Z if ! npm run check:swagkeys; then',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:03.2752976Z   echo \'SWAGKEYS is temporarily unavailable after its built-in retries. Keeping the previous verified state and continuing.\'',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:03.2753469Z fi',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:03.2785254Z ##[endgroup]',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:05.4635588Z SWAGKEYS 예약판매 품목 현황: 45 rows (fresh)',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:05.7323198Z SWAGKEYS 일반 품목 입고 현황: 54 rows (fresh)',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:05.7453059Z SWAGKEYS announcement: 업데이트(26.12.04)',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:05.7453823Z SWAGKEYS status rows: 23',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:05.7488396Z SWAGKEYS GB starts due: 0',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:05.7489698Z No SWAGKEYS state update needed.',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:05.8696944Z [system] SWAGKEYS: unchanged (ok)'
  ].join('\n');
  const summary = summarizeSwagLog(realLog);
  assert.equal(summary.available, true);
  assert.equal(summary.hardFail, false, 'echo된 워크플로 스크립트는 하드 실패가 아니다');
  assert.equal(summary.degraded, false, '다른 단계의 테스트 이름·브랜치 목록은 fallback 근거가 아니다');
  assert.equal(summary.unattributedFallback, false);
  assert.equal(summary.explicitFresh, true);

  // 실제 실패 출력은 여전히 하드 실패로 읽는다.
  const failed = summarizeSwagLog([
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:03.2785254Z ##[endgroup]',
    'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-04T09:41:05.8690000Z SWAGKEYS is temporarily unavailable after its built-in retries. Keeping the previous verified state and continuing.'
  ].join('\n'));
  assert.equal(failed.hardFail, true);
});

test('missing or mixed snapshot bindings never issue an intent', () => {
  const health = healthDegraded({ since: hoursAgo(4) });
  const run = slowRun({ log: LOG_DEGRADED_STATUS });
  const marker = emptyMarker();
  const healthDigest = digest(JSON.stringify(health));
  const snapshot = snapshotFor(run, healthDigest, NOW);
  const base = { health, marker, slowRun: run, now: NOW, healthDigest };
  for (const [input, reason] of [
    [base, 'run-snapshot-missing'],
    [{ ...base, snapshot: { ...snapshot, attempt: 0 } }, 'run-attempt-missing'],
    [{ ...base, snapshot: { ...snapshot, runUpdatedAt: null } }, 'run-snapshot-time-mismatch'],
    [{ ...base, snapshot: { ...snapshot, logSha256: null } }, 'log-digest-missing'],
    [{ ...base, snapshot, slowRun: { ...run, log: run.log + '\n' } }, 'log-digest-mismatch']
  ]) {
    const result = decide(input);
    assert.equal(result.action, 'hold');
    assert.equal(result.reason, reason);
    assert.deepEqual(result.marker, marker);
  }
});

test('a source with no evidence, contradictory evidence, or invalid health does not issue a card', () => {
  const health = healthDegraded({ since: hoursAgo(4) });
  const decideLog = (log, raw = health) =>
    decideDegradedAlert({ health: raw, slowRun: slowRun({ log }), marker: emptyMarker(), now: NOW });
  for (const log of [
    LOG_DEGRADED_STATUS.split('\n').filter(line => !line.includes('입고 현황')).join('\n'),
    LOG_DEGRADED_STATUS + '\n' + LOG_FRESH,
    LOG_DEGRADED_STATUS + '\n' + 'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34Z SWAGKEYS other stored fallback'
  ]) {
    const decision = decideLog(log);
    assert.equal(decision.reason, 'swag-log-inconclusive');
    assert.deepEqual(decision.marker, emptyMarker());
  }
  for (const sources of [[], ['status', 'status'], ['status', 'unrecognized'], 'status']) {
    assert.equal(decideLog(LOG_DEGRADED_STATUS, healthDegraded({ since: hoursAgo(4), sources })).reason,
      'health-schema-invalid');
  }
});

test('alert and recovery escalations preserve separate intent histories', () => {
  const since = hoursAgo(10);
  const key = `swagkeys:${since}`;
  const failed = (lane, time) => ({
    intentId: `${key}|${lane}|6`, attempts: 6, createdAt: time, lastAttemptAt: time,
    leaseUntil: new Date(Date.parse(time) + 600000).toISOString(),
    outcome: 'failed', outcomeAt: time
  });
  const outage = decideDegradedAlert({
    health: healthDegraded({ since }), slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: markerWith({ key, value: {
      degradedSince: since, firstSeenAt: since, fallbackSources: ['status'],
      pendingAlert: failed('alert', hoursAgo(1))
    } }), now: NOW
  });
  assert.equal(outage.action, 'escalate');
  const pending = outage.marker.episodes[key].pendingAlertEscalate;
  const firstRecovery = decideDegradedAlert({
    health: healthOk(), slowRun: slowRun(), marker: outage.marker, now: NOW
  });
  assert.equal(firstRecovery.action, 'recover');
  firstRecovery.marker.episodes[key].pendingRecovery = failed('recover', NOW);
  const later = minutesAgo(-20);
  const recovery = decideDegradedAlert({
    health: healthOk(), slowRun: slowRun({ nowMs: Date.parse(later) }), marker: firstRecovery.marker, now: later
  });
  assert.equal(recovery.action, 'escalate');
  assert.equal(recovery.escalateSource, 'recovery');
  assert.deepEqual(recovery.marker.episodes[key].pendingAlertEscalate, pending);
  assert.notEqual(outage.intentId, recovery.intentId);
  for (const intentId of [undefined, '', '   ']) {
    assert.equal(markDelivered(recovery.marker, { episodeKey: key, kind: 'escalate', intentId, now: later }).reason,
      'intent-required');
  }
  assert.equal(markDelivered(recovery.marker, {
    episodeKey: key, kind: 'escalate', escalateSource: 'recovery', intentId: outage.intentId, now: later
  }).reason, 'intent-mismatch');
  const markedAlert = markDelivered(recovery.marker, {
    episodeKey: key, kind: 'escalate', intentId: outage.intentId, now: later
  });
  assert.equal(markedAlert.updated, true);
  const markedBoth = markDelivered(markedAlert.marker, {
    episodeKey: key, kind: 'escalate', intentId: recovery.intentId, now: later
  });
  assert.equal(markedBoth.updated, true);
  const episode = markedBoth.marker.episodes[key];
  assert.equal(episode.deliveredAlertEscalate.intentId, outage.intentId);
  assert.equal(episode.deliveredRecoveryEscalate.intentId, recovery.intentId);
  assert.equal(inspectMarker(markedBoth.marker).corrupt, false);
  const crossed = markDelivered(markedBoth.marker, {
    episodeKey: key, kind: 'escalate', escalateSource: 'recovery', intentId: outage.intentId, now: later
  });
  assert.equal(crossed.reason, 'intent-mismatch');
  assert.equal(crossed.expectedIntentId, recovery.intentId);
  assert.deepEqual(crossed.marker, markedBoth.marker);
});

test('explicit uncertain outcomes survive recovery and do not fall through to abandoned', () => {
  const first = decideDegradedAlert({
    health: healthDegraded({ since: hoursAgo(4) }), slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(), now: NOW
  });
  const uncertain = recordDelivery(first.marker, {
    episodeKey: first.episodeKey, kind: 'alert', intentId: first.intentId, outcome: 'unknown', now: NOW
  });
  assert.equal(uncertain.updated, true);
  const recovery = decideDegradedAlert({ health: healthOk(), slowRun: slowRun(), marker: uncertain.marker, now: NOW });
  assert.equal(recovery.action, 'recover');
  assert.equal(recovery.alertDeliveryUnknown, true);
  const later = minutesAgo(-11);
  const rerun = decideDegradedAlert({
    health: healthOk(), slowRun: slowRun({ nowMs: Date.parse(later) }), marker: recovery.marker, now: later
  });
  assert.equal(rerun.action, 'none');
  assert.equal(rerun.reason, 'delivery-outcome-unknown');
  assert.equal(rerun.marker.episodes[first.episodeKey].pendingRecovery.outcome, 'unknown');
  assert.equal(rerun.marker.episodes[first.episodeKey].unresolvedAlert.intentId, first.intentId);
});

test('permanently blocked recovery lanes do not starve another open episode', () => {
  const before = hoursAgo(1);
  const delivered = (key, lane) => ({
    intentId: `${key}|${lane}|1`, attempts: 1, notifiedAt: before, channel: 'chat'
  });
  const pending = (key, lane, attempts, outcome) => ({
    intentId: `${key}|${lane}|${attempts}`, attempts, createdAt: before, lastAttemptAt: before,
    leaseUntil: minutesAgo(50), ...(outcome ? { outcome, outcomeAt: before } : {})
  });
  const ready = (key, since) => ({
    degradedSince: since, firstSeenAt: since, fallbackSources: ['status'], deliveredAlert: delivered(key, 'alert')
  });
  const newerSince = hoursAgo(4);
  const olderSince = hoursAgo(10);
  const newest = `swagkeys:${newerSince}`;
  const older = `swagkeys:${olderSince}`;

  for (const [field, lane, outcome, reason] of [
    ['pendingRecovery', 'recover', 'unknown', 'delivery-outcome-unknown'],
    ['pendingRecovery', 'recover', undefined, 'delivery-outcome-unknown'],
    ['pendingRecoveryEscalate', 'escalate:recovery', 'unknown', 'delivery-outcome-unknown'],
    ['pendingRecoveryEscalate', 'escalate:recovery', 'failed', 'escalate-retry-exhausted']
  ]) {
    const episode = { ...ready(newest, newerSince), recoveredAt: before };
    if (lane === 'escalate:recovery') {
      episode.pendingRecovery = pending(newest, 'recover', MAX_DELIVERY_ATTEMPTS, 'failed');
      episode.recoveryExhaustedAt = minutesAgo(40);
    }
    episode[field] = pending(newest, lane, lane === 'recover' ? 1 : MAX_DELIVERY_ATTEMPTS, outcome);
    const original = emptyMarker();
    original.episodes[newest] = episode;
    original.episodes[older] = ready(older, olderSince);
    const evaluate = (marker, now = NOW) => decideDegradedAlert({
      health: healthOk(), slowRun: slowRun({ nowMs: Date.parse(now) }), marker, now
    });
    const next = evaluate(original);
    assert.equal(next.action, 'recover', `${lane}: ${outcome}`);
    assert.equal(next.episodeKey, older);
    const saved = next.marker.episodes[newest][field];
    assert.equal(saved.intentId, episode[field].intentId);
    assert.equal(saved.attempts, episode[field].attempts);
    assert.equal(saved.outcome, outcome || 'unknown');
    assert.equal(inspectMarker(next.marker).corrupt, false);

    const closed = markDelivered(next.marker, { episodeKey: older, kind: 'recover', intentId: next.intentId, now: NOW });
    assert.equal(closed.updated, true);
    const later = evaluate(closed.marker, minutesAgo(-60));
    assert.equal(later.action, 'none');
    assert.equal(later.reason, reason);
    assert.equal(later.episodeKey, newest);
    assert.deepEqual(later.marker.episodes[newest][field], saved);
  }
});

test('a delivered lane accepts only an exact delivered replay', () => {
  const since = hoursAgo(4);
  const key = `swagkeys:${since}`;
  const receipt = lane => ({
    intentId: `${key}|${lane}|2`, attempts: 2, notifiedAt: NOW, channel: 'chat'
  });
  for (const [kind, source, field, lane] of [
    ['alert', undefined, 'deliveredAlert', 'alert'],
    ['recover', undefined, 'deliveredRecovery', 'recover'],
    ['escalate', 'alert', 'deliveredAlertEscalate', 'escalate:alert'],
    ['escalate', 'recovery', 'deliveredRecoveryEscalate', 'escalate:recovery']
  ]) {
    const delivered = receipt(lane);
    const value = { degradedSince: since, firstSeenAt: since, fallbackSources: ['status'], [field]: delivered };
    if (source === 'alert') value.alertExhaustedAt = NOW;
    if (source === 'recovery') value.recoveryExhaustedAt = NOW;
    if (kind === 'recover' || source === 'recovery') {
      Object.assign(value, {
        recoveredAt: NOW, closedAt: NOW,
        closedReason: kind === 'recover' ? 'alert-undelivered' : 'alert-undelivered-delivery-failed'
      });
    }
    const marker = markerWith({ key, value });
    const input = { episodeKey: key, kind, escalateSource: source, intentId: delivered.intentId, now: NOW };
    assert.equal(inspectMarker(marker).corrupt, false, lane);
    const cases = [
      [{}, 'already-delivered'],
      [{ outcome: 'failed' }, 'outcome-conflict'],
      [{ outcome: 'unknown' }, 'outcome-conflict'],
      [{ intentId: `${key}|${lane}|1` }, 'intent-mismatch'],
      [{ intentId: `${key}|other|2` }, 'intent-mismatch'],
      [{ intentId: '' }, 'intent-required']
    ];
    for (const [patch, reason] of cases) {
      const result = recordDelivery(marker, { ...input, ...patch });
      assert.equal(result.reason, reason, lane);
      assert.equal(result.updated, false);
      assert.deepEqual(result.marker, marker);
      if (reason === 'intent-mismatch') assert.equal(result.expectedIntentId, delivered.intentId);
    }
  }
});

test('mandatory intent attempts and timeline are checked before updating a marker', () => {
  const first = decideDegradedAlert({
    health: healthDegraded({ since: hoursAgo(4) }), slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(), now: NOW
  });
  for (const patch of [{ attempts: 0 }, { attempts: '1' }, { attempts: 1.5 }, { lastAttemptAt: null },
    { leaseUntil: NOW }, { outcome: 'unknown' }, { intentId: 'another-episode|alert|1' }]) {
    const marker = structuredClone(first.marker);
    Object.assign(marker.episodes[first.episodeKey].pendingAlert, patch);
    assert.equal(inspectMarker(marker).corrupt, true, JSON.stringify(patch));
    assert.equal(markDelivered(marker, {
      episodeKey: first.episodeKey, kind: 'alert', intentId: first.intentId, now: NOW
    }).reason, 'marker-corrupt');
  }
});

test('simultaneous CLI processes issue at most one committed intent', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-contenders-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = new Date().toISOString();
  const since = new Date(Date.parse(now) - 4 * 3600000).toISOString();
  const input = writeInputs(dir, { healthRaw: healthDegraded({ since }), log: LOG_DEGRADED_STATUS, runIso: now });
  const marker = path.join(dir, 'marker.json');
  const args = ['check', '--health', input.healthFile, '--swag-log', input.logFile, '--slow-run', input.runFile,
    '--snapshot', input.snapshotFile, '--marker', marker, '--now', now];
  const contenders = Array.from({ length: 12 }, () => new Promise(resolve => {
    execFile(process.execPath, [CLI, ...args], (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  }));
  const results = await Promise.all(contenders);
  const emitted = results.filter(result => result.code === 0);
  assert.equal(emitted.length, 1, JSON.stringify(results));
  const quiet = results.filter(result => result.code !== 0);
  assert.equal(quiet.length, 11);
  for (const outcome of quiet) {
    assert.equal(outcome.code, 1);
    assert.equal(outcome.stdout, '');
    assert.match(outcome.stderr, /marker-locked|delivery-in-flight/);
  }
  const payload = JSON.parse(emitted[0].stdout.split('SWAGKEYS_DEGRADED_ALERT_JSON=')[1]);
  const stored = readMarkerFile(marker);
  assert.equal(stored.status, 'ok');
  assert.equal(stored.marker.version, 3);
  assert.equal(stored.marker.episodes[payload.episodeKey].pendingAlert.intentId, payload.intentId);
  assert.equal(stored.marker.episodes[payload.episodeKey].pendingAlert.attempts, 1);
});

test('legacy shared escalation and open delivered recovery markers fail closed', () => {
  const since = hoursAgo(4);
  const key = `swagkeys:${since}`;
  for (const patch of [
    { pendingEscalate: { source: 'alert' } },
    { deliveredRecovery: { notifiedAt: NOW, channel: 'chat', attempts: 1, intentId: `${key}|recover|1` }, recoveredAt: NOW }
  ]) {
    const legacy = { version: 2, updatedAt: NOW, episodes: {
      [key]: { degradedSince: since, firstSeenAt: since, fallbackSources: ['status'], ...patch }
    } };
    assert.equal(inspectMarker(legacy).corrupt, true);
  }
});
