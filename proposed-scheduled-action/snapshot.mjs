import fs from 'node:fs';
import { createHash } from 'node:crypto';

const [command, dir, healthRef, runId, attempt] = process.argv.slice(2);
const file = name => fs.readFileSync(dir + '/' + name);
const digest = name => createHash('sha256').update(file(name)).digest('hex');
const normalizeRun = raw => ({
  databaseId: raw.id,
  attempt: raw.run_attempt,
  status: raw.status,
  conclusion: raw.conclusion,
  createdAt: raw.created_at,
  updatedAt: raw.updated_at
});
const { workflow_runs: rawRuns } = JSON.parse(file('runs.json'));
const runs = Array.isArray(rawRuns) ? rawRuns.map(normalizeRun) : null;
if (!Array.isArray(runs)) process.exit(1);
const completed = runs.filter(run => run.status === 'completed');
if (!completed.length || completed.some(run => !Number.isFinite(Date.parse(run.updatedAt)))) process.exit(1);
const run = completed.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
if (![run.databaseId, run.attempt].every(value => Number.isSafeInteger(value) && value > 0)) process.exit(1);

if (command === 'select') {
  console.log(run.databaseId, run.attempt);
} else if (command === 'snapshot') {
  const view = normalizeRun(JSON.parse(file('view.json')));
  const jobs = JSON.parse(file('jobs.json'));
  if (!Array.isArray(jobs.jobs) || jobs.total_count !== jobs.jobs.length
    || jobs.jobs.some(job => job.run_id !== run.databaseId || job.run_attempt !== run.attempt)) process.exit(1);
  view.jobs = jobs.jobs;
  const epoch = file('health-time.txt').toString().trim();
  if (String(run.databaseId) !== runId || String(run.attempt) !== attempt
    || !/^[1-9]\d*$/.test(epoch) || !file('health.json').length || !file('slow.log').length) process.exit(1);
  fs.writeFileSync(dir + '/slow-run.json', JSON.stringify({ runs, view }));
  fs.writeFileSync(dir + '/snapshot.json', JSON.stringify({
    runId, attempt, runUpdatedAt: run.updatedAt, healthRef,
    healthCommitAt: new Date(Number(epoch) * 1000).toISOString(),
    healthSha256: digest('health.json'), logSha256: digest('slow.log'),
    collectedAt: new Date().toISOString()
  }));
} else {
  process.exit(2);
}
