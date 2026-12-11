import { createHash } from 'node:crypto';

const MS_DAY = 86400000;
const NAME = v => typeof v === 'string' ? v.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en') : '';
const SALE = '판매 중 / gb on sale';
const GLOBAL = Object.freeze([
  { name: 'GMK CYL Denim R2', maker: 'GMK', domesticStart: '2026-12-01', globalStart: '2026-11-30', globalEnd: '2026-12-20', checkedDay: '2026-12-11', url: 'https://www.gmk.net/shop/gmk-cyl-denim-r2-keycaps/gmk10157.1', productUrl: 'https://geonworks.kr/product/%EC%98%88%EC%95%BD%ED%8C%90%EB%A7%A4-gmk-cyl-denim-r2-%EB%B2%A0%EC%9D%B4%EC%8A%A4%ED%82%B7-%ED%82%A4%EC%BA%A1/774/category/47/display/1/' },
  { name: 'NUXROS +84 WRIST REST', maker: 'Nuxroskb', domesticStart: '2026-11-30', globalStart: '2026-11-30', globalEnd: '2026-12-10', checkedDay: '2026-12-11', url: 'https://geekhack.org/index.php?topic=127347.0', productUrl: 'https://geonworks.kr/product/%EC%98%88%EC%95%BD%ED%8C%90%EB%A7%A4-nuxros-84-wrist-rest/773/category/47/display/1/' },
]);
const GEON_URL = 'https://geonworks.kr/customhtml/GB_schedule.html';
function day(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(\d{4})(?:-(\d{2})-(\d{2})|\.\s*(\d{1,2})\.\s*(\d{1,2})\.?)$/);
  if (!m) return null;
  const d = `${m[1]}-${(m[2] ?? m[4]).padStart(2,'0')}-${(m[3] ?? m[5]).padStart(2,'0')}`;
  const t = Date.parse(d + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0,10) === d ? d : null;
}
function fresh(s, now) {
  const age = now.getTime() - Date.parse(s?.updatedAt);
  const fallbacks = Object.values(s?.fallbackSince ?? {});
  const fallbackValid = fallbacks.every(value => { const a=now.getTime()-Date.parse(value); return Number.isFinite(a) && a>=-7200000 && a<=72*3600000; });
  return s?.version === 1 && s.initialized === true && Array.isArray(s.rows) && s.rows.length <= 5000 && Number.isFinite(age) && age >= -7200000 && age <= 72*3600000 && fallbackValid;
}
const diff = (a,b) => (Date.parse(b) - Date.parse(a)) / MS_DAY;
function key(kind, row, start, end = '', offset = '') {
  // Separate namespace; existing v2 domestic reminder keys/state unchanged.
  return createHash('sha256').update(JSON.stringify(['gb:coverage:v1',kind,'GEONWORKS',NAME(row.product),NAME(row.manufacturer),start ?? '',end,offset])).digest('hex');
}
function confirmedRelease(release, row, start, today) {
  if (!start) return false;
  const matches = release.rows.filter(r => NAME(r.product) === NAME(row.product) && day(r.start) === start);
  if (matches.length !== 1) return false;
  const r = matches[0], end = day(r.end);
  return ['kr','kr/global'].includes(NAME(r.region).replace(/\s/g,'')) && NAME(r.saleType)==='group buy' && ['확정 / fixed','fixed','확정'].includes(NAME(r.fixed)) && NAME(r.status)==='for sale' && !!end && end >= start && end >= today && (!NAME(row.manufacturer) || !NAME(r.manufacturer) || NAME(row.manufacturer) === NAME(r.manufacturer));
}
export function geonDeadlineCoverage(gb, release, now = new Date()) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('Invalid coverage clock');
  if (!fresh(gb, now) || !fresh(release, now)) return {available:false, gaps:[], notices:[], reason:'GB or Release snapshot missing/stale; no speculative coverage notices'};
  const today = new Date(now.getTime()+9*3600000).toISOString().slice(0,10);
  const gaps = [], notices = [], seen = new Set();
  for (const row of gb.rows) {
    if (!NAME(row?.product) || NAME(row.status) !== SALE) continue;
    const start = day(row.gbStart);
    if (start && start > today) continue;
    const identity = JSON.stringify([NAME(row.product),NAME(row.manufacturer),start]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (confirmedRelease(release,row,start,today)) continue;
    const refs = GLOBAL.filter(r => NAME(r.name) === NAME(row.product) && NAME(r.maker) === NAME(row.manufacturer) && r.domesticStart === start && r.checkedDay <= today && diff(r.checkedDay,today) <= 14 && r.globalEnd >= today);
    const reference = refs.length === 1 ? refs[0] : null;
    const common = {source:'GEONWORKS',name:row.product.trim(),startDay:start, reference, url:reference?.productUrl ?? GEON_URL};
    gaps.push(common);
    const offset = reference ? diff(today,reference.globalEnd) : null;
    // On a global D-3/D-1/D-day, the dated advisory is sufficient: no duplicate generic warning that run.
    if (reference && [3,1,0].includes(offset)) {
      notices.push({...common,coverageKind:'global',endDay:reference.globalEnd,offset,key:key('global',row,start,reference.globalEnd,offset)});
    } else {
      notices.push({...common,coverageKind:'gap',key:key('gap',row,start)});
    }
  }
  return {available:true,gaps,notices,reason:null};
}
export function coverageDiscordPayload(item) {
  const reference = item.reference;
  const label = item.coverageKind === 'global' ? (item.offset === 0 ? '글로벌 공제 오늘 마감' : `글로벌 공제 D-${item.offset}`) : '국내 GB 마감일 확인 필요';
  const embed = {title:`⚠ ${label} · ${item.name}`.slice(0,256),description:[
    'GEONWORKS GB Schedule은 판매 중이지만 확정 국내 마감 일정을 안전하게 대조할 수 없습니다.',
    item.startDay ? `국내 수집 시작일 ${item.startDay}` : '시작일 미확인',
    reference ? `공식 글로벌 공지: ${reference.globalEnd} 마감 (${reference.checkedDay} 확인). 국내 일정·마감 시각과 다를 수 있습니다.\n[공식 공지](${reference.url})` : '종료일을 추정하지 않습니다. 국내 판매처 공지를 확인해 주세요.',
  ].join('\n'),url:item.url,color:0xc2410c,footer:{text:'Keyboard Alert · 마감 누락 확인 (국내 확정 마감 아님)'}};
  return {embeds:[embed],allowed_mentions:{parse:[]}};
}
