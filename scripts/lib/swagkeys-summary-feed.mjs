// Phase 2A: isolated contract only. No filesystem, network, or notification side effects.
import { createHash } from 'node:crypto';

export const MAX_FEED_ENTRIES = 1000;
export const MAX_FEED_BYTES = 8 * 1024 * 1024;
const PREFIX = 'SWAGKEYS_SUMMARY_JSON=';
const HASH = /^[a-f0-9]{64}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
const digest = value => createHash('sha256').update(value).digest('hex');
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));

// Canonical JSON; array order is preserved for exact card rendering.
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  requireThat(object(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null), 'Invalid JSON value');
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}
function clone(value) { return JSON.parse(canonical(value)); }

export function validateSummaryPayload(payload) {
  requireThat(exactKeys(payload, ['announcementChanged','quarterChanges','changes','starts','announcement','schedule']), 'Invalid summary shape');
  requireThat(typeof payload.announcementChanged === 'boolean', 'Invalid announcement flag');
  requireThat(exactKeys(payload.quarterChanges, ['moved','added','removed','datesChanged']) && Object.values(payload.quarterChanges).every(Array.isArray), 'Invalid quarter changes');
  requireThat(Array.isArray(payload.changes) && Array.isArray(payload.starts), 'Invalid product changes');
  requireThat(payload.announcementChanged ? object(payload.announcement) : payload.announcement === null, 'Invalid announcement');
  requireThat(payload.schedule === null || (exactKeys(payload.schedule, ['added','changed','closings']) && Object.values(payload.schedule).every(Array.isArray)), 'Invalid schedule changes');
  if (payload.schedule) for (const closing of payload.schedule.closings) requireThat(exactKeys(closing,['key','offset','saleEnd','item']) && typeof closing.key === 'string' && Number.isInteger(closing.offset) && typeof closing.saleEnd === 'string' && object(closing.item), 'Invalid closing');
  requireThat(payload.announcementChanged || Object.values(payload.quarterChanges).some(a => a.length) || payload.changes.length || payload.starts.length || (payload.schedule && Object.values(payload.schedule).some(a => a.length)), 'Empty summary must not become an event');
  canonical(payload);
  return payload;
}

export function parseSummaryLine(line) {
  requireThat(typeof line === 'string' && line.startsWith(PREFIX) && !/[\r\n]/.test(line), 'Invalid summary line');
  return validateSummaryPayload(JSON.parse(line.slice(PREFIX.length)));
}

function entryId(epoch, baseline, payload) { return digest(canonical([epoch, baseline, payload])); }

export function createFeed(epoch) {
  requireThat(typeof epoch === 'string' && HASH.test(epoch), 'Invalid feed epoch');
  return { version: 1, epoch, entries: [] };
}

// No automatic truncation or repair in Phase 2A: a corrupt, missing or full feed is explicit.
export function validateFeed(feed) {
  requireThat(exactKeys(feed,['version','epoch','entries']) && feed.version === 1 && typeof feed.epoch === 'string' && HASH.test(feed.epoch) && Array.isArray(feed.entries), 'Invalid feed');
  requireThat(feed.entries.length <= MAX_FEED_ENTRIES && Buffer.byteLength(canonical(feed)) <= MAX_FEED_BYTES, 'Feed capacity exceeded');
  const ids = new Set(), baselines = new Set();
  for (const [index, entry] of feed.entries.entries()) {
    requireThat(exactKeys(entry,['seq','id','baseline','detectedAt','payload','discord']) && entry.seq === index + 1 && typeof entry.baseline === 'string' && HASH.test(entry.baseline) && validTime(entry.detectedAt) && entry.discord === 'accepted', 'Invalid feed entry or sequence gap');
    validateSummaryPayload(entry.payload);
    requireThat(entry.id === entryId(feed.epoch, entry.baseline, entry.payload) && !ids.has(entry.id) && !baselines.has(entry.baseline), 'Invalid or duplicate feed identity');
    ids.add(entry.id); baselines.add(entry.baseline);
  }
  return feed;
}

// Caller must supply a SHA-256 of the exact pre-change state and verified accepted Discord batch.
// An identical retry is idempotent; a different payload using a consumed baseline is rejected.
export function appendSummary(feed, { baseline, detectedAt, payload, discord }) {
  validateFeed(feed);
  requireThat(typeof baseline === 'string' && HASH.test(baseline) && validTime(detectedAt) && discord === 'accepted', 'Unconfirmed batch or invalid metadata');
  validateSummaryPayload(payload);
  const id = entryId(feed.epoch, baseline, payload);
  const previous = feed.entries.find(entry => entry.baseline === baseline);
  if (previous) {
    requireThat(previous.id === id, 'Baseline already consumed by a different batch');
    return { feed, added: false };
  }
  const next = { ...feed, entries: [...feed.entries, { seq: feed.entries.length + 1, id, baseline, detectedAt, payload: clone(payload), discord }] };
  validateFeed(next);
  return { feed: next, added: true };
}

function cursorAt(feed, seq) { return { epoch: feed.epoch, seq, id: seq === 0 ? null : feed.entries[seq - 1].id }; }

// Explicit enrollment; start at tail avoids replaying historical cards.
export function enrollCursor(feed, start) {
  validateFeed(feed);
  requireThat(start === 'tail' || start === 'head', 'Explicit enrollment required');
  return cursorAt(feed, start === 'tail' ? feed.entries.length : 0);
}
function checkCursor(feed, cursor) {
  requireThat(exactKeys(cursor,['epoch','seq','id']) && cursor.epoch === feed.epoch && Number.isSafeInteger(cursor.seq) && cursor.seq >= 0 && cursor.seq <= feed.entries.length, 'Cursor gap or epoch mismatch');
  requireThat(cursor.id === cursorAt(feed, cursor.seq).id, 'Cursor identity mismatch');
}

// Read-only; never acknowledge on fetch or card construction.
export function readPending(feed, cursor, limit = 50) {
  validateFeed(feed); checkCursor(feed, cursor);
  requireThat(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'Invalid read limit');
  return clone(feed.entries.slice(cursor.seq, cursor.seq + limit));
}

// Only invoke after positive delivery evidence. Acknowledgment cannot jump over a batch.
export function acknowledgeNext(feed, cursor, id) {
  validateFeed(feed); checkCursor(feed, cursor);
  requireThat(feed.entries[cursor.seq]?.id === id && typeof id === 'string', 'Out-of-order or unknown acknowledgment');
  return cursorAt(feed, cursor.seq + 1);
}
