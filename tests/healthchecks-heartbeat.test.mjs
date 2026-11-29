import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildPingUrl, sendHeartbeat } from '../scripts/healthchecks-ping.mjs';

const fastWorkflowPath = fileURLToPath(new URL('../.github/workflows/keyboard-alert-fast.yml', import.meta.url));
const slowWorkflowPath = fileURLToPath(new URL('../.github/workflows/keyboard-alert-slow.yml', import.meta.url));

test('healthchecks heartbeat builds start, success, and fail URLs', () => {
  const base = 'https://hc-ping.com/11111111-2222-3333-4444-555555555555/';

  assert.equal(
    buildPingUrl(base, 'start'),
    'https://hc-ping.com/11111111-2222-3333-4444-555555555555/start'
  );
  assert.equal(
    buildPingUrl(base, 'success'),
    'https://hc-ping.com/11111111-2222-3333-4444-555555555555/'
  );
  assert.equal(
    buildPingUrl(base, 'fail'),
    'https://hc-ping.com/11111111-2222-3333-4444-555555555555/fail'
  );
});

test('healthchecks heartbeat skips cleanly when URL is not configured', async () => {
  let calls = 0;
  const result = await sendHeartbeat('', 'success', {
    fetchImpl: async () => {
      calls += 1;
      return { ok: true };
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(calls, 0);
});

test('healthchecks heartbeat retries without throwing into the monitored workflow', async () => {
  let calls = 0;
  const result = await sendHeartbeat('https://hc-ping.com/example', 'success', {
    attempts: 3,
    retryDelayMs: 0,
    timeoutMs: 100,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 503 };
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.skipped, false);
  assert.equal(result.attempts, 3);
  assert.equal(calls, 3);
});

test('healthchecks heartbeat rejects unsupported signal names', () => {
  assert.throws(() => buildPingUrl('https://hc-ping.com/example', 'unknown'), /Unknown heartbeat signal/);
});

test('Fast workflow emits start, success, and failure heartbeat signals', () => {
  const workflow = fs.readFileSync(fastWorkflowPath, 'utf8');

  assert.match(workflow, /HEALTHCHECKS_FAST_URL/);
  assert.match(workflow, /healthchecks-ping\.mjs start/);
  assert.match(workflow, /healthchecks-ping\.mjs success/);
  assert.match(workflow, /healthchecks-ping\.mjs fail/);
  assert.match(workflow, /Signal fast heartbeat success\n        if: success\(\)/);
  assert.match(workflow, /Signal fast heartbeat failure\n        if: failure\(\)/);
});

test('Slow workflow emits start, success, and failure heartbeat signals', () => {
  const workflow = fs.readFileSync(slowWorkflowPath, 'utf8');

  assert.match(workflow, /HEALTHCHECKS_SLOW_URL/);
  assert.match(workflow, /healthchecks-ping\.mjs start/);
  assert.match(workflow, /healthchecks-ping\.mjs success/);
  assert.match(workflow, /healthchecks-ping\.mjs fail/);
  assert.match(workflow, /Signal slow heartbeat success\n        if: success\(\)/);
  assert.match(workflow, /Signal slow heartbeat failure\n        if: failure\(\)/);
});

const gbWorkflowPath = fileURLToPath(new URL('../.github/workflows/keyboard-alert-gb-deadlines.yml', import.meta.url));
const gbWorkflow = fs.readFileSync(gbWorkflowPath, 'utf8');

test('GB heartbeat is opt-in for the primary production dispatch, not backup or dry runs', () => {
  assert.match(gbWorkflow, /primary:\n[^]*?default: false/);
  for (const signal of ['start', 'success', 'fail']) {
    const condition = signal === 'start' ? '' : (signal === 'success' ? 'success() && ' : 'failure() && ');
    const block = '        if: ${{ ' + condition + "github.event_name == 'workflow_dispatch' && inputs.primary && !inputs.dry_run }}\n" +
      '        env:\n          HEALTHCHECKS_URL: ${{ secrets.HEALTHCHECKS_GB_URL }}\n' +
      '        run: node scripts/healthchecks-ping.mjs ' + signal;
    assert.ok(gbWorkflow.includes(block), signal);
  }
  assert.equal((gbWorkflow.match(/HEALTHCHECKS_GB_URL/g) || []).length, 3);
});

test('GB success heartbeat comes after reminder calculation and failure alerts exclude dry-run', () => {
  const calculate = gbWorkflow.indexOf('run: node scripts/check-gb-deadlines.mjs');
  assert.ok(calculate > gbWorkflow.indexOf('run: node scripts/healthchecks-ping.mjs start'));
  assert.ok(gbWorkflow.indexOf('run: node scripts/healthchecks-ping.mjs success') > calculate);
  assert.ok(gbWorkflow.includes("if: ${{ failure() && (github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && !inputs.dry_run)) }}"));
  assert.match(gbWorkflow, /SYSTEM_DISCORD_WEBHOOK_URL: \$\{\{ secrets\.SYSTEM_DISCORD_WEBHOOK_URL \}\}/);
  assert.match(gbWorkflow, /system-health\.mjs incident 'GB deadline workflow'/);
});
