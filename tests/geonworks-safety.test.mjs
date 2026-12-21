import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  assertGbRowAssociations,
  assertReleaseRowCount,
  bulkChangeInfo,
  changeId,
  changeSignature,
  comparableValue,
  diffGeonworksFields,
  parseGbGvizResponse,
  pruneSentChanges,
  toGbRows,
  validateGbRows,
  validateReleaseRows
} from '../scripts/geonworks-safety.mjs';

function gvizPayload() {
  const cols = [
    { label: 'Product' },
    { label: '숨김 링크' },
    { label: 'Type' },
    { label: 'Note' },
    { label: 'Manufacturer' },
    { label: 'GB Start' },
    { label: 'Status' },
    { label: '숨김 값' },
    { label: 'ETA' },
    { label: 'Update' }
  ];

  const products = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'];
  const rows = products.map((product, index) => ({
    c: [
      { v: product },
      { v: `https://example.com/${index}` },
      { v: index % 2 ? 'Keyboard' : 'Keycap' },
      { v: index === 0 ? 'shipping soon' : '' },
      { v: index % 2 ? 'SENSY' : 'GMK' },
      { v: `2026. 9. ${10 + index}` },
      { v: index === 0 ? 'inspecting' : 'In progress' },
      { v: 'ignored' },
      { v: '2026. 12. 31' },
      { v: '2026. 9. 18' }
    ]
  }));

  return `google.visualization.Query.setResponse(${JSON.stringify({
    status: 'ok',
    table: { cols, rows }
  })});`;
}

test('GViz parser maps by header even when hidden columns are inserted', () => {
  const rows = parseGbGvizResponse(gvizPayload());
  assert.equal(rows.length, 5);
  assert.deepEqual(rows[0], {
    product: 'Alpha',
    gbStart: '2026. 9. 10',
    eta: '2026. 12. 31',
    type: 'Keycap',
    manufacturer: 'GMK',
    status: 'inspecting',
    update: '2026. 9. 18',
    note: 'shipping soon'
  });
});

test('empty placeholders compare as the same value', () => {
  for (const value of ['', ' ', '—', '–', '-']) {
    assert.equal(comparableValue(value), '');
  }
  assert.equal(comparableValue('GMK'), 'GMK');
});

test('GB validation rejects shifted semantic columns', () => {
  const valid = Array.from({ length: 5 }, (_, index) => ({
    product: `Product ${index}`,
    gbStart: '2026. 9. 1',
    eta: '2026. 12. 31',
    type: 'Keyboard',
    manufacturer: 'GMK',
    status: 'In progress',
    update: '2026. 9. 18',
    note: '—'
  }));
  assert.equal(validateGbRows(valid).length, 5);

  const shifted = structuredClone(valid);
  shifted[0].manufacturer = '2026. 5. 18';
  assert.throws(() => validateGbRows(shifted), /manufacturer unexpectedly contains a date/);

  const urlEta = structuredClone(valid);
  urlEta[0].eta = 'https://example.com/product';
  assert.throws(() => validateGbRows(urlEta), /eta unexpectedly contains a URL/);
});

test('Release validation rejects malformed field types', () => {
  const valid = [{
    product: 'Nexus60',
    manufacturer: 'KEZEWA',
    region: 'KR/GLOBAL',
    saleType: 'Group Buy',
    type: 'Keyboard',
    status: 'For Sale',
    fixed: '확정 / Fixed',
    start: '2026-09-21',
    end: '2026-10-04'
  }];
  assert.equal(validateReleaseRows(valid).length, 1);

  const bad = structuredClone(valid);
  bad[0].manufacturer = '2026-09-21';
  assert.throws(() => validateReleaseRows(bad), /manufacturer unexpectedly contains a date/);
});

test('Release row count guard allows expiry purge but not unexplained drops', () => {
  const row = (product, end) => ({
    product, manufacturer: 'GMK', region: 'KR/GLOBAL', saleType: 'Group Buy',
    type: 'Keycaps', status: 'For Sale', fixed: '확정 / Fixed',
    start: '2026-11-27', end
  });
  // 2026-12-21 실제 케이스 재현: 12행 중 종료일 12-18~12-20인 7행이
  // 일괄 정리돼 5행. 50% 임계(6) 아래지만 만료분만 사라졌으므로 허용.
  const previous = [
    ...Array.from({ length: 7 }, (_, i) => row(`Expired ${i}`, `2026-12-${18 + (i % 3)}`)),
    ...Array.from({ length: 5 }, (_, i) => row(`Live ${i}`, '2026-12-27'))
  ];
  const live = previous.slice(7);
  assert.equal(assertReleaseRowCount(previous, live, '2026-12-22'), true);

  // 임계 이상이면 기존대로 통과.
  assert.equal(assertReleaseRowCount(previous, previous.slice(6), '2026-12-22'), true);

  // 사라진 행 중 하나라도 종료일이 안 지났으면 부분 파싱 실패로 보고 차단.
  const unexplained = structuredClone(previous);
  unexplained[0].end = '2026-12-27';
  assert.throws(
    () => assertReleaseRowCount(unexplained, live, '2026-12-22'),
    /row count dropped unexpectedly: 12 -> 5/
  );

  // 종료일 당일 제거는 만료 정리로 보지 않는다.
  const endsToday = structuredClone(previous);
  endsToday[0].end = '2026-12-22';
  assert.throws(
    () => assertReleaseRowCount(endsToday, live, '2026-12-22'),
    /row count dropped unexpectedly/
  );

  // 점 표기 종료일도 만료 판정에 쓴다.
  const dotted = structuredClone(previous);
  dotted[0].end = '2026. 12. 18';
  assert.equal(assertReleaseRowCount(dotted, live, '2026-12-22'), true);
});

