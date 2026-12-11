#!/usr/bin/env python3
"""Run the proposed check.sh with real CLI processes and local command fixtures."""
import datetime as dt
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
CHECK = ROOT / 'proposed-scheduled-action/check.sh'
SHA = 'a' * 40
NODE = shutil.which('node')
FIXTURE_COMMAND = r"""
import json
import os
from pathlib import Path
import subprocess
import sys
name = Path(sys.argv[0]).name
args = sys.argv[1:]
fixture = Path(os.environ['FIXTURE'])
data = json.loads((fixture / 'inputs.json').read_text())
with (fixture / 'calls.log').open('a') as log:
    print(name, *args, file=log)
if name == 'git':
    args = args[2:]
    command = args[0]
    if command == 'fetch': sys.exit(1 if data.get('fetch_failure') else 0)
    if command == 'update-ref': sys.exit(0)
    if command == 'rev-parse': print(data['sha'])
    elif command == 'show':
        assert args[1] == data['sha'] + ':system-health-slow.json'
        print(json.dumps(data['health']))
    elif command == 'log':
        assert args[-3:] == [data['sha'], '--', 'system-health-slow.json']
        print(data['epoch'])
    else: sys.exit(91)
elif name == 'gh':
    if data.get('gh_failure'): sys.exit(1)
    def rest(run):
        return {'id': run['databaseId'], 'run_attempt': run['attempt'], 'status': run['status'],
                'conclusion': run['conclusion'], 'created_at': run['createdAt'], 'updated_at': run['updatedAt']}
    if args[0] == 'api':
        url = args[1]
        if url.endswith('/runs?per_page=5'):
            print(json.dumps({'workflow_runs': [rest(data['run'])]}))
        else:
            attempt_url = 'repos/techhun/keyboard-alert/actions/runs/{databaseId}/attempts/{attempt}'.format(**data['run'])
            if url == attempt_url:
                print(json.dumps(rest(data['view'])))
            elif url == attempt_url + '/jobs?per_page=100':
                jobs = [{**job, 'run_id': data['view']['databaseId'], 'run_attempt': data['view']['attempt']}
                        for job in data['view']['jobs']]
                print(json.dumps({'total_count': len(jobs), 'jobs': jobs}))
            else: sys.exit(91)
    else:
        assert args[:3] == ['run', 'view', str(data['run']['databaseId'])]
        assert args[args.index('--attempt') + 1] == str(data['run']['attempt'])
        assert '--log' in args
        print(data['log'])
elif name == 'timeout':
    if data.get('collector') == 'timeout' and 'node' in args and any('check-swagkeys.mjs' in x for x in args):
        args[args.index('45')] = '0.15'
    os.execv('/usr/bin/timeout', ['/usr/bin/timeout', *args])
else: sys.exit(92)
"""
COLLECTOR = r"""
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const fixture = process.env.FIXTURE;
const settings = JSON.parse(fs.readFileSync(path.join(fixture,'inputs.json')));
assert.equal(process.env.SWAGKEYS_SKIP_DISCORD,'1');
assert.equal(process.env.SWAGKEYS_DISCORD_WEBHOOK_URL,undefined);
assert.equal(process.env.SWG_DISCORD_WEBHOOK_URL,undefined);
assert.equal(fs.existsSync('keepodd-events.json'),!settings.no_event_baseline);
fs.appendFileSync(path.join(fixture,'collect.log'),process.cwd()+'\n');
fs.writeFileSync('swagkeys-state.json','updated fixture copy\n');
fs.writeFileSync('keepodd-events.json','created fixture copy\n');
if (settings.collector === 'fail') process.exit(9);
if (settings.collector === 'timeout') await new Promise(resolve=>setTimeout(resolve,60000));
if (settings.collector === 'barrier') {
  for(let i=0;i<200 && !fs.existsSync(path.join(fixture,'release'));i++)
    await new Promise(resolve=>setTimeout(resolve,20));
}
if (settings.collector !== 'quiet') console.log('SWAGKEYS_SUMMARY_JSON={"fixture":true}');
"""


