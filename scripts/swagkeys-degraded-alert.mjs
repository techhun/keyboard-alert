#!/usr/bin/env node
// SWAGKEYS 3시간 연속 degraded 채팅 알림 1단계 CLI.
//
// check.sh 첫 단계에서 호출한다.
//   check  : 상태 파일(health), 최근 Slow 실행 요약, SWAGKEYS 단계 로그, 마커를 읽어
//            알림/복구가 필요하면 state/degraded-alert.json에 pending을 남기고
//            SWAGKEYS_DEGRADED_ALERT_JSON 한 줄을 출력한 뒤 exit 0으로 AI 실행을 연다.
//            필요 없으면 exit 1(기존 check.sh의 조용한 종료 규칙과 동일).
//   mark   : 카드 전달이 끝난 실행이 --kind alert|recover 로 완료를 기록한다.
//   status : 마커 요약(점검용).
//
// 이 CLI는 Discord/웹훅/네트워크를 전혀 사용하지 않는다. 전달은 피클 채팅(AI 실행)이 맡는다.
import fs from 'node:fs';
import path from 'node:path';

import {
  decideDegradedAlert,
  isActionableAction,
  loadMarkerFile,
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

function main() {
  const [command = 'check', ...rest] = process.argv.slice(2);
  const options = parseArgs(rest);
  const markerPath = options.marker || DEFAULT_MARKER;

  if (command === 'check') {
    const marker = loadMarkerFile(markerPath);
    const slowRunRaw = options['slow-run'] ? readJson(options['slow-run']) : null;
    const slowRun = options['slow-run']
      ? {
        runs: Array.isArray(slowRunRaw?.runs) ? slowRunRaw.runs : [],
        view: slowRunRaw?.view || null,
        lookupError: slowRunRaw ? String(slowRunRaw.lookupError || '') : 'slow-run-file-unreadable'
      }
      : { runs: [], view: null, lookupError: 'slow-run-not-provided' };
    const decision = decideDegradedAlert({
      health: readJson(options.health),
      slowRun: { ...slowRun, log: readText(options['swag-log']) },
      marker,
      now: options.now || new Date().toISOString()
    });

    const changed = JSON.stringify(normalizeMarker(decision.marker)) !== JSON.stringify(normalizeMarker(marker));
    if (changed) saveMarkerFile(markerPath, decision.marker);

    if (!isActionableAction(decision.action)) {
      process.stderr.write(`swagkeys-degraded-alert: ${decision.action} (${decision.reason})${decision.evidence ? ` run=${decision.evidence.runId || '?'} age=${decision.evidence.slowness ?? '?'}m fallback=${JSON.stringify(decision.evidence.fallbackSources || [])}` : ''}\n`);
      return 1;
    }

    const payload = {
      action: decision.action,
      type: decision.type,
      episodeKey: decision.episodeKey,
      degradedSince: decision.degradedSince,
      durationMinutes: decision.durationMinutes,
      fallbackSources: decision.fallbackSources || [],
      attempts: decision.attempts,
      runId: decision.evidence.runId,
      runFinishedAt: decision.evidence.runFinishedAt,
      healthStatus: decision.evidence.healthStatus,
      markerPath
    };
    process.stdout.write(`SWAGKEYS_DEGRADED_ALERT_JSON=${JSON.stringify(payload)}\n`);
    return 0;
  }

  if (command === 'mark') {
    const kind = options.kind === 'alert' || options.kind === 'recover' ? options.kind : '';
    if (!kind) {
      process.stderr.write('mark requires --kind alert|recover\n');
      return 2;
    }
    if (!options.episode) {
      process.stderr.write('mark requires --episode <episodeKey>\n');
      return 2;
    }
    const marker = loadMarkerFile(markerPath);
    const result = markDelivered(marker, {
      episodeKey: options.episode,
      kind,
      now: options.now || new Date().toISOString(),
      channel: options.channel || 'chat'
    });
    if (result.updated) saveMarkerFile(markerPath, result.marker);
    process.stdout.write(`${JSON.stringify({ updated: result.updated, reason: result.reason, episode: options.episode, kind, markerPath })}\n`);
    return result.reason === 'episode-not-found' ? 1 : 0;
  }

  if (command === 'status') {
    const marker = loadMarkerFile(markerPath);
    process.stdout.write(`${JSON.stringify(summarizeMarker(marker), null, 2)}\n`);
    return 0;
  }

  process.stderr.write('Usage: swagkeys-degraded-alert.mjs check|mark|status [--health f] [--slow-run f] [--swag-log f] [--marker f] [--now iso] [--episode key --kind alert|recover]\n');
  return 2;
}

try {
  process.exit(main());
} catch (error) {
  process.stderr.write(`swagkeys-degraded-alert failed: ${error?.stack || error}\n`);
  process.exit(2);
}