test('bulk change guard catches large or broad change sets', () => {
  assert.equal(bulkChangeInfo(Array(9).fill({}), 67).bulk, false);
  assert.equal(bulkChangeInfo(Array(10).fill({}), 67).bulk, true);
  assert.equal(bulkChangeInfo(Array(5).fill({}), 20).bulk, true);
  assert.equal(bulkChangeInfo(Array(4).fill({}), 10).bulk, false);
});

test('change signatures normalize empty placeholders', () => {
  const a = [{
    kind: 'changed',
    row: { product: 'RF-8X' },
    fields: [{ field: 'manufacturer', before: '—', after: 'GMK' }]
  }];
  const b = [{
    kind: 'changed',
    row: { product: 'RF-8X' },
    fields: [{ field: 'manufacturer', before: '', after: 'GMK' }]
  }];
  assert.equal(changeSignature(a), changeSignature(b));
});


test('change IDs are stable and distinct for different transitions', () => {
  const base = {
    kind: 'changed',
    row: { product: 'RF-8X' },
    fields: [{ field: 'status', before: 'In progress', after: 'Shipping' }]
  };
  assert.equal(changeId(base), changeId(structuredClone(base)));

  const reversed = structuredClone(base);
  reversed.fields[0] = { field: 'status', before: 'Shipping', after: 'In progress' };
  assert.notEqual(changeId(base), changeId(reversed));
});

test('sent change history expires after seven days', () => {
  const now = Date.parse('2026-09-18T00:00:00Z');
  const sent = {
    fresh: '2026-09-17T00:00:00Z',
    stale: '2026-09-01T00:00:00Z',
    bad: 'not-a-date'
  };
  assert.deepEqual(pruneSentChanges(sent, now), { fresh: '2026-09-17T00:00:00Z' });
});

const incident = JSON.parse(fs.readFileSync(new URL('./fixtures/geonworks-2026-12-01-row-association.json', import.meta.url), 'utf8'));
const incidentRows = (key) => incident[key].map(values => Object.fromEntries(incident.fields.map((field, i) => [field, values[i]])));

test('GEONWORKS rejects the actual 12/01 64-row incident and its reverse even though both pass shape validation', () => {
  const before = incidentRows('before'), bad = incidentRows('corrupted');
  assert.equal(before.length, 64);
  assert.equal(bad.length, 64);
  validateGbRows(before);
  validateGbRows(bad);
  assert.throws(() => assertGbRowAssociations(before, bad), /suspicious row association.*State was not updated/);
  assert.throws(() => assertGbRowAssociations(bad, before), /suspicious row association/);
});

test('GEONWORKS permits verified mass delivery/status updates and reordered rows', () => {
  const before = incidentRows('before');
  const current = before.map(row => ({ ...row, eta: '2027. 3. 31', status: 'In progress', note: 'Updated shipping schedule' })).reverse();
  assert.equal(assertGbRowAssociations(before, current).identityChanged, 0);
});

test('GEONWORKS allows isolated identity corrections and normal date formatting changes', () => {
  const before = incidentRows('before');
  const current = before.map(row => ({ ...row, gbStart: row.gbStart.replace(/\s+/g, '').replace(/\./g, '-') }));
  current[0].manufacturer = 'Corrected maker';
  assert.equal(assertGbRowAssociations(before, current).identityChanged, 1);
});

test('GEONWORKS rejects broad identity changes without needing exact old tuples', () => {
  const before = incidentRows('before');
  const current = before.map((row, i) => i < 5 ? { ...row, manufacturer: 'Other maker ' + i, note: 'New note' } : row);
  assert.throws(() => assertGbRowAssociations(before, current), /identity changes=5/);
});

test('GEONWORKS date punctuation from two sources is not a change', () => {
  const fields = ['gbStart', 'eta', 'update', 'note'];
  const labels = { gbStart: 'GB 시작일', eta: '예상 발송일', update: '갱신 일자', note: '비고' };
  const sheetRow = { product: 'GMK CYL Denim R2', gbStart: '2026.10.01', eta: '2027.02.28', update: '2026.12.01', note: 'A' };
  const pageRow = { ...sheetRow, gbStart: '2026. 10. 1', eta: '2027. 2. 28', update: '2026. 12. 1' };

  assert.deepEqual(diffGeonworksFields(sheetRow, pageRow, fields, labels), []);
  assert.deepEqual(diffGeonworksFields(sheetRow, { ...pageRow, update: '2026. 12. 2' }, fields, labels), [
    { field: 'update', label: '갱신 일자', before: '2026.12.01', after: '2026. 12. 2' }
  ]);
});

