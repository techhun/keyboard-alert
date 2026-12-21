import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedAtNeedsRefresh, kstDayString } from '../scripts/lib/checked-state.mjs';
import {
  attachCatalogThumbnails,
  buildGeonworksReleaseKeepoddEvents,
  canonicalProductKey,
  enrichGeonworksDetailRows,
  enrichKeepoddEventSourceUrls,
  findExactProduct,
  parseGeonworksCatalogHtml,
  parseGeonworksProductDetailHtml,
  parseSwagkeysProductsJson,
  stripMakerPrefix
} from '../scripts/lib/keepodd-events.mjs';
import { normalizeProductKey } from '../scripts/geonworks-safety.mjs';
import { isInvalidRoadmapValue, parseSwagkeysRoadmapCollectionRowsApi } from '../scripts/check-swagkeys.mjs';
import { isScheduleProductRow } from '../scripts/lib/swagkeys-schedule.mjs';

test('checkedAt refreshes only when the KST date changes', () => {
  // 2026-12-20T15:30Z = 2026-12-21 00:30 KST
  assert.equal(kstDayString('2026-12-20T15:30:00Z'), '2026-12-21');
  assert.equal(checkedAtNeedsRefresh('2026-12-20T01:00:00Z', new Date('2026-12-20T14:00:00Z')), false);
  assert.equal(checkedAtNeedsRefresh('2026-12-20T01:00:00Z', new Date('2026-12-20T15:30:00Z')), true);
  assert.equal(checkedAtNeedsRefresh(undefined, new Date('2026-12-20T15:30:00Z')), true);
  assert.equal(checkedAtNeedsRefresh('not-a-date', new Date('2026-12-20T15:30:00Z')), true);
});

test('screenshot and image filename rows are not products', () => {
  assert.equal(isInvalidRoadmapValue('스크린샷 2026-12-16 오전 11.15.41'), true);
  assert.equal(isInvalidRoadmapValue('Screenshot 2026-12-16 at 11.15.41 AM'), true);
  assert.equal(isInvalidRoadmapValue('IMG_2041.png'), true);
  assert.equal(isInvalidRoadmapValue('photo.heic'), true);
  assert.equal(isInvalidRoadmapValue('SWG Moomin'), false);
  assert.equal(isInvalidRoadmapValue('GMK CYL Do.25'), false);
  assert.equal(isScheduleProductRow({ product: '스크린샷 2026-12-16 오전 11.15.41' }), false);
  assert.equal(isScheduleProductRow({ product: 'banner.jpg' }), false);
  assert.equal(isScheduleProductRow({ product: 'Class60 V2' }), true);
});

test('roadmap collection parser drops screenshot rows', () => {
  const rows = parseSwagkeysRoadmapCollectionRowsApi({
    recordMap: {
      block: {
        a: { value: { properties: { title: [['스크린샷 2026-12-16 오전 11.15.41']] } } },
        b: { value: { properties: { title: [['SWG Moomin']] } } }
      },
      collection: { c: { value: { schema: {} } } }
    },
    result: { reducerResults: { collection_group_results: { blockIds: ['a', 'b'] } } }
  });
  assert.deepEqual(rows.map((row) => row.product), ['SWG Moomin']);
});

test('maker prefix is stripped for product matching', () => {
  assert.equal(stripMakerPrefix('SENSY Seal80 DCS Night Edition', 'SENSY'), 'Seal80 DCS Night Edition');
  assert.equal(stripMakerPrefix('Seal80 DCS Night Edition', 'SENSY'), 'Seal80 DCS Night Edition');
  assert.equal(
    canonicalProductKey('GEONWORKS', 'SENSY Seal80 DCS Night Edition', 'SENSY'),
    canonicalProductKey('GEONWORKS', 'Seal80 DCS Night Edition', 'SENSY')
  );
  assert.equal(normalizeProductKey('SENSY Seal80', 'SENSY'), normalizeProductKey('Seal80', 'SENSY'));
  // 제조사명이 제품명의 일부인 경우는 건드리지 않는다.
  assert.equal(stripMakerPrefix('SENSY', 'SENSY'), 'SENSY');
});

