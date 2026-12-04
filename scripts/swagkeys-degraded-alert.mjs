#!/usr/bin/env node
// SWAGKEYS 3시간 연속 degraded 채팅 알림 1단계 CLI.
//
// check.sh 첫 단계에서 호출한다.
//   check  : 상태 파일(health), 최근 Slow 실행 요약(+snapshot), SWAGKEYS 단계 로그, 마커를 읽어
//            알림/복구가 필요하면 state/degraded-alert.json에 pending을 남기고
//            SWAGKEYS_DEGRADED_ALERT_JSON 한 줄을 출력한 뒤 exit 0으로 AI 실행을 연다.
//            필요 없으면 exit 1(기존 check.sh의 조용한 종료 규칙과 동일).
//            판단을 보류(hold)했거나 마커가 손상됐으면 아무것도 쓰지 않고 exit 1.
//   mark   : 카드 전달이 끝난 실행이 --episode/--kind/--intent 로 완료를 기록한다.
//   status : 마커 요약(점검용).
//
// 이 CLI는 Discord/웹훅/네트워크를 전혀 사용하지 않는다. 전달은 피클 채팅(AI 실행)이 맡는다.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  acquireMarkerLock,
  decideDegradedAlert,
  isActionableAction,
  readMarkerFile,
  markDelivered,
  normalizeMarker,
  saveMarkerFile,
  summarizeMarker
} from './lib/swagkeys-degraded-alert.mjs';

const DEFAULT_MARKER = path.join('state', 'degraded-alert.json');

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      options[key] = true;
      continue;
    }
    options[key] = value;
    index += 1;
  }
  return options;
}

