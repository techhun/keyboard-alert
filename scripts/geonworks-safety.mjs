import { createHash } from 'node:crypto';

export function clean(value) {
  return String(value ?? '')
    .replace(/\r/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function comparableValue(value) {
  const text = clean(value);
  if (!text || /^(?:—|–|-)$/u.test(text)) return '';
  return text;
}

const DATE_FIELD_KEYS = new Set(['gbStart', 'eta', 'update']);

// The sheet returns `2026.12.01` while the rendered page returns `2026. 12. 1`.
// Both describe the same day, so compare dates by value, not by punctuation.
export function normalizeDateValue(value) {
  const text = comparableValue(value);
  const match = text.match(/^(\d{4})\s*[.\/-]\s*(\d{1,2})\s*[.\/-]\s*(\d{1,2})\s*\.?$/);
  if (!match) return text;
  return `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
}

function comparableFieldValue(field, value) {
  if (field === 'status') return normalizeKey(value);
  if (DATE_FIELD_KEYS.has(field)) return normalizeDateValue(value);
  return comparableValue(value);
}

// Normalize only what both sources express differently; keep source text and historical IDs intact.
export function diffGeonworksFields(before, row, comparedFields, labels) {
  const comparable = (field, value) => comparableFieldValue(field, value);
  return comparedFields
    .filter(field => comparable(field, before[field]) !== comparable(field, row[field]))
    .map(field => ({
      field,
      label: labels[field],
      before: before[field] || '—',
      after: row[field] || '—'
    }));
}

export function normalizeKey(value) {
  return comparableValue(value).toLocaleLowerCase('en-US');
}

// 제품명 앞 제조사 접두를 떼어 'SENSY Seal80'/'Seal80' 표기 변형이
// 같은 행으로 diff되게 한다(Keepodd gb-name 규칙과 같은 방향).
export function normalizeProductKey(product, maker = '') {
  const text = comparableValue(product);
  const makerText = comparableValue(maker);
  if (text && makerText) {
    const tokens = makerText.split(/\s+/).filter(Boolean);
    const words = text.split(/\s+/);
    if (words.length > tokens.length
      && words.slice(0, tokens.length).join(' ').toLocaleLowerCase('en-US') === makerText.toLocaleLowerCase('en-US')) {
      return normalizeKey(words.slice(tokens.length).join(' '));
    }
  }
  return normalizeKey(text);
}

const isUrl = (value) => /^https?:\/\//i.test(comparableValue(value));
const isDateLike = (value) => /^\d{4}\s*[.\-/]\s*\d{1,2}\s*[.\-/]\s*\d{1,2}/.test(comparableValue(value));

function assertRowFields(rows, rules, label) {
  for (const [index, row] of rows.entries()) {
    for (const [field, rule] of Object.entries(rules)) {
      const value = comparableValue(row?.[field]);
      if (!value) continue;
      if (rule.noUrl && isUrl(value)) {
        throw new Error(`${label} row ${index + 1} field ${field} unexpectedly contains a URL: ${value.slice(0, 120)}`);
      }
      if (rule.noDate && isDateLike(value)) {
        throw new Error(`${label} row ${index + 1} field ${field} unexpectedly contains a date: ${value}`);
      }
      if (rule.dateOrBlank && !isDateLike(value)) {
        throw new Error(`${label} row ${index + 1} field ${field} was not a date: ${value}`);
      }
    }
  }
}

// The rendered table keeps a one-cell `loading-row` placeholder in #tableBody until
// fetchData() resolves, so DOM cell arrays must be filtered into data rows here.
export function toGbRows(cellRows) {
  return (Array.isArray(cellRows) ? cellRows : [])
    .filter((cells) => Array.isArray(cells) && cells.length >= 8 && clean(cells[0]))
    .map((cells) => ({
      product: cells[0],
      gbStart: cells[1],
      eta: cells[2],
      type: cells[3],
      manufacturer: cells[4],
      status: cells[5],
      update: cells[6],
      note: cells[7] || '—'
    }));
}

export function validateGbRows(rows) {
  if (!Array.isArray(rows) || rows.length < 5) {
    throw new Error(`GEONWORKS returned suspiciously few rows: ${Array.isArray(rows) ? rows.length : 0}`);
  }

  assertRowFields(rows, {
    product: { noUrl: true, noDate: true },
    gbStart: { noUrl: true },
    eta: { noUrl: true },
    type: { noUrl: true, noDate: true },
    manufacturer: { noUrl: true, noDate: true },
    status: { noUrl: true, noDate: true },
    update: { noUrl: true }
  }, 'GEONWORKS GB');

  return rows;
}

// A valid-looking sheet can still have a sorted name column and unsorted
// details. Compare stable identity and entire detail tuples to the verified
// baseline, not just two immediate reads of the same upstream response.
export function assertGbRowAssociations(previousRows, currentRows) {
  const fields = ['gbStart', 'eta', 'type', 'manufacturer', 'status', 'update', 'note'];
  const identity = ['gbStart', 'type', 'manufacturer'];
  const value = (row, field) => {
    const text = normalizeKey(row?.[field]);
    if (['gbStart', 'eta', 'update'].includes(field)) {
      const date = text.match(/^(\d{4})\s*[.\/-]\s*(\d{1,2})\s*[.\/-]\s*(\d{1,2})\s*\.?$/);
      if (date) return [date[1], date[2].padStart(2, '0'), date[3].padStart(2, '0')].join('-');
    }
    return text;
  };
  const name = (row) => normalizeKey(row?.product);
  const tuple = (row) => JSON.stringify(fields.map(field => value(row, field)));
  const counts = (rows) => {
    const out = new Map();
    for (const row of rows) out.set(name(row), (out.get(name(row)) || 0) + 1);
    return out;
  };
  const previousCounts = counts(previousRows);
  const currentCounts = counts(currentRows);
  const previousByName = new Map(previousRows.map(row => [name(row), row]));
  const ownersByTuple = new Map();
  for (const row of previousRows) {
    const key = tuple(row);
    if (!ownersByTuple.has(key)) ownersByTuple.set(key, new Set());
    ownersByTuple.get(key).add(name(row));
  }

  let matched = 0;
  let identityChanged = 0;
  let multipleIdentityChanged = 0;
  let transferred = 0;
  for (const row of currentRows) {
    const key = name(row);
    // A legitimately repeated name is not sufficient to identify a product.
    if (!key || previousCounts.get(key) !== 1 || currentCounts.get(key) !== 1) continue;
    const before = previousByName.get(key);
    if (!before) continue;
    matched++;
    const changed = identity.filter(field => {
      const oldValue = value(before, field), newValue = value(row, field);
      return oldValue && newValue && oldValue !== newValue;
    }).length;
    if (changed) identityChanged++;
    if (changed >= 2) multipleIdentityChanged++;
    const owners = ownersByTuple.get(tuple(row));
    if (tuple(row) !== tuple(before) && owners?.size === 1 && !owners.has(key)) transferred++;
  }

  // Conservative incident guard: do not advance the baseline on a probable
  // row misassociation, even when the provider repeats the same bad data.
  // A normal mass ETA/status/note update with stable identities still passes.
  const broadIdentityChange = identityChanged >= 5
    || (identityChanged >= 3 && identityChanged / Math.max(1, matched) >= 0.1);
  if (transferred >= 3 || multipleIdentityChanged >= 3 || broadIdentityChange) {
    throw new Error(`GEONWORKS suspicious row association: identity changes=${identityChanged}/${matched}, multiple identity changes=${multipleIdentityChanged}, transferred detail tuples=${transferred}. State was not updated; manual source verification required.`);
  }
  return { matched, identityChanged, multipleIdentityChanged, transferred };
}

export function validateReleaseRows(rows) {
  if (!Array.isArray(rows) || rows.length < 1) {
    throw new Error('GEONWORKS Release returned no rows');
  }

  assertRowFields(rows, {
    product: { noUrl: true, noDate: true },
    manufacturer: { noUrl: true, noDate: true },
    region: { noUrl: true, noDate: true },
    saleType: { noUrl: true, noDate: true },
    type: { noUrl: true, noDate: true },
    status: { noUrl: true, noDate: true },
    fixed: { noUrl: true, noDate: true },
    start: { noUrl: true, dateOrBlank: true },
    end: { noUrl: true, dateOrBlank: true }
  }, 'GEONWORKS Release');

  return rows;
}

// 행 수 급감 가드. 부분 파싱 실패를 막는 게 목적이지만, 종료일이 지난
// 행이 한꺼번에 정리되는 정상 케이스(예: 12행 중 7행이 12-18~12-20
// 종료 후 일괄 제거돼 5행)까지 막으면 state가 영원히 전진하지 못한다.
// 사라진 행이 전부 종료일 경과분일 때만 급감을 허용한다. 그래도 호출측의
// 재조회 검증(removal/bulk 시 두 번 읽어 서명 일치)을 그대로 거친다.
export function assertReleaseRowCount(previousRows, candidateRows, todayKst = '') {
  const previous = Array.isArray(previousRows) ? previousRows : [];
  const candidate = Array.isArray(candidateRows) ? candidateRows : [];
  if (candidate.length >= Math.max(1, Math.floor(previous.length * 0.5))) return true;

  const today = normalizeDateValue(todayKst)
    || new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
  const identity = (row) => [
    normalizeProductKey(row?.product, row?.manufacturer),
    normalizeKey(row?.manufacturer),
    normalizeKey(row?.region),
    normalizeKey(row?.saleType),
    normalizeDateValue(row?.start)
  ].join('|');
  const remaining = new Map();
  for (const row of candidate) {
    const key = identity(row);
    remaining.set(key, (remaining.get(key) || 0) + 1);
  }
  const removed = previous.filter((row) => {
    const key = identity(row);
    const count = remaining.get(key) || 0;
    if (count > 0) {
      remaining.set(key, count - 1);
      return false;
    }
    return true;
  });
  const expiredOnly = removed.length > 0 && removed.every((row) => {
    const end = normalizeDateValue(row?.end);
    return /^\d{4}-\d{2}-\d{2}$/.test(end) && end < today;
  });
  if (expiredOnly) return true;

  throw new Error(`GEONWORKS Release row count dropped unexpectedly: ${previous.length} -> ${candidate.length}. State was not updated.`);
}

function gvizCellValue(cell) {
  if (!cell) return '';
  if (cell.f !== undefined && cell.f !== null) return clean(cell.f);
  if (cell.v !== undefined && cell.v !== null) return clean(cell.v);
  return '';
}

function normalizeColumnLabel(value) {
  return clean(value).toLowerCase().replace(/[|/]/g, ' ').replace(/[^a-z0-9가-힣]+/g, '');
}

function findColumnIndex(columns, aliases) {
  const normalizedAliases = aliases.map(normalizeColumnLabel);
  return columns.findIndex((column) => normalizedAliases.includes(normalizeColumnLabel(column?.label || '')));
}

export function parseGbGvizResponse(text) {
  const match = String(text ?? '').match(/google\.visualization\.Query\.setResponse\((.*)\);?\s*$/s);
  if (!match) throw new Error('GEONWORKS gviz response wrapper was not recognized');

  const payload = JSON.parse(match[1]);
  if (payload?.status && payload.status !== 'ok') {
    throw new Error(`GEONWORKS gviz returned status ${payload.status}`);
  }

  const columns = payload?.table?.cols || [];
  const indexes = {
    product: findColumnIndex(columns, ['제품명', 'Product']),
    gbStart: findColumnIndex(columns, ['GB시작일', 'GB Start']),
    eta: findColumnIndex(columns, ['예상 발송일', 'ETA']),
    type: findColumnIndex(columns, ['분류', 'Type']),
    manufacturer: findColumnIndex(columns, ['제조사', 'Manufacturer']),
    status: findColumnIndex(columns, ['상태', 'Status']),
    update: findColumnIndex(columns, ['갱신 일자', 'Update']),
    note: findColumnIndex(columns, ['비고', 'Note'])
  };

  const missing = Object.entries(indexes).filter(([, index]) => index < 0).map(([key]) => key);
  if (missing.length > 0) {
    const labels = columns.map((column) => clean(column?.label)).filter(Boolean);
    throw new Error(`GEONWORKS gviz columns did not match table schema; missing=${missing.join(',')}; labels=${labels.join(' | ')}`);
  }

  const rows = (payload?.table?.rows || [])
    .map((row) => row?.c || [])
    .map((cells) => ({
      product: gvizCellValue(cells[indexes.product]),
      gbStart: gvizCellValue(cells[indexes.gbStart]),
      eta: gvizCellValue(cells[indexes.eta]),
      type: gvizCellValue(cells[indexes.type]),
      manufacturer: gvizCellValue(cells[indexes.manufacturer]),
      status: gvizCellValue(cells[indexes.status]),
      update: gvizCellValue(cells[indexes.update]),
      note: gvizCellValue(cells[indexes.note]) || '—'
    }))
    .filter((row) => row.product);

  return validateGbRows(rows);
}

export function bulkChangeInfo(changes, previousRowCount) {
  const count = Array.isArray(changes) ? changes.length : 0;
  const base = Math.max(1, Number(previousRowCount) || 0);
  const ratio = count / base;
  const bulk = count >= 10 || (count >= 5 && ratio >= 0.2);
  return { bulk, count, ratio };
}

function stableRow(row) {
  return Object.fromEntries(Object.entries(row || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => [key, comparableFieldValue(key, value)]));
}

export function changeSignature(changes) {
  return (changes || []).map((change) => {
    const product = comparableValue(change?.row?.product);
    if (change.kind === 'changed') {
      const fields = (change.fields || [])
        .map((field) => {
          const key = field.field || field.label || '';
          return {
            field: key,
            before: comparableFieldValue(key, field.before),
            after: comparableFieldValue(key, field.after)
          };
        })
        .sort((a, b) => a.field.localeCompare(b.field));
      return JSON.stringify({ kind: change.kind, product, fields });
    }
    return JSON.stringify({ kind: change.kind, product, row: stableRow(change.row) });
  }).sort().join('\n');
}


export function changeId(change) {
  return createHash('sha256')
    .update(changeSignature([change]))
    .digest('hex')
    .slice(0, 24);
}

export function pruneSentChanges(sentChanges = {}, nowMs = Date.now(), maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  const result = {};
  for (const [id, timestamp] of Object.entries(sentChanges || {})) {
    const time = Date.parse(timestamp);
    if (id && Number.isFinite(time) && nowMs - time < maxAgeMs) result[id] = timestamp;
  }
  return result;
}