def iso(value):
    return value.isoformat(timespec='milliseconds').replace('+00:00', 'Z')


class ProposedCheckScenarios(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix='swagkeys-check-')
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        self.state = self.dir / 'state'
        self.state.mkdir()
        self.repo = self.dir / 'repo'
        scripts = self.repo / 'scripts'
        scripts.mkdir(parents=True)
        (scripts / 'lib').symlink_to(ROOT / 'scripts/lib')
        (scripts / 'swagkeys-degraded-alert.mjs').symlink_to(ROOT / 'scripts/swagkeys-degraded-alert.mjs')
        (scripts / 'check-swagkeys.mjs').write_text(COLLECTOR)
        bin_dir = self.dir / 'bin'
        bin_dir.mkdir()
        for name in ('git', 'gh', 'timeout'):
            script = bin_dir / name
            script.write_text('#!/usr/bin/python3\n' + FIXTURE_COMMAND)
            script.chmod(0o700)
        (bin_dir / 'node').symlink_to(NODE)
        self.env = {
            'PATH': f'{bin_dir}:/usr/bin:/bin', 'HOME': str(self.dir),
            'FIXTURE': str(self.dir), 'KEYBOARD_ALERT_REPO': str(self.repo), 'SWAGKEYS_STATE_DIR': str(self.state),
            'SWAGKEYS_DISCORD_WEBHOOK_URL': 'synthetic value', 'SWG_DISCORD_WEBHOOK_URL': 'synthetic value'
        }
        self.now = dt.datetime.now(dt.timezone.utc)
        finished = self.now - dt.timedelta(minutes=1)
        self.since = iso(self.now - dt.timedelta(hours=5))
        self.key = 'swagkeys:' + self.since
        self.marker = self.state / 'degraded-alert.json'
        run = {'databaseId': 123, 'attempt': 2, 'status': 'completed', 'conclusion': 'success',
               'createdAt': iso(finished - dt.timedelta(seconds=30)), 'updatedAt': iso(finished)}
        self.data = {
            'run': run, 'view': {**run, 'jobs': [{'name': 'monitor-slow', 'steps': [
                {'name': 'Check SWAGKEYS roadmap', 'conclusion': 'success'}]}]},
            'sha': SHA, 'epoch': int(finished.timestamp()), 'collector': 'summary'
        }
        self.set_health(degraded=True)
        (self.state / 'swagkeys-state.json').write_text('original swagkeys baseline\n')
        (self.state / 'keepodd-events.json').write_text('original events baseline\n')

    def set_health(self, degraded):
        entry = {'status': 'ok', 'changedAt': self.since}
        if degraded:
            entry.update(mode='degraded', degradedSince=self.since, fallbackSources=['status'])
        self.data['health'] = {'sources': {'swagkeys': entry}}
        self.data['log'] = '\n'.join([
            'SWAGKEYS announcement: synthetic',
            'SWAGKEYS status rows: 23' + (' (stored fallback)' if degraded else ''),
            'SWAGKEYS 예약판매 품목 현황: 42 rows (fresh)',
            'SWAGKEYS 일반 품목 입고 현황: 51 rows (fresh)'
        ])
        self.save_inputs()

    def save_inputs(self):
        (self.dir / 'inputs.json').write_text(json.dumps(self.data))

    def spawn(self):
        child = subprocess.Popen(['bash', str(CHECK)], cwd=self.dir, env=self.env,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        def cleanup():
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=8)
        self.addCleanup(cleanup)
        return child

    def finish(self, child):
        stdout, stderr = child.communicate(timeout=12)
        return subprocess.CompletedProcess(child.args, child.returncode, stdout, stderr)

    def check(self):
        return self.finish(self.spawn())

    def wait_collector(self):
        path = self.dir / 'collect.log'
        for _ in range(200):
            if path.exists() and path.stat().st_size:
                return
            time.sleep(.02)
        self.fail('collector did not reach the cross-process barrier')

    def card(self, result):
        match = [line.split('=', 1)[1] for line in result.stdout.splitlines()
                 if line.startswith('SWAGKEYS_DEGRADED_ALERT_JSON=')]
        self.assertEqual(len(match), 1, result.stderr)
        return json.loads(match[0])

    def no_card(self, result):
        self.assertNotIn('SWAGKEYS_DEGRADED_ALERT_JSON=', result.stdout)

    def unchanged(self):
        self.assertEqual((self.state / 'swagkeys-state.json').read_text(), 'original swagkeys baseline\n')
        events = self.state / 'keepodd-events.json'
        if self.data.get('no_event_baseline'):
            self.assertFalse(events.exists())
        else:
            self.assertEqual(events.read_text(), 'original events baseline\n')

    def mark(self, card, outcome='delivered'):
        kind = 'escalate' if card['action'] == 'escalate' else ('recover' if card['type'] == 'recovered' else 'alert')
        command = [NODE, str(self.repo / 'scripts/swagkeys-degraded-alert.mjs'), 'mark',
                   '--episode', card['episodeKey'], '--intent', card['intentId'], '--marker',
                   str(self.marker), '--kind', kind, '--outcome', outcome]
        if kind == 'escalate':
            command.extend(['--source', card['escalateSource']])
        return subprocess.run(command, env=self.env, capture_output=True, text=True, timeout=5)

    def check_later(self):
        evidence = next(p for p in (self.state / '.degraded-evidence').iterdir() if (p / 'snapshot.json').exists())
        cmd = [NODE, str(self.repo / 'scripts/swagkeys-degraded-alert.mjs'), 'check',
               '--health', str(evidence / 'health.json'), '--swag-log', str(evidence / 'slow.log'),
               '--slow-run', str(evidence / 'slow-run.json'), '--snapshot', str(evidence / 'snapshot.json'),
               '--marker', str(self.marker), '--now', iso(self.now + dt.timedelta(minutes=12))]
        return subprocess.run(cmd, env=self.env, capture_output=True, text=True, timeout=5)

    def test_01_card_and_collection_are_independent(self):
        result = self.check()
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.card(result)['action'], 'alert')
        self.assertIn('SWAGKEYS_SUMMARY_JSON=', result.stdout)
        self.unchanged()

    def test_02_no_duplicate_after_delivered(self):
        card = self.card(self.check())
        marked = self.mark(card)
        self.assertEqual(marked.returncode, 0, marked.stderr)
        before = self.marker.read_bytes()
        replay = self.mark(card)
        self.assertEqual(replay.returncode, 1)
        self.assertEqual(json.loads(replay.stdout)['reason'], 'already-delivered')
        stale = self.mark({**card, 'intentId': card['intentId'].rsplit('|', 1)[0] + '|2'})
        self.assertEqual(stale.returncode, 1)
        self.assertEqual(json.loads(stale.stdout)['reason'], 'intent-mismatch')
        self.assertEqual(json.loads(stale.stdout)['expectedIntentId'], card['intentId'])
        self.assertEqual(self.marker.read_bytes(), before)
        self.no_card(self.check())

    def test_03_gh_failure_holds_but_collection_runs(self):
        self.data['gh_failure'] = True
        self.save_inputs()
        result = self.check()
        self.no_card(result)
        self.assertIn('evidence-collection-failed', result.stderr)
        self.assertIn('SWAGKEYS_SUMMARY_JSON=', result.stdout)
        self.assertFalse(self.marker.exists())

    def test_04_fresh_without_episode_is_quiet(self):
        self.set_health(degraded=False)
        self.data['collector'] = 'quiet'
        self.save_inputs()
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, '')
        self.assertFalse(self.marker.exists())

    def test_05_missing_alert_module_keeps_collector(self):
        (self.repo / 'scripts/swagkeys-degraded-alert.mjs').unlink()
        result = self.check()
        self.no_card(result)
        self.assertIn('SWAGKEYS_SUMMARY_JSON=', result.stdout)
        self.assertFalse((self.dir / 'calls.log').exists() and 'gh ' in (self.dir / 'calls.log').read_text())
        self.unchanged()

    def test_06_fetch_failure_never_reads_cached_health(self):
        self.data['fetch_failure'] = True
        self.save_inputs()
        self.no_card(self.check())
        self.assertFalse(self.marker.exists())
        calls = (self.dir / 'calls.log').read_text()
        self.assertNotIn('rev-parse', calls)
        self.assertNotIn('system-health-slow.json', calls)

    def test_07_corrupt_marker_preserved(self):
        raw = '{"version":2,"episodes":'
        self.marker.write_text(raw)
        self.no_card(self.check())
        self.assertEqual(self.marker.read_text(), raw)
        self.unchanged()

    def test_08_escalation_with_confirmed_failures_and_intent(self):
        previous = self.now - dt.timedelta(hours=1)
        self.marker.write_text(json.dumps({'version': 2, 'updatedAt': iso(previous), 'episodes': {self.key: {
            'degradedSince': self.since, 'firstSeenAt': self.since, 'fallbackSources': ['status'],
            'pendingAlert': {'intentId': self.key + '|alert|6', 'attempts': 6, 'createdAt': self.since,
                             'lastAttemptAt': iso(previous), 'leaseUntil': iso(previous + dt.timedelta(minutes=10)),
                             'outcome': 'failed', 'outcomeAt': iso(previous)}
        }}}))
        card = self.card(self.check())
        self.assertEqual((card['action'], card['escalateSource']), ('escalate', 'alert'))
        result = self.mark(card)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        episode = json.loads(self.marker.read_text())['episodes'][self.key]
        self.assertEqual(episode['deliveredAlertEscalate']['intentId'], card['intentId'])

    def test_09_lease_prevents_overlap_and_expiry_is_uncertain(self):
        card = self.card(self.check())
        active = self.check()
        self.no_card(active)
        self.assertIn('delivery-in-flight', active.stderr)
        expired = self.check_later()
        self.no_card(expired)
        self.assertIn('delivery-outcome-unknown', expired.stderr)
        pending = json.loads(self.marker.read_text())['episodes'][self.key]['pendingAlert']
        self.assertEqual((pending['outcome'], pending['intentId'], pending['attempts']), ('unknown', card['intentId'], 1))

    def test_10_recovery_keeps_uncertain_alert_evidence(self):
        card = self.card(self.check())
        self.assertEqual(self.mark(card, 'unknown').returncode, 0)
        self.set_health(degraded=False)
        recovery = self.card(self.check())
        self.assertEqual(recovery['action'], 'recover')
        self.assertTrue(recovery['alertDeliveryUnknown'])
        self.assertFalse(recovery['undeliveredAlert'])
        self.assertEqual(self.mark(recovery).returncode, 0)
        episode = json.loads(self.marker.read_text())['episodes'][self.key]
        self.assertEqual(episode['unresolvedAlert']['intentId'], card['intentId'])

    def test_11_no_events_baseline_never_creates_original(self):
        self.data['no_event_baseline'] = True
        self.save_inputs()
        (self.state / 'keepodd-events.json').unlink()
        self.card(self.check())
        self.unchanged()

    def test_12_collection_timeout_and_failure_keep_originals(self):
        for outcome in ('timeout', 'fail'):
            with self.subTest(outcome=outcome):
                self.data['collector'] = outcome
                self.save_inputs()
                result = self.check()
                self.assertIn('collector did not complete', result.stderr)
                self.assertNotIn('SWAGKEYS_SUMMARY_JSON=', result.stdout)
                self.assertEqual(result.returncode, 0 if outcome == 'timeout' else 2)
                self.unchanged()

    def test_13_real_process_race_kill_and_restart(self):
        self.data['collector'] = 'barrier'
        self.save_inputs()
        first = self.spawn()
        self.wait_collector()
        second = self.check()
        self.no_card(second)
        self.assertEqual(len((self.dir / 'collect.log').read_text().splitlines()), 1)
        self.assertIsNone(first.poll())
        first.kill()
        (self.dir / 'release').touch()
        dead = self.finish(first)
        self.assertEqual(dead.returncode, -9)
        card = self.card(dead)
        later = self.check_later()
        self.no_card(later)
        self.assertIn('delivery-outcome-unknown', later.stderr)
        pending = json.loads(self.marker.read_text())['episodes'][self.key]['pendingAlert']
        self.assertEqual(pending['intentId'], card['intentId'])
        self.assertEqual(pending['outcome'], 'unknown')
        self.unchanged()

    def test_14_prunes_completed_evidence_only(self):
        base = self.state / '.degraded-evidence'
        completed, open_run = base / 'run-finished', base / 'run-open'
        completed.mkdir(parents=True)
        open_run.mkdir()
        done = completed / '.complete'
        done.touch()
        old = (self.now - dt.timedelta(hours=5)).timestamp()
        os.utime(done, (old, old))
        os.utime(open_run, (old, old))
        self.check()
        self.assertFalse(completed.exists())
        self.assertTrue(open_run.exists())

    def test_15_budget_matches_real_timeout_arguments(self):
        self.check()
        calls = (self.dir / 'calls.log').read_text()
        started = re.findall(r'^timeout (?:--foreground )?--signal=KILL (\d+)', calls, re.M)
        self.assertEqual(sorted(map(int, started)), sorted([240, 20, 10, 20, 45, 45, 90, 45, 2]))
        self.assertEqual(240 + 45 + 60, 345)
        self.assertLess(345, 600)
        self.assertEqual(20 + 10 + 20 + 45 + 45 + 90 + 10, 240)

    def test_16_health_last_change_can_predate_latest_run(self):
        self.data['epoch'] = int((self.now + dt.timedelta(minutes=15)).timestamp())
        self.save_inputs()
        held = self.check()
        self.no_card(held)
        self.assertIn('health-persist-newer', held.stderr)
        self.assertFalse(self.marker.exists())

        self.data['epoch'] = int(dt.datetime.fromisoformat(self.since).timestamp())
        self.save_inputs()
        result = self.check()
        card = self.card(result)
        self.assertEqual((card['action'], card['episodeKey']), ('alert', self.key))
        self.assertGreaterEqual(card['durationMinutes'], 300)
        self.assertIn('SWAGKEYS_SUMMARY_JSON=', result.stdout)
        self.unchanged()

    def test_17_unknown_newer_recovery_does_not_block_older_episode(self):
        newest_since = self.since
        self.since = iso(self.now - dt.timedelta(hours=8))
        self.set_health(degraded=True)
        older_alert = self.card(self.check())
        self.assertEqual(self.mark(older_alert).returncode, 0)
        self.since = newest_since
        self.set_health(degraded=True)
        newest_alert = self.card(self.check())
        self.assertEqual(self.mark(newest_alert).returncode, 0)

        self.set_health(degraded=False)
        newest_recovery = self.card(self.check())
        self.assertEqual((newest_recovery['action'], newest_recovery['episodeKey']), ('recover', self.key))
        self.assertEqual(self.mark(newest_recovery, 'unknown').returncode, 0)
        before = json.loads(self.marker.read_text())['episodes'][self.key]
        older_recovery = self.card(self.check())
        self.assertEqual((older_recovery['action'], older_recovery['episodeKey']),
                         ('recover', older_alert['episodeKey']))
        self.assertEqual(self.mark(older_recovery).returncode, 0)
        result = self.check()
        self.no_card(result)
        self.assertIn('delivery-outcome-unknown', result.stderr)
        episodes = json.loads(self.marker.read_text())['episodes']
        self.assertEqual(episodes[self.key], before)
        self.assertIn('closedAt', episodes[older_alert['episodeKey']])
        self.unchanged()


if __name__ == '__main__':
    unittest.main(verbosity=2)
