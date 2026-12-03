import fs from 'node:fs';

const DISCORD_WEBHOOK_URL = (process.env.SYSTEM_DISCORD_WEBHOOK_URL || '').trim();
const FAILURE_THRESHOLD = 3;
const FAILURE_REMINDER_AFTER_MS = 12 * 60 * 60 * 1000;
const DEGRADED_ALERT_AFTER_MS = 60 * 60 * 1000;
// SWAGKEYS 수집은 Pickle이 자기 채팅으로 보고한다(2026-11-15 사용자 선택: 피클 채팅으로만).
// 이 워크플로는 상태만 기록하고, 디스코드 시스템 채널로는 더 이상 오류/복구 알림을 보내지 않는다.
const PICKLE_REPORTED_SOURCES = new Set(['swagkeys']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clean(value) {
  return String(value ?? '').replace(/\r/g, '').replace(/\s+/g, ' ').trim();
}

function truncate(value, maxLength = 1000) {
  const text = clean(value) || '—';
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

function currentRunId() {
  return clean(process.env.GITHUB_RUN_ID);
}

function runUrl() {
  const repository = clean(process.env.GITHUB_REPOSITORY);
  const runId = currentRunId();
  return repository && runId ? `https://github.com/${repository}/actions/runs/${runId}` : '';
}

async function postDiscord(embed) {
  if (!DISCORD_WEBHOOK_URL) return false;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Keyboard Alert · System',
        allowed_mentions: { parse: [] },
        embeds: [embed]
      })
    });

    if (response.ok) return true;

    if (response.status === 429 && attempt < 3) {
      let retryAfter = 1;
      try {
        retryAfter = Number((await response.json())?.retry_after) || 1;
      } catch {}
      await sleep(Math.ceil(retryAfter * 1000));
      continue;
    }

    throw new Error(`System Discord webhook failed: ${response.status} ${await response.text()}`);
  }

  return false;
}

function statePath(group) {
  if (group === 'fast') return 'system-health-fast.json';
  if (group === 'slow') return 'system-health-slow.json';
  throw new Error(`Unknown system health group: ${group}`);
}