test('confirmed release event carries thumbnail and maker-normalized identity', () => {
  const events = buildGeonworksReleaseKeepoddEvents([{
    kind: 'added',
    row: {
      product: 'SENSY Seal80 DCS Night Edition', manufacturer: 'SENSY', region: 'KR',
      saleType: 'Group Buy', type: 'Keycap', status: 'For Sale', fixed: '확정 / Fixed',
      start: '2026-12-07', end: '2026-12-18', thumbnailUrl: 'https://example.com/seal80.jpg'
    }
  }], { occurredAt: '2026-12-10T00:00:00Z' });
  assert.equal(events.length, 1);
  assert.equal(events[0].thumbnailUrl, 'https://example.com/seal80.jpg');
  assert.equal(events[0].saleEnd, '2026-12-18');
});

test('swagkeys products.json thumbnail is collected as https only', () => {
  const catalog = parseSwagkeysProductsJson({
    products: [
      { title: 'SWG Moomin', handle: 'swg-moomin', images: [{ src: '//cdn.example.com/moomin.jpg' }] },
      { title: 'SWG Beige', handle: 'swg-beige', images: [{ src: 'http://cdn.example.com/beige.jpg' }] },
      { title: 'SWG Noimg', handle: 'swg-noimg', images: [] }
    ]
  });
  assert.equal(catalog[0].thumbnailUrl, 'https://cdn.example.com/moomin.jpg');
  assert.equal(catalog[1].thumbnailUrl, undefined);
  assert.equal(catalog[2].thumbnailUrl, undefined);
});

test('geonworks catalog html thumbnail is parsed from listing img', () => {
  const catalog = parseGeonworksCatalogHtml(`
    <a href="/product/seal80/123/"><img src="//cdn.example.com/seal80.jpg" alt="">Seal80 DCS Night Edition</a>
    <a href="/product/plain/124/">Plain Keyboard</a>
  `);
  const seal = catalog.find((item) => item.title.includes('Seal80'));
  assert.equal(seal.thumbnailUrl, 'https://cdn.example.com/seal80.jpg');
  assert.equal(catalog.find((item) => item.title === 'Plain Keyboard').thumbnailUrl, undefined);
});

test('exact product match ignores maker prefix and attaches thumbnail', async () => {
  const catalog = [{ title: 'Seal80 DCS Night Edition', url: 'https://geonworks.kr/product/seal80/1/', thumbnailUrl: 'https://cdn.example.com/s.jpg' }];
  assert.equal(findExactProduct('GEONWORKS', 'SENSY Seal80 DCS Night Edition', catalog, 'SENSY')?.url, catalog[0].url);
  const rows = attachCatalogThumbnails('GEONWORKS',
    [{ product: 'SENSY Seal80 DCS Night Edition', manufacturer: 'SENSY' }], catalog);
  assert.equal(rows[0].thumbnailUrl, 'https://cdn.example.com/s.jpg');

  const events = await enrichKeepoddEventSourceUrls([{
    source: 'GEONWORKS', name: 'SENSY Seal80 DCS Night Edition', maker: 'SENSY',
    eventType: 'new_gb', sourceUrl: 'https://geonworks.kr/customhtml/release/release.html', sourceUrlType: 'update'
  }], { catalogs: { GEONWORKS: catalog } });
  assert.equal(events[0].sourceUrlType, 'product');
  assert.equal(events[0].thumbnailUrl, 'https://cdn.example.com/s.jpg');
});

