import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  DEGRADED_ALERT_AFTER_MS,
  MAX_DELIVERY_ATTEMPTS,
  acquireMarkerLock,
  decideDegradedAlert,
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
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS announcement: 업데이트(26.11.20)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6817466Z SWAGKEYS status rows: 23 (stored fallback)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6832348Z SWAGKEYS product changes: 0',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6899999Z [system] SWAGKEYS: degraded fallback; health status preserved as ok'
].join('\n');

const LOG_DEGRADED_ROADMAP_ONLY = [
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS announcement: 업데이트(26.11.20) (stored fallback)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6817466Z SWAGKEYS status rows: 23',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6899999Z [system] SWAGKEYS: degraded fallback; health status preserved as ok'
].join('\n');

const LOG_FRESH = [
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS announcement: 업데이트(26.11.20)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6817466Z SWAGKEYS status rows: 23',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6832348Z SWAGKEYS product changes: 0',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6833958Z No SWAGKEYS state update needed.'
].join('\n');

const LOG_RECOVERED = [
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS announcement: 업데이트(26.11.20)',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6817466Z SWAGKEYS status rows: 23',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6899999Z [system] SWAGKEYS: degraded -> ok'
].join('\n');

const LOG_HARD_FAIL = [
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6816762Z SWAGKEYS is temporarily unavailable after its built-in retries. Keeping the previous verified state and continuing.',
  'monitor-slow\tCheck SWAGKEYS roadmap\t2026-12-03T23:51:34.6899999Z [system] SWAGKEYS: ok -> fail after 3 consecutive runs'
].join('\n');

function slowRun({ nowMs = NOW_MS, ageMinutes = 4, conclusion = 'success', stepConclusion = 'success', log = LOG_FRESH, runId = 47223215878 } = {}) {
  const finishedAt = new Date(nowMs - ageMinutes * 60 * 1000).toISOString();
  return {
    runs: [{ databaseId: runId, status: 'completed', conclusion, createdAt: finishedAt, updatedAt: finishedAt }],
    view: {
      databaseId: runId,
      jobs: [{ name: 'monitor-slow', steps: [{ name: 'Check SWAGKEYS roadmap', conclusion: stepConclusion }] }]
    },
    log
  };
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
  assert.equal(summarizeSlowRun({ ...slowRun(), view: { databaseId: 47223215878, jobs: [{ name: 'monitor-slow', steps: [] }] } }, NOW_MS).freshReason, 'swagkeys-step-missing');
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

test('a leftover pending retries once per evaluation inside a single episode', () => {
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
    marker: first.marker,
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
  const delivered = markDelivered(first.marker, { episodeKey: first.episodeKey, kind: 'alert', now: NOW });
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

test('P1: log fallback sources and health fallback sources must overlap before an alert', () => {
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

  // 교집합이 있으면(부분 복구로 한쪽만 줄어든 경우) 그대로 진행한다.
  const overlapping = decideDegradedAlert({
    health: healthDegraded({ since, sources: ['roadmap', 'status'] }),
    slowRun: slowRun({ log: LOG_DEGRADED_ROADMAP_ONLY }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(overlapping.action, 'alert');
  assert.deepEqual(overlapping.fallbackSources, ['roadmap', 'status']);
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
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', now: minutesAgo(90) });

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
    marker: recovery.marker,
    now: minutesAgo(-60)
  });
  assert.equal(retried.action, 'retry-recover');

  const done = markDelivered(retried.marker, { episodeKey: retried.episodeKey, kind: 'recover', now: NOW });
  assert.equal(done.updated, true);
  assert.equal(done.marker.episodes[`swagkeys:${since}`].closedAt, NOW);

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
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', now: minutesAgo(120) });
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
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', now: minutesAgo(60) });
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
      pendingAlert: { createdAt: since, attempts: MAX_DELIVERY_ATTEMPTS, lastAttemptAt: minutesAgo(60) }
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

  const again = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(minutesAgo(-60)), log: LOG_DEGRADED_STATUS }),
    marker: decision.marker,
    now: minutesAgo(-60)
  });
  assert.equal(again.action, 'none');
  assert.equal(again.reason, 'retry-exhausted');
});