test('GEONWORKS change id is stable across the sheet and rendered-page date formats', () => {
  const changeFromSheet = {
    kind: 'changed',
    row: { product: 'Keycult No. 2 TKL', gbStart: '2026.09.01', eta: '2027.01.31', type: 'Keyboard', manufacturer: 'Keycult', status: '판매 중 / GB on sale', update: '2026.11.17', note: '—' },
    fields: [{ field: 'update', label: '갱신 일자', before: '2026.11.10', after: '2026.11.17' }]
  };
  const changeFromPage = {
    ...changeFromSheet,
    row: { ...changeFromSheet.row, gbStart: '2026. 9. 1', eta: '2027. 1. 31', update: '2026. 11. 17' },
    fields: [{ field: 'update', label: '갱신 일자', before: '2026. 11. 10', after: '2026. 11. 17' }]
  };

  assert.equal(changeSignature([changeFromPage]), changeSignature([changeFromSheet]));
  assert.equal(changeId(changeFromPage), changeId(changeFromSheet));
});

test('GEONWORKS rendered rows ignore the one-cell loading placeholder', () => {
  const loadingRow = ['데이터 불러오는 중...'];
  const dataRow = ['Seal80', '2026. 11. 18', '2026. 12. 30', 'Keyboard', 'Geonworks', '검수 중 / Inspecting', '2026. 12. 7', 'PCB'];
  const noNoteRow = ['Nexus 60', '2026. 12. 1', '2027. 2. 28', 'Keyboard', 'Geonworks', '판매 예정', '2026. 12. 8', ''];

  assert.deepEqual(toGbRows([loadingRow]), []);
  assert.deepEqual(toGbRows([loadingRow, dataRow, noNoteRow]), [
    { product: 'Seal80', gbStart: '2026. 11. 18', eta: '2026. 12. 30', type: 'Keyboard', manufacturer: 'Geonworks', status: '검수 중 / Inspecting', update: '2026. 12. 7', note: 'PCB' },
    { product: 'Nexus 60', gbStart: '2026. 12. 1', eta: '2027. 2. 28', type: 'Keyboard', manufacturer: 'Geonworks', status: '판매 예정', update: '2026. 12. 8', note: '—' }
  ]);
  assert.deepEqual(toGbRows([['', ...dataRow.slice(1)]]), []);
  assert.deepEqual(toGbRows(undefined), []);
});

test('GEONWORKS browser fallback waits for data rows instead of the placeholder', () => {
  const code = fs.readFileSync(new URL('../scripts/check-geonworks.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /waitForSelector\('#tableBody tr'/);
  assert.match(code, /rows\.length === previousCount/);
  assert.match(code, /stayed on its loading placeholder/);
});

test('GEONWORKS guard runs before notification and bulk uses rendered-page corroboration', () => {
  const code = fs.readFileSync(new URL('../scripts/check-geonworks.mjs', import.meta.url), 'utf8');
  assert.ok(code.indexOf('assertGbRowAssociations(previousRows, candidateRows)') < code.indexOf('for (const change of pendingChanges)'));
  assert.match(code, /bulkInfo\.bulk \? await fetchRowsBrowser\(\) : await fetchRows\(\)/);
  assert.match(code, /validateRows\(verificationRows\)/);
});

test('GEONWORKS incident samples: status case changes are silent, real transitions retain source text', () => {
  const fields = ['status', 'eta', 'note', 'manufacturer'];
  const labels = { status: '상태', eta: '예상 발송일', note: '비고', manufacturer: '제조사' };
  for (const product of ['+84 TKL', 'Seal80']) {
    const before = { product, status: '검수 중 / inspecting', eta: '2026. 11. 18', note: 'PCB', manufacturer: 'GMK' };
    const after = { ...before, status: '검수 중 / Inspecting' };
    assert.deepEqual(diffGeonworksFields(before, after, fields, labels), []);
    assert.deepEqual(diffGeonworksFields(before, { ...after, status: '완료 / DONE' }, fields, labels), [
      { field: 'status', label: '상태', before: '검수 중 / inspecting', after: '완료 / DONE' }
    ]);
    assert.deepEqual(diffGeonworksFields(before, { ...after, eta: '2026. 11. 19', note: 'pcb' }, fields, labels).map(f => f.field), ['eta', 'note']);
    assert.equal(before.status, '검수 중 / inspecting');
    assert.equal(after.status, '검수 중 / Inspecting');
  }
  assert.deepEqual(diffGeonworksFields({ status: '—' }, { status: '' }, ['status'], labels), []);
  assert.equal(diffGeonworksFields({ status: '' }, { status: 'For Sale' }, ['status'], labels).length, 1);
  assert.equal(diffGeonworksFields({ status: 'For Sale' }, { status: 'for sale' }, ['status'], labels).length, 0);
});
