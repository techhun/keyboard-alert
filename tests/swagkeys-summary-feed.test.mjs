import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { skipDiscordSummaryLine } from '../scripts/check-swagkeys.mjs';
import { createFeed, parseSummaryLine, validateFeed, appendSummary, enrollCursor, readPending, acknowledgeNext } from '../scripts/lib/swagkeys-summary-feed.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const now = '2026-12-04T00:00:00.000Z';
const epoch = hash('fixture enrollment');
const full = {
  announcementChanged: true,
  announcement: { heading: '공지', content: '변경 사항\n상세' },
  quarterChanges: { moved: [{ product:'A', before:'Q4', after:'Q1' }], added:[{product:'B',quarter:'Q2'}], removed:[{product:'C',quarter:'Q3'}], datesChanged:[{product:'D',before:'2026-12-01',after:'2026-12-02'}] },
  changes: [{kind:'changed',row:{product:'A',inProduction:66.7},fields:[{key:'inProduction',before:33.3,after:66.7}]}],
  starts: [{key:'start-A',product:'A',saleStart:'2026-12-04'}],
  schedule: { added:[{sourceKey:'reservations',item:{product:'A'}}], changed:[{sourceKey:'instock',item:{product:'B'},fields:[]}], closings:[{key:'close-A',offset:3,saleEnd:'2026-12-07',item:{product:'A'},internal:'not in legacy summary'}] }
};
const payload = () => parseSummaryLine(skipDiscordSummaryLine(full));
const batch = (baseline, p = payload(), time = now) => ({baseline:hash(baseline),detectedAt:time,payload:p,discord:'accepted'});
const append = (feed, base, p) => appendSummary(feed,batch(base,p)).feed;

test('full legacy summary parity including announcement, quarter, progress, start, reservation and closing', () => {
  const raw = skipDiscordSummaryLine(full);
  const feed = append(createFeed(epoch),'baseline');
  assert.deepEqual(feed.entries[0].payload,JSON.parse(raw.slice('SWAGKEYS_SUMMARY_JSON='.length)));
  assert.equal(feed.entries[0].payload.schedule.closings[0].internal,undefined);
  assert.equal(feed.entries[0].discord,'accepted');
});
test('stable retry identity across object ordering and later retry time; no mutation', () => {
  const empty = createFeed(epoch);
  const feed = append(empty,'first');
  const p = Object.fromEntries(Object.entries(payload()).reverse());
  const result = appendSummary(feed,batch('first',p,'2026-12-04T00:10:00.000Z'));
  assert.equal(result.added,false);
  assert.deepEqual(result.feed,feed);
  assert.equal(empty.entries.length,0);
  assert.equal(feed.entries[0].detectedAt,now);
});
test('repeated transition from a new state is distinct and ordered', () => {
  const feed = append(append(createFeed(epoch),'first'),'second');
  assert.notEqual(feed.entries[0].id,feed.entries[1].id);
  assert.deepEqual(feed.entries.map(e=>e.seq),[1,2]);
});
test('reject consumed baseline with changed payload and unconfirmed Discord batch', () => {
  const feed = append(createFeed(epoch),'first');
  const p = payload(); p.announcement.content='new';
  assert.throws(()=>appendSummary(feed,batch('first',p)),/Baseline already consumed/);
  assert.throws(()=>appendSummary(feed,{...batch('second'),discord:'pending'}),/Unconfirmed batch/);
});
test('empty, malformed and invalid metadata never become feed entries', () => {
  assert.throws(()=>parseSummaryLine('bad'),/Invalid summary line/);
  assert.throws(()=>parseSummaryLine(skipDiscordSummaryLine({...full,announcementChanged:false,quarterChanges:{moved:[],added:[],removed:[],datesChanged:[]},changes:[],starts:[],schedule:null})),/Empty summary/);
  assert.throws(()=>appendSummary(createFeed(epoch),{...batch('first'),detectedAt:'bad'}),/invalid metadata/);
});
test('explicit tail enrollment avoids replay and later events are readable', () => {
  const first = append(createFeed(epoch),'first');
  const cursor = enrollCursor(first,'tail');
  assert.deepEqual(readPending(first,cursor),[]);
  const next = append(first,'second');
  assert.deepEqual(readPending(next,cursor).map(e=>e.seq),[2]);
  assert.throws(()=>enrollCursor(next),/Explicit enrollment/);
});
test('restart repeats pending batch until individual ordered positive acknowledgment', () => {
  const feed = append(append(createFeed(epoch),'first'),'second');
  const cursor = enrollCursor(feed,'head');
  const pending = readPending(feed,cursor);
  const restarted = JSON.parse(JSON.stringify(cursor));
  assert.deepEqual(readPending(feed,restarted),pending);
  assert.throws(()=>acknowledgeNext(feed,cursor,pending[1].id),/Out-of-order/);
  const ack = acknowledgeNext(feed,cursor,pending[0].id);
  assert.deepEqual(readPending(feed,ack).map(e=>e.seq),[2]);
  assert.deepEqual(readPending(feed,acknowledgeNext(feed,ack,pending[1].id)),[]);
});
test('cursor epoch, missing sequence and rewritten payload fail closed', () => {
  const feed = append(append(createFeed(epoch),'first'),'second');
  const cursor = enrollCursor(feed,'tail');
  assert.throws(()=>readPending(createFeed(hash('other')),cursor),/epoch mismatch/);
  assert.throws(()=>readPending(append(createFeed(epoch),'first'),cursor),/Cursor gap/);
  assert.throws(()=>readPending(feed,{...cursor,id:hash('wrong')}),/identity mismatch/);
  assert.throws(()=>validateFeed({...feed,entries:feed.entries.slice(1)}),/sequence gap/);
  const corrupt = structuredClone(feed); corrupt.entries[0].payload.announcement.content='changed';
  assert.throws(()=>validateFeed(corrupt),/identity/);
  assert.throws(()=>validateFeed(null),/Invalid feed/);
});
test('capacity is explicit and cannot silently truncate unread entries', () => {
  assert.throws(()=>validateFeed({...createFeed(epoch),entries:Array(1001).fill(null)}),/capacity/);
  const p=payload(); p.announcement.content='x'.repeat(8*1024*1024);
  assert.throws(()=>appendSummary(createFeed(epoch),batch('large',p)),/capacity/);
});
test('consumer reads return independent payload and bounded ordered batches', () => {
  const feed=append(append(createFeed(epoch),'first'),'second');
  const cursor=enrollCursor(feed,'head');
  const pending=readPending(feed,cursor,1);
  assert.equal(pending.length,1);
  pending[0].payload.announcement.content='changed';
  assert.notEqual(feed.entries[0].payload.announcement.content,'changed');
  assert.throws(()=>readPending(feed,cursor,0),/Invalid read limit/);
});