test('markDelivered is idempotent and refuses unknown episodes', () => {
  const since = hoursAgo(4);
  const alerted = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: emptyMarker(),
    now: NOW
  });
  const first = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', now: NOW });
  const second = markDelivered(first.marker, { episodeKey: alerted.episodeKey, kind: 'alert', now: NOW });
  assert.equal(second.updated, false);
  assert.equal(second.reason, 'already-delivered');
  assert.equal(first.marker.episodes[alerted.episodeKey].pendingAlert, undefined);
  assert.equal(first.marker.episodes[alerted.episodeKey].deliveredAlert.attempts, 1);

  const unknown = markDelivered(first.marker, { episodeKey: 'swagkeys:nope', kind: 'alert', now: NOW });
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
    marker.episodes[key] = { degradedSince: key.slice(9), deliveredAlert: { notifiedAt: NOW, channel: 'chat', attempts: 1 }, closedAt: NOW };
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
    return run(['check', '--health', healthFile, '--slow-run', runFile, '--swag-log', logFile, '--marker', markerFile, '--now', now]);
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

  // second process (restart): the pending is retried, still one episode
  const second = check(NOW);
  assert.equal(second.code, 0);
  const secondPayload = JSON.parse(second.stdout.trim().slice('SWAGKEYS_DEGRADED_ALERT_JSON='.length));
  assert.equal(secondPayload.action, 'retry-alert');
  assert.equal(secondPayload.attempts, 2);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(markerFile, 'utf8')).episodes).length, 1);

  // the card was sent: mark delivered, then a later process must stay quiet
  const mark = run(['mark', '--episode', payload.episodeKey, '--kind', 'alert', '--marker', markerFile, '--now', NOW]);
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
  const markRecovery = run(['mark', '--episode', payload.episodeKey, '--kind', 'recover', '--marker', markerFile, '--now', minutesAgo(-120)]);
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
  return { healthFile, runFile, logFile };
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
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', now: minutesAgo(30) });
  const full = `${JSON.stringify(delivered.marker, null, 2)}\n`;
  fs.writeFileSync(markerFile, full.slice(0, Math.floor(full.length / 2)));
  const corruptBytes = fs.readFileSync(markerFile, 'utf8');

  const inputs = writeInputs(dir, { healthRaw: healthDegraded({ since }), log: LOG_DEGRADED_STATUS, runIso: NOW });
  const result = runCli(['check', '--health', inputs.healthFile, '--slow-run', inputs.runFile, '--swag-log', inputs.logFile, '--marker', markerFile, '--now', NOW]);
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
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', now: NOW });
  const wrongRecovery = markDelivered(delivered.marker, { episodeKey: alerted.episodeKey, kind: 'recover', now: NOW });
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
      pendingAlert: { intentId: `swagkeys:${since}|alert|2`, createdAt: since, attempts: 2, lastAttemptAt: minutesAgo(70) }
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
      pendingAlert: { intentId: `${key}|alert|1`, createdAt: NOW, attempts: 1, lastAttemptAt: NOW }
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
  const delivered = markDelivered(alerted.marker, { episodeKey: alerted.episodeKey, kind: 'alert', now: minutesAgo(60) });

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
  const retried = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ nowMs: Date.parse(nextHour), log: LOG_DEGRADED_STATUS }),
    marker: first.marker,
    now: nextHour
  });
  assert.equal(retried.action, 'retry-alert');
  assert.equal(retried.attempts, 2);
  assert.notEqual(retried.intentId, intent);
});

test('P1: the collected snapshot must belong to the run being judged', () => {
  const since = hoursAgo(4);
  const base = { health: healthDegraded({ since }), slowRun: slowRun({ log: LOG_DEGRADED_STATUS }), marker: emptyMarker(), now: NOW };
  const bound = decideDegradedAlert({ ...base, snapshot: { runId: 47223215878, healthRef: 'deadbeef' } });
  assert.equal(bound.action, 'alert');

  const wrongRun = decideDegradedAlert({ ...base, snapshot: { runId: 999, healthRef: 'deadbeef' } });
  assert.equal(wrongRun.action, 'hold');
  assert.equal(wrongRun.reason, 'run-snapshot-mismatch');

  const noRef = decideDegradedAlert({ ...base, snapshot: { runId: 47223215878, healthRef: '' } });
  assert.equal(noRef.action, 'hold');
  assert.equal(noRef.reason, 'health-ref-missing');

  const noRun = decideDegradedAlert({ ...base, snapshot: { runId: null, healthRef: 'deadbeef' } });
  assert.equal(noRun.action, 'hold');
  assert.equal(noRun.reason, 'run-snapshot-missing');
});

test('P1: a held lock blocks a second process from rewriting the marker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-lock-'));
  const markerFile = path.join(dir, 'degraded-alert.json');
  fs.writeFileSync(markerFile, JSON.stringify(emptyMarker()));
  const before = fs.readFileSync(markerFile, 'utf8');
  fs.writeFileSync(`${markerFile}.lock`, JSON.stringify({ pid: 1, token: 'other', at: new Date().toISOString() }));

  const since = hoursAgo(4);
  const inputs = writeInputs(dir, { healthRaw: healthDegraded({ since }), log: LOG_DEGRADED_STATUS, runIso: new Date().toISOString() });
  const result = runCli(['check', '--health', inputs.healthFile, '--slow-run', inputs.runFile, '--swag-log', inputs.logFile, '--marker', markerFile]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /marker-locked/);
  assert.equal(fs.readFileSync(markerFile, 'utf8'), before);

  // 오래된 lock은 회수하고 정상 판정한다.
  const staleLock = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  fs.writeFileSync(`${markerFile}.lock`, JSON.stringify({ pid: 1, token: 'stale', at: staleLock }));
  const recovered = runCli(['check', '--health', inputs.healthFile, '--slow-run', inputs.runFile, '--swag-log', inputs.logFile, '--marker', markerFile]);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(JSON.parse(fs.readFileSync(markerFile, 'utf8')).episodes[`swagkeys:${since}`].pendingAlert.attempts, 1);
});

test('marker saves are atomic and leave no temporary files behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swagkeys-degraded-save-'));
  const markerFile = path.join(dir, 'nested', 'degraded-alert.json');
  const marker = emptyMarker();
  marker.episodes['swagkeys:2026-12-01T00:00:00.000Z'] = { degradedSince: '2026-12-01T00:00:00.000Z', firstSeenAt: NOW };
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
