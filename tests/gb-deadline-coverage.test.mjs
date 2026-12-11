import {test} from 'node:test';
import assert from 'node:assert/strict';
import {geonDeadlineCoverage,coverageDiscordPayload} from '../scripts/gb-deadline-coverage.mjs';
const row = (product='GMK CYL Denim R2',manufacturer='GMK',gbStart='2026. 12. 1',status='판매 중 / GB on sale')=>({product,manufacturer,gbStart,status});
const now = day=>new Date(day+'T00:00:00Z');
const state = (rows,day='2026-12-11')=>({version:1,initialized:true,updatedAt:day+'T00:00:00Z',rows});
const release = (extra={})=>({product:'GMK CYL Denim R2',manufacturer:'GMK',start:'2026-12-01',end:'2026-12-20',region:'KR / GLOBAL',saleType:'Group Buy',fixed:'확정 / Fixed',status:'For Sale',...extra});
const coverage = (rows,releases=[],day='2026-12-11')=>geonDeadlineCoverage(state(rows,day),state(releases,day),now(day));
test('Denim missing from Release: immediate warning has global reference, not local end',()=>{
 const result=coverage([row()]);assert.equal(result.gaps.length,1);assert.equal(result.notices[0].coverageKind,'gap');assert.equal(result.notices[0].endDay,undefined);assert.equal(result.notices[0].reference.globalEnd,'2026-12-20');assert.match(coverageDiscordPayload(result.notices[0]).embeds[0].description,/국내 일정·마감 시각과 다를 수/);
});
test('NUXROS at beginning of sale gets gap warning even without Release record',()=>{
 const result=coverage([row('NUXROS +84 WRIST REST','Nuxroskb','2026. 11. 30')],[],'2026-11-30');assert.equal(result.gaps.length,1);assert.equal(result.notices[0].reference,null);assert.equal(result.notices[0].coverageKind,'gap');
});
test('NUXROS production after sale gets no retroactive closing warning',()=>assert.equal(coverage([row('NUXROS +84 WRIST REST','Nuxroskb','2026. 11. 30','제작 중 / In progress')]).notices.length,0));
test('global D-3 D-1 D-day are separate stable notices, no second generic notice',()=>{
 const keys=[];for(const [day,offset] of [['2026-12-17',3],['2026-12-19',1],['2026-12-20',0]]){const r=coverage([row()],[],day);assert.equal(r.notices.length,1);assert.equal(r.notices[0].offset,offset);assert.equal(r.notices[0].coverageKind,'global');keys.push(r.notices[0].key);assert.equal(coverage([row()],[],day).notices[0].key,r.notices[0].key);}assert.equal(new Set(keys).size,3);
});
test('confirmed same-round domestic end preserves existing reminder route only',()=>assert.equal(coverage([row()],[release()]).notices.length,0));
test('wrong vendor region, round, conflict, maker, duplicate, expired end fail closed',()=>{for(const list of [[release({region:'US'})],[release({start:'2026-11-30'})],[release({end:'2026-12-01'})],[release({manufacturer:'Other'})],[release(),release({end:'2026-12-21'})],[release({status:'Closed'})]])assert.equal(coverage([row()],list).notices.length,1)});
test('unverified name/maker/round does not borrow reference and duplicates collapse',()=>{const r=coverage([row('GMK CYL Denim R2','Other'),row('GMK CYL Denim R2','Other'),row('GMK CYL Denim R2','GMK','2026. 11. 30')]);assert.equal(r.notices.length,2);assert.ok(r.notices.every(x=>x.reference===null));});
test('unknown invalid start produces warning but no assumed deadline',()=>{const r=coverage([row('New GB','Maker','2026. 2. 30')]);assert.equal(r.notices[0].startDay,null);assert.equal(r.notices[0].endDay,undefined)});
test('stale or invalid snapshots do not generate speculative notifications',()=>{for(const gb of [null,state([row()],'2026-12-01'),{version:1,initialized:false,rows:[]}])assert.equal(geonDeadlineCoverage(gb,state([]),now('2026-12-11')).available,false);assert.equal(geonDeadlineCoverage(state([row()]),null,now('2026-12-11')).notices.length,0)});
test('same unresolved gap stable across days and distinct across rounds; keys fit existing ledger schema',()=>{const a=coverage([row('Other','Maker')],[],'2026-12-11').notices[0];const b=coverage([row('Other','Maker')],[],'2026-12-12').notices[0];assert.equal(a.key,b.key);assert.match(a.key,/^[0-9a-f]{64}$/);assert.notEqual(a.key,coverage([row('Other','Maker','2026. 12. 2')]).notices[0].key)});
test('stale retained source cannot masquerade as freshly verified schedule',()=>{const gb=state([row()]);gb.fallbackSince={gb:'2026-12-01T00:00:00Z'};assert.equal(geonDeadlineCoverage(gb,state([]),now('2026-12-11')).available,false);});
test('generic gap identity stays stable when manually checked reference becomes available or expires',()=>{const a=coverage([row()],[],'2026-12-10').notices[0];const b=coverage([row()],[],'2026-12-11').notices[0];const c=coverage([row()],[],'2026-12-21').notices[0];assert.equal(a.key,b.key);assert.equal(b.key,c.key);});
