// Read-only shadow discovery. No date becomes an operational reminder or a
// stored saleEnd until provider fixtures and round identity are reviewed.
const HOSTS = new Set(['geonworks.kr', 'www.geonworks.kr']);
const MAX_BYTES = 2 * 1024 * 1024;
function safeUrl(raw, kind) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname) || url.username || url.password || url.port || url.hash) return null;
  if (kind === 'catalog') {
    if (url.pathname !== '/category/products/47/' || !/^\?page=[1-9]\d?$/.test(url.search)) return null;
    return url.href;
  }
  let id;
  if (url.pathname === '/product/detail.html') {
    id = url.searchParams.get('product_no');
    if (url.searchParams.getAll('product_no').length !== 1) return null;
  } else {
    id = url.pathname.match(/^\/product\/[^/]+\/(\d+)(?:\/[^/]+)*\/?$/)?.[1];
  }
  if (!/^[1-9]\d{0,9}$/.test(id ?? '')) return null;
  // Use only the canonical same-host product ID URL; discard tracking params.
  return `https://geonworks.kr/product/detail.html?product_no=${id}`;
}
export const geonDetailUrl = raw => safeUrl(raw, 'detail');
function day(value) {
  const m = value.trim().match(/^(\d{4})[-./년]\s*(\d{1,2})[-./월]\s*(\d{1,2})(?:일|\.)?$/);
  if (!m) return null;
  const d = `${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}`;
  const t = Date.parse(d+'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0,10) === d ? d : null;
}
function text(raw) {
  return raw.replace(/<br\b[^>]*>/gi,' ').replace(/<[^>]*>/g,' ')
    .replace(/&nbsp;|&#160;/gi,' ').replace(/&ndash;|&#8211;/gi,'–').replace(/&mdash;|&#8212;/gi,'—')
    .replace(/\s+/g,' ').trim();
}
const PERIOD = /^(?:GB\s*기간|공제\s*기간|예약\s*판매\s*기간|판매\s*기간|group\s*buy\s*period)$/i;
const HIDDEN = /\bhidden(?:\s|=|>|$)|aria-hidden\s*=\s*["']?true|display\s*:\s*none|visibility\s*:\s*hidden/i;
// Conservative table-field parser for SHADOW evidence only. Never parse ETA,
// arbitrary text, SOLD OUT markers, month/day-only dates, or image artwork.
export function extractGeonDetailRange(html, expectedStart) {
  if (typeof html !== 'string' || Buffer.byteLength(html) > MAX_BYTES) return {status:'invalid-document'};
  if (!expectedStart || day(expectedStart) !== expectedStart) return {status:'round-unknown'};
  const clean = html.replace(/<!--[\s\S]*?-->/g,'').replace(/<(script|style|template|noscript|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'');
  const periods = [];
  let malformed = false;
  for (const row of clean.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr\s*>/gi)) {
    if (HIDDEN.test(row[1])) continue;
    const cells = [...row[2].matchAll(/<(th|td)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)];
    if (cells.length !== 2 || cells[0][1].toLowerCase() !== 'th' || cells[1][1].toLowerCase() !== 'td') continue;
    if (!PERIOD.test(text(cells[0][3]))) continue;
    if (cells.some(c=>HIDDEN.test(c[2])||HIDDEN.test(c[3]))) { malformed = true; continue; }
    const pieces = text(cells[1][3]).split(/\s*(?:~|–|—|\bto\b)\s*/i);
    const start = pieces.length === 2 ? day(pieces[0]) : null;
    const end = pieces.length === 2 ? day(pieces[1]) : null;
    if (!start || !end || end < start) { malformed = true; continue; }
    periods.push({start,end,label:text(cells[0][3]),evidence:text(cells[1][3])});
  }
  if (!periods.length) return {status:malformed?'unparseable-period':'no-explicit-period'};
  const unique = new Map(periods.map(p=>[`${p.start}|${p.end}`,p]));
  if (malformed || unique.size !== 1) return {status:'conflicting-period'};
  const [range] = unique.values();
  if (range.start !== expectedStart) return {status:'round-mismatch'};
  return {status:'candidate', ...range};
}
async function boundedText(response) {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!/^text\/html(?:;|$)/i.test(response.headers.get('content-type')??'')) throw new Error('not-html');
  if (Number(response.headers.get('content-length')??0) > MAX_BYTES || !response.body) throw new Error('invalid-body-size');
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let size=0, result='';
  try {
    for (;;) {
      const part=await reader.read(); if(part.done) break;
      size+=part.value.byteLength; if(size>MAX_BYTES) throw new Error('body-limit');
      result+=decoder.decode(part.value,{stream:true});
    }
    return result+decoder.decode();
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
}
// Reuse the repository's existing catalog and exact-name resolver, with a
// restricted fetch adapter. Dependency injection makes network-free QA possible.
export async function probeGeonDeadlineDetails(gaps, {fetchProductCatalog,findExactProductUrl,fetchImpl=fetch,now=new Date(),maxDetails=8}={}) {
  const results=[];
  if (!Array.isArray(gaps)||!gaps.length) return results;
  if (typeof fetchProductCatalog!=='function'||typeof findExactProductUrl!=='function') throw new Error('Missing existing catalog resolver');
  const checkedAt=now.toISOString();
  const limit=Math.max(0,Math.min(8,Number.isInteger(maxDetails)?maxDetails:8));
  const eligible=gaps.slice(0,limit);
  // One catalog pass; use known resolver, but do not follow redirects or use
  // credentials. Limit catalog pages and requests independently of gap count.
  let catalog;
  let catalogCalls=0;
  try {
    catalog=await fetchProductCatalog('GEONWORKS', {maxPages:3, timeoutMs:7000, fetchImpl:async raw=>{
      const url=safeUrl(raw,'catalog'); if(!url||++catalogCalls>3) throw new Error('catalog-url-or-limit');
      const response=await fetchImpl(url,{redirect:'error',credentials:'omit',signal:AbortSignal.timeout(7000),headers:{accept:'text/html','user-agent':'Mozilla/5.0'}});
      const html=await boundedText(response);
      return {ok:true,status:200,text:async()=>html};
    }});
  } catch { return gaps.map(g=>({name:g.name,startDay:g.startDay,checkedAt,status:'catalog-unavailable'})); }
  const byUrl=new Map();
  for(const gap of eligible){
    const base={name:gap.name,startDay:gap.startDay,checkedAt,scope:'domestic-product-page',reviewRequired:true};
    const url=geonDetailUrl(findExactProductUrl('GEONWORKS',gap.name,catalog));
    if(!url){results.push({...base,status:'product-url-unresolved'});continue;}
    try {
      if(!byUrl.has(url)) {
        const response=await fetchImpl(url,{redirect:'error',credentials:'omit',signal:AbortSignal.timeout(7000),headers:{accept:'text/html','user-agent':'Mozilla/5.0'}});
        byUrl.set(url,await boundedText(response));
      }
      const evidence=extractGeonDetailRange(byUrl.get(url),gap.startDay);
      results.push({...base,url,...evidence});
    } catch { results.push({...base,url,status:'detail-unavailable'}); }
  }
  for(const gap of gaps.slice(limit)) results.push({name:gap.name,startDay:gap.startDay,checkedAt,status:'probe-limit'});
  return results;
}