test('cafe24 split image/title anchors merge by product url', () => {
  const catalog = parseGeonworksCatalogHtml(`
    <a href="/product/denim/774/"><img src="//cdn.example.com/denim.jpg" alt=""></a>
    <a href="/product/denim/774/">상품명 : [예약판매] GMK CYL Denim R2 베이스킷 키캡</a>
    <a href="/product/tiga/775/"><img data-src="//cdn.example.com/tiga.jpg"></a>
    <a href="/product/tiga/775/">상품명 : Tiga 2 판매가 : 450,000원</a>
  `);
  assert.equal(catalog.length, 2);
  assert.equal(catalog[0].thumbnailUrl, 'https://cdn.example.com/denim.jpg');
  const rows = attachCatalogThumbnails('GEONWORKS', [
    { product: 'GMK CYL Denim R2', manufacturer: 'GMK' },
    { product: 'Tiga 2 Keyboard', manufacturer: '' }
  ], catalog);
  assert.equal(rows[0].thumbnailUrl, 'https://cdn.example.com/denim.jpg');
  assert.equal(rows[1].thumbnailUrl, 'https://cdn.example.com/tiga.jpg');
  // 베이스킷/노벨티가 둘 다 있으면 유일성 조건으로 오매칭을 막는다.
  const ambiguous = parseGeonworksCatalogHtml(`
    <a href="/product/a/1/">[예약판매] GMK CYL Denim R2 베이스킷 키캡</a>
    <a href="/product/b/2/">[예약판매] GMK CYL Denim R2 노벨티 키캡</a>
  `);
  assert.equal(findExactProduct('GEONWORKS', 'GMK CYL Denim R2', ambiguous, 'GMK'), null);
});

test('product detail parser reads labelled period from text and banner alt, sold out', () => {
  assert.deepEqual(
    parseGeonworksProductDetailHtml('<p>예약 판매 기간 : 2026.12.1 ~ 2026.12.20</p><p>배송 2027.6.30</p>'),
    { saleStart: '2026-12-01', saleEnd: '2026-12-20', soldOut: false });
  const banner = parseGeonworksProductDetailHtml(
    '<img src="/banner.jpg" alt="예약 판매 기간 2026.12.14(월) 14:00 ~ 2027.01.01"><meta property="og:image" content="//cdn.example.com/og.jpg">');
  assert.equal(banner.saleEnd, '2027-01-01');
  assert.equal(banner.thumbnailUrl, 'https://cdn.example.com/og.jpg');
  assert.equal(parseGeonworksProductDetailHtml('<button>SOLD OUT</button>').soldOut, true);
  assert.equal(parseGeonworksProductDetailHtml('<p>일부 옵션 품절</p>').soldOut, false);
  // 라벨 없는 날짜 범위는 받지 않는다.
  assert.equal(parseGeonworksProductDetailHtml('<p>2026.12.1 ~ 2026.12.20</p>').saleEnd, undefined);
});

test('detail enrichment only fills on-sale rows without saleEnd and guards start mismatch', async () => {
  const catalog = [
    { title: '상품명 : [예약판매] GMK CYL Denim R2 베이스킷 키캡', url: 'https://geonworks.kr/product/denim/774/', thumbnailUrl: 'https://cdn.example.com/d.jpg' },
    { title: 'Other', url: 'https://geonworks.kr/product/other/1/' }
  ];
  const fetchImpl = async () => ({ ok: true, text: async () => '<p>예약 판매 기간 2026.12.1 ~ 2026.12.20</p>' });
  const rows = [
    { product: 'GMK CYL Denim R2', manufacturer: 'GMK', gbStart: '2026. 12. 1', status: '판매 중 / GB on sale' },
    { product: 'GMK CYL Denim R2', manufacturer: 'GMK', gbStart: '2025. 12. 1', status: '판매 중 / GB on sale' },
    { product: 'Other', manufacturer: '', gbStart: '2026. 12. 1', status: '제작 중 / In progress' },
    { product: 'Missing', manufacturer: '', gbStart: '2026. 12. 1', status: 'For Sale' }
  ];
  const { rows: enriched, stats } = await enrichGeonworksDetailRows(rows, catalog,
    { fetchImpl, now: '2026-12-21T00:00:00.000Z' });
  assert.equal(enriched[0].saleEnd, '2026-12-20');
  assert.equal(enriched[0].saleEndCheckedAt, '2026-12-21T00:00:00.000Z');
  assert.equal(enriched[0].productUrl, catalog[0].url);
  assert.equal(enriched[0].thumbnailUrl, 'https://cdn.example.com/d.jpg');
  assert.equal(enriched[1].saleEnd, undefined); // 시작일 불일치 = 다른 라운드 방어
  assert.equal(enriched[2].saleEnd, undefined); // 판매 중 아님
  assert.equal(enriched[3].saleEnd, undefined); // 카탈로그 매칭 실패
  assert.equal(stats.candidates, 3);
  assert.equal(stats.filled, 1);
});