function loadState(group) {
  const path = statePath(group);
  try {
    const parsed = JSON.parse(fs.readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return { version: 1, initialized: true, updatedAt: null, sources: {} };
}

function saveState(group, state) {
  fs.writeFileSync(
    statePath(group),
    JSON.stringify({
      version: 1,
      initialized: true,
      updatedAt: new Date().toISOString(),
      sources: state.sources || {}
    }, null, 2) + '\n'
  );
}

function baseEmbed(title) {
  const url = runUrl();
  return {
    title,
    ...(url ? { url } : {}),
    footer: { text: 'keyboard-alert · system monitor' },
    timestamp: new Date().toISOString()
  };
}

function failureCount(source) {
  const value = Number(source?.consecutiveFailures || 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function clearPendingFailure(source) {
  const next = { ...source };
  delete next.consecutiveFailures;
  delete next.lastFailureRunId;
  delete next.lastFailureAt;
  delete next.failureAlertedAt;
  delete next.failureReminderAt;
  return next;
}

function clearDegraded(source) {
  const next = { ...source };
  delete next.mode;
  delete next.degradedSince;
  delete next.fallbackSources;
  delete next.degradedAlertedAt;
  return next;
}

function loadDegradedInfo(sourceKey) {
  if (sourceKey !== 'swagkeys') return { sources: [], since: '' };
  try {
    const parsed = JSON.parse(fs.readFileSync('swagkeys-state.json', 'utf8'));
    const fallbackEntries = (value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.entries(value)
      : [];
    // Roadmap/status and reservation/stock tables keep separate fallback clocks.
    const entries = [
      ...fallbackEntries(parsed?.fallbackSince),
      ...fallbackEntries(parsed?.schedule?.fallbackSince)
    ];
    const timestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
      ? Date.parse(value)
      : Infinity;
    entries.sort((a, b) => timestamp(a[1]) - timestamp(b[1]));
    return {
      // Even a malformed timestamp must not turn an active fallback into a recovery.
      sources: [...new Set(entries.map(([key]) => key))],
      since: entries.find(([, value]) => Number.isFinite(timestamp(value)))?.[1] || ''
    };
  } catch {
    return { sources: [], since: '' };
  }
}

async function transition(group, sourceKey, status, label, detail = '') {
  if (!['ok', 'fail', 'degraded'].includes(status)) throw new Error(`Unknown health status: ${status}`);

  const state = loadState(group);
  state.sources ||= {};

  const previous = state.sources[sourceKey] || {};
  const previousStatus = previous.status || null;
  const runId = currentRunId();
  const now = new Date().toISOString();
  const pickleReported = PICKLE_REPORTED_SOURCES.has(sourceKey);
  const canAlert = Boolean(DISCORD_WEBHOOK_URL) && !pickleReported;

  // A successful checker exit may still mean it used retained data. Classify
  // both sets of fallback sources here, before any failure/recovery transition.
  const degraded = status !== 'fail' ? loadDegradedInfo(sourceKey) : { sources: [], since: '' };
  if (status === 'ok' && degraded.sources.length) status = 'degraded';

  if (status === 'degraded') {
    // Keep the continuous degraded episode clock until every fallback clears.
    // A partially recovered source must not postpone the warning threshold.
    const nowMs = Date.parse(now);
    const validClocks = [previous.degradedSince, degraded.since]
      .filter(value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) <= nowMs)
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const degradedSince = validClocks[0] || now;
    const fallbackSources = degraded.sources.length
      ? degraded.sources
      : Array.isArray(previous.fallbackSources) ? previous.fallbackSources : [];
    const degradedAgeMs = Math.max(0, Date.parse(now) - Date.parse(degradedSince));

    const next = {
      ...previous,
      mode: 'degraded',
      degradedSince,
      fallbackSources
    };

    if (degradedAgeMs >= DEGRADED_ALERT_AFTER_MS && !previous.degradedAlertedAt) {
      if (canAlert) {
        const durationMinutes = Math.floor(degradedAgeMs / 60000);
        await postDiscord({
          ...baseEmbed(`⚠️ 수집 지연 · ${label}`),
          description: 'fresh 수집이 1시간 이상 확인되지 않아 저장된 검증 데이터를 사용하고 있습니다.',
          fields: [
            { name: '그룹', value: group.toUpperCase(), inline: true },
            { name: '상태', value: 'DEGRADED', inline: true },
            { name: '지연', value: `${durationMinutes}분`, inline: true },
            {
              name: 'Fallback',
              value: fallbackSources.length ? fallbackSources.join(', ') : 'unknown',
              inline: false
            }
          ]
        });
        next.degradedAlertedAt = now;
        console.log(`[system] ${label}: degraded warning sent after ${durationMinutes}m`);
      } else if (pickleReported) {
        console.log(`[system] ${label}: degraded warning not sent to Discord (Pickle reports this source).`);
      } else {
        console.log(`[system] SYSTEM_DISCORD_WEBHOOK_URL is not configured. ${label} degraded warning remains pending.`);
      }
    }

    const changed = JSON.stringify(previous) !== JSON.stringify(next);
    if (changed) saveState(group, { ...state, sources: { ...state.sources, [sourceKey]: next } });
    console.log(`[system] ${label}: degraded fallback; health status preserved as ${previousStatus || 'unknown'}`);
    return;
  }

  if (status === 'fail') {
    const previousFailures = failureCount(previous);
    const sameRun = Boolean(runId && previous.lastFailureRunId === runId);
    const consecutiveFailures = sameRun ? previousFailures : previousFailures + 1;

    if (previousStatus === 'fail') {
      const reminderBase = previous.failureReminderAt
        || previous.failureAlertedAt
        || previous.changedAt
        || previous.lastFailureAt
        || now;
      const reminderAgeMs = Math.max(0, Date.parse(now) - Date.parse(reminderBase));

      if (reminderAgeMs >= FAILURE_REMINDER_AFTER_MS) {
        if (canAlert) {
          const failureSince = previous.changedAt || previous.lastFailureAt || reminderBase;
          const durationHours = Math.max(1, Math.floor((Date.parse(now) - Date.parse(failureSince)) / (60 * 60 * 1000)));
          await postDiscord({
            ...baseEmbed(`🚨 수집 오류 지속 · ${label}`),
            description: truncate(detail || '수집 오류가 장시간 계속되고 있습니다. 기존 검증된 state를 유지합니다.'),
            fields: [
              { name: '그룹', value: group.toUpperCase(), inline: true },
              { name: '상태', value: '오류 지속', inline: true },
              { name: '지속', value: `${durationHours}시간+`, inline: true }
            ]
          });
          state.sources[sourceKey] = {
            ...previous,
            failureReminderAt: now,
            lastFailureRunId: runId || previous.lastFailureRunId || null,
            lastFailureAt: now
          };
          saveState(group, state);
          console.log(`[system] ${label}: persistent failure reminder sent after ${durationHours}h`);
        } else if (pickleReported) {
          console.log(`[system] ${label}: persistent failure reminder not sent to Discord (Pickle reports this source).`);
        } else {
          console.log(`[system] SYSTEM_DISCORD_WEBHOOK_URL is not configured. ${label} persistent failure reminder remains pending.`);
        }
      } else {
        console.log(`[system] ${label}: unchanged (fail)`);
      }
      return;
    }

    if (consecutiveFailures < FAILURE_THRESHOLD) {
      state.sources[sourceKey] = {
        ...previous,
        consecutiveFailures,
        lastFailureRunId: runId || previous.lastFailureRunId || null,
        lastFailureAt: now
      };
      saveState(group, state);
      console.log(`[system] ${label}: transient failure ${consecutiveFailures}/${FAILURE_THRESHOLD}; alert suppressed`);
      return;
    }

    if (!canAlert) {
      state.sources[sourceKey] = {
        ...previous,
        consecutiveFailures,
        lastFailureRunId: runId || previous.lastFailureRunId || null,
        lastFailureAt: now
      };
      saveState(group, state);
      console.log(pickleReported
        ? `[system] ${label}: failure not sent to Discord (Pickle reports this source).`
        : `[system] SYSTEM_DISCORD_WEBHOOK_URL is not configured. ${label} failure threshold reached; alert remains pending.`);
      return;
    }

    await postDiscord({
      ...baseEmbed(`🚨 수집 오류 · ${label}`),
      description: truncate(detail || '여러 실행에서 연속으로 수집에 실패했습니다. 기존 검증된 state를 유지합니다.'),
      fields: [
        { name: '그룹', value: group.toUpperCase(), inline: true },
        { name: '상태', value: '오류', inline: true },
        { name: '연속 실패', value: `${consecutiveFailures}회`, inline: true }
      ]
    });

    const failedSource = {
      ...clearDegraded(previous),
      status: 'fail',
      changedAt: now,
      consecutiveFailures,
      lastFailureRunId: runId || previous.lastFailureRunId || null,
      lastFailureAt: now,
      failureAlertedAt: now
    };
    delete failedSource.failureReminderAt;
    state.sources[sourceKey] = failedSource;
    saveState(group, state);
    console.log(`[system] ${label}: ${previousStatus || 'unknown'} -> fail after ${consecutiveFailures} consecutive runs`);
    return;
  }

  const hadPendingFailures = failureCount(previous) > 0;

  if (previousStatus === 'fail') {
    if (!canAlert) {
      console.log(pickleReported
        ? `[system] ${label}: recovery not sent to Discord (Pickle reports this source).`
        : `[system] SYSTEM_DISCORD_WEBHOOK_URL is not configured. ${label} recovery remains pending.`);
      if (!pickleReported) return;
    }

    if (canAlert) {
      await postDiscord({
        ...baseEmbed(`✅ 복구 · ${label}`),
        description: '정상 수집이 다시 확인되었습니다.',
        fields: [
          { name: '그룹', value: group.toUpperCase(), inline: true },
          { name: '상태', value: '정상', inline: true }
        ]
      });
    }

    state.sources[sourceKey] = {
      ...clearDegraded(clearPendingFailure(previous)),
      status: 'ok',
      changedAt: now
    };
    saveState(group, state);
    console.log(`[system] ${label}: fail -> ok`);
    return;
  }

  const hadDegradedWarning = Boolean(previous.degradedAlertedAt);
  const wasDegraded = previous.mode === 'degraded' || Boolean(previous.degradedSince);
  if (wasDegraded) {
    if (hadDegradedWarning && canAlert) {
      await postDiscord({
        ...baseEmbed(`✅ 수집 지연 해소 · ${label}`),
        description: 'fresh 수집이 다시 확인되었습니다.',
        fields: [
          { name: '그룹', value: group.toUpperCase(), inline: true },
          { name: '상태', value: '정상', inline: true }
        ]
      });
    }
    state.sources[sourceKey] = clearDegraded(clearPendingFailure(previous));
    saveState(group, state);
    console.log(`[system] ${label}: degraded -> ok`);
    return;
  }

  if (!previousStatus) {
    state.sources[sourceKey] = {
      status: 'ok',
      changedAt: now
    };
    saveState(group, state);
    console.log(`[system] ${label}: unknown -> ok`);
    return;
  }

  if (hadPendingFailures) {
    state.sources[sourceKey] = clearPendingFailure(previous);
    saveState(group, state);
    console.log(`[system] ${label}: recovered before alert threshold; pending failures reset`);
    return;
  }

  console.log(`[system] ${label}: unchanged (ok)`);
}

async function incident(label, detail = '') {
  if (!DISCORD_WEBHOOK_URL) {
    console.log(`[system] SYSTEM_DISCORD_WEBHOOK_URL is not configured. Incident not sent: ${label}`);
    return;
  }

  await postDiscord({
    ...baseEmbed(`🚨 워크플로 오류 · ${label}`),
    description: truncate(detail || 'GitHub Actions 워크플로 단계가 실패했습니다.'),
    fields: [{ name: '확인', value: '제목을 눌러 GitHub Actions 실행 로그를 확인하세요.', inline: false }]
  });
  console.log(`[system] Incident sent: ${label}`);
}

const [command, ...args] = process.argv.slice(2);

if (command === 'transition') {
  const [group, sourceKey, status, label, detail = ''] = args;
  await transition(group, sourceKey, status, label, detail);
} else if (command === 'incident') {
  const [label, detail = ''] = args;
  await incident(label, detail);
} else {
  throw new Error('Usage: system-health.mjs transition <fast|slow> <source-key> <ok|fail|degraded> <label> [detail] | incident <label> [detail]');
}
