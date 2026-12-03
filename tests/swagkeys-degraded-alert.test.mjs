import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  DEGRADED_ALERT_AFTER_MS,
  MAX_DELIVERY_ATTEMPTS,
  decideDegradedAlert,
  emptyMarker,
  markDelivered,
  normalizeMarker,
  readSwagkeysHealth,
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
  assert.deepEqual(summarizeSwagLog(''), { available: false, degraded: false, degradedRecovered: false, hardFail: false, roadmapFallback: false, statusFallback: false, explicitFresh: false });
  const degraded = summarizeSwagLog(LOG_DEGRADED_STATUS);
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.statusFallback, true);
  assert.equal(degraded.explicitFresh, false);
  const roadmapOnly = summarizeSwagLog(LOG_DEGRADED_ROADMAP_ONLY);
  assert.equal(roadmapOnly.roadmapFallback, true);
  assert.equal(roadmapOnly.statusFallback, false);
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
  // partway through: only the roadmap was fresh, the status table still used stored data.
  const partial = decideDegradedAlert({
    health: healthDegraded({ since, sources: ['status'] }),
    slowRun: slowRun({ log: LOG_DEGRADED_ROADMAP_ONLY }),
    marker: emptyMarker(),
    now: NOW
  });
  assert.equal(partial.action, 'alert');
  assert.equal(partial.durationMinutes, 300);
  assert.deepEqual(partial.fallbackSources, ['status']);
  assert.equal(partial.episodeKey, `swagkeys:${since}`);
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
  for (const since of ['not-a-date', new Date(NOW_MS + 60 * 60 * 1000).toISOString()]) {
    const decision = decideDegradedAlert({
      health: healthDegraded({ since }),
      slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
      marker: emptyMarker(),
      now: NOW
    });
    assert.equal(decision.action, 'hold', String(since));
    assert.equal(decision.reason, 'degraded-since-invalid');
  }
});

test('delivery retries stop after the attempt cap so hourly AI runs are not burned forever', () => {
  const since = hoursAgo(9);
  const decision = decideDegradedAlert({
    health: healthDegraded({ since }),
    slowRun: slowRun({ log: LOG_DEGRADED_STATUS }),
    marker: markerWith({
      key: `swagkeys:${since}`,
      value: {
        degradedSince: since,
        firstSeenAt: since,
        lastSeenAt: since,
        fallbackSources: ['status'],
        pendingAlert: { createdAt: since, attempts: MAX_DELIVERY_ATTEMPTS, lastAttemptAt: minutesAgo(60) }
      }
    }),
    now: NOW
  });
  assert.equal(decision.action, 'none');
  assert.equal(decision.reason, 'retry-exhausted');
  assert.equal(decision.marker.episodes[`swagkeys:${since}`].pendingAlert.attempts, MAX_DELIVERY_ATTEMPTS);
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