function readJson(file) {
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readText(file) {
  if (!file) return '';
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function emitHold(decision) {
  const evidence = decision.evidence || {};
  process.stderr.write(
    `swagkeys-degraded-alert: ${decision.action} (${decision.reason})`
    + `${evidence.runId ? ` run=${evidence.runId}` : ''}`
    + `${evidence.slowness !== null && evidence.slowness !== undefined ? ` age=${evidence.slowness}m` : ''}`
    + `${evidence.logFallbackSources ? ` logFallback=${JSON.stringify(evidence.logFallbackSources)}` : ''}`
    + `${evidence.healthFallbackSources ? ` healthFallback=${JSON.stringify(evidence.healthFallbackSources)}` : ''}`
    + `${evidence.healthIssues && evidence.healthIssues.length ? ` healthIssues=${JSON.stringify(evidence.healthIssues)}` : ''}`
    + '\n'
  );
}

function main() {
  const [command = 'check', ...rest] = process.argv.slice(2);
  const options = parseArgs(rest);
  const markerPath = options.marker || DEFAULT_MARKER;
  const now = typeof options.now === 'string' ? options.now : new Date().toISOString();

  if (command === 'check') {
    // lock을 먼저 잡고 그 안에서 마커를 읽는다. 읽기와 lock 사이에 다른 실행의 mark가
    // 지나가면 오래된 마커로 덮어쓰는 경합이 생긴다(P1-E).
    const lock = acquireMarkerLock(markerPath, { now });
    if (!lock.acquired) {
      process.stderr.write(`swagkeys-degraded-alert: hold (${lock.reason}: ${lock.detail || ''})\n`);
      return 1;
    }
    try {
      const markerInfo = readMarkerFile(markerPath);
      const slowRunRaw = options['slow-run'] ? readJson(options['slow-run']) : null;
      const slowRun = options['slow-run']
        ? {
          runs: Array.isArray(slowRunRaw?.runs) ? slowRunRaw.runs : [],
          view: slowRunRaw?.view || null,
          lookupError: slowRunRaw ? String(slowRunRaw.lookupError || '') : 'slow-run-file-unreadable'
        }
        : { runs: [], view: null, lookupError: 'slow-run-not-provided' };
      const healthText = readText(options.health);
      const healthDigest = options.health && healthText
        ? createHash('sha256').update(healthText).digest('hex')
        : '';
      // --snapshot을 넘겼는데 읽을 수 없으면 판정을 멈춘다(증거 없이 알림/복구를 단정하지 않는다).
      const snapshotRaw = options.snapshot ? readJson(options.snapshot) : null;
      const snapshot = !options.snapshot
        ? null
        : (snapshotRaw && typeof snapshotRaw === 'object' && !Array.isArray(snapshotRaw)
          ? {
            runId: snapshotRaw.runId ?? null,
            attempt: snapshotRaw.attempt ?? null,
            healthRef: snapshotRaw.healthRef ?? null,
            healthCommitAt: snapshotRaw.healthCommitAt ?? null,
            healthSha256: snapshotRaw.healthSha256 ?? null,
            collectedAt: snapshotRaw.collectedAt ?? null
          }
          : {
            runId: null,
            attempt: null,
            healthRef: null,
            healthCommitAt: null,
            healthSha256: null,
            collectedAt: null
          });
      const decision = decideDegradedAlert({
        health: readJson(options.health),
        slowRun: { ...slowRun, log: readText(options['swag-log']) },
        marker: markerInfo.marker,
        markerStatus: markerInfo.status,
        snapshot,
        healthDigest,
        now
      });

      if (decision.action === 'hold') {
        // 손상된 마커는 덮어쓰지 않는다. 보류 중에는 pending/attempts도 건드리지 않는다.
        emitHold(decision);
        if (markerInfo.status === 'corrupt') {
          process.stderr.write(`swagkeys-degraded-alert: marker file is corrupt (${markerInfo.error}); left untouched for inspection\n`);
        }
        return 1;
      }

      const changed = JSON.stringify(normalizeMarker(decision.marker)) !== JSON.stringify(normalizeMarker(markerInfo.marker));
      if (changed) saveMarkerFile(markerPath, decision.marker);

      if (!isActionableAction(decision.action)) {
        emitHold(decision);
        return 1;
      }

      const payload = {
        action: decision.action,
        reason: decision.reason || '',
        type: decision.type,
        episodeKey: decision.episodeKey,
        degradedSince: decision.degradedSince,
        durationMinutes: decision.durationMinutes,
        fallbackSources: decision.fallbackSources || [],
        undeliveredAlert: Boolean(decision.undeliveredAlert),
        attempts: decision.attempts,
        escalateAttempts: decision.escalateAttempts || null,
        intentId: decision.intentId || null,
        leaseUntil: decision.leaseUntil || null,
        escalateSource: decision.escalateSource || null,
        runId: decision.evidence?.runId ?? null,
        runFinishedAt: decision.evidence?.runFinishedAt ?? null,
        healthStatus: decision.evidence?.healthStatus ?? null,
        markerPath
      };
      process.stdout.write(`SWAGKEYS_DEGRADED_ALERT_JSON=${JSON.stringify(payload)}\n`);
      return 0;
    } finally {
      lock.release();
    }
  }

  if (command === 'mark') {
    const kind = ['alert', 'recover', 'escalate'].includes(options.kind) ? options.kind : '';
    if (!kind) {
      process.stderr.write('mark requires --kind alert|recover|escalate\n');
      return 2;
    }
    if (!options.episode) {
      process.stderr.write('mark requires --episode <episodeKey>\n');
      return 2;
    }
    // v2 마커는 카드와 함께 발급한 intent 토큰이 있어야만 완료를 기록한다(누락 시 완료 금지).
    if (typeof options.intent !== 'string' || !options.intent.trim()) {
      process.stderr.write('mark requires --intent <intentId> (the token handed out with the pending card)\n');
      return 2;
    }
    const lock = acquireMarkerLock(markerPath, { now });
    if (!lock.acquired) {
      process.stderr.write(`swagkeys-degraded-alert: mark hold (${lock.reason}: ${lock.detail || ''})\n`);
      return 1;
    }
    try {
      const markerInfo = readMarkerFile(markerPath);
      if (markerInfo.status === 'corrupt') {
        process.stderr.write(`swagkeys-degraded-alert: mark refused; marker file is corrupt (${markerInfo.error})\n`);
        return 1;
      }
      const result = markDelivered(markerInfo.marker, {
        episodeKey: options.episode,
        kind,
        intentId: typeof options.intent === 'string' ? options.intent : '',
        now,
        channel: options.channel || 'chat'
      });
      if (result.updated) saveMarkerFile(markerPath, result.marker);
      process.stdout.write(`${JSON.stringify({
        updated: result.updated,
        reason: result.reason,
        episode: options.episode,
        kind,
        markerPath,
        ...(result.expectedIntentId ? { expectedIntentId: result.expectedIntentId } : {})
      })}\n`);
      return result.updated ? 0 : 1;
    } finally {
      lock.release();
    }
  }

  if (command === 'status') {
    const markerInfo = readMarkerFile(markerPath);
    process.stdout.write(`${JSON.stringify({
      markerStatus: markerInfo.status,
      error: markerInfo.error,
      issues: markerInfo.issues,
      ...summarizeMarker(markerInfo.marker)
    }, null, 2)}\n`);
    return 0;
  }

  process.stderr.write('Usage: swagkeys-degraded-alert.mjs check|mark|status [--health f] [--slow-run f] [--swag-log f] [--snapshot f] [--marker f] [--now iso] [--episode key --kind alert|recover|escalate --intent id]\n');
  return 2;
}

try {
  process.exit(main());
} catch (error) {
  process.stderr.write(`swagkeys-degraded-alert failed: ${error?.stack || error}\n`);
  process.exit(2);
}
