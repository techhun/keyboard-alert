import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { chromium } from 'playwright';

const source = readFileSync(new URL(
  '../android/restock-worker/app/src/main/java/com/techhun/keyboardalert/restock/SwagkeyScript.java',
  import.meta.url), 'utf8');
const javaScript = java => java.split('static final String SCRIPT = """')[1]
  .split('"""')[0].replaceAll('\\\\','\\');
const sharedRows = javaScript(readFileSync(new URL(
  '../android/restock-worker/app/src/main/java/com/techhun/keyboardalert/restock/SwagkeyOptionRows.java',
  import.meta.url),'utf8'));
const script = javaScript(source).replace('/* SHARED_SWAGKEY_ROWS */',sharedRows);
const legacy = readFileSync(new URL('./fixtures/restock-swagkey-1228-20261113.html', import.meta.url), 'utf8');
const capturedV2 = readFileSync(new URL('./fixtures/restock-swagkey-1228-v2-20261128.html', import.meta.url), 'utf8');
const url = 'https://www.swagkey.kr/227/?idx=1228';
let browser;
before(async () => {
  const channel = process.env.RESTOCK_BROWSER_CHANNEL;
  browser = await chromium.launch(channel ? { channel } : {});
});
after(async () => { await browser?.close(); });

// No network requests to a real shop: the browser receives only a local fixture.
// Unlike the row mocks, Chromium itself evaluates selectors and DOM ancestry.
async function parse(html, productUrl = url, capture = null, monitor = true) {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === productUrl
      ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': "default-src 'none'; base-uri 'none'; form-action 'none'" }, body: html })
      : route.abort());
    await page.goto(productUrl);
    return await page.evaluate(({ code, capture, monitor }) => {
      if (monitor) window.__RESTOCK_SWAGKEY_CHECK_SERIAL__ = 1;
      if (capture) window.__RESTOCK_SWAGKEY_CAPTURE__ = { pageUrl: location.href, idx: '1228', ...capture };
      let value;
      window.RestockBridge = { onResult: json => { value = JSON.parse(json); } };
      (0, eval)(code);
      return value;
    }, { code: script, capture, monitor });
  } finally {
    await page.close();
  }
}

// Reconstructed from Pickle's 2026-11-28 runtime DOM report, NOT a verbatim
// capture. V2 puts onclick on div.tabled, label span has no old class, and
// the quantity badge is outside the anchor but within the dropdown-item.
const variants = [
  ['Champagne / WK', false, null], ['Champagne / WKL', true, 3],
  ['Champagne / HHKB', true, null], ['Silver / WK', false, null],
  ['Silver / WKL', false, null], ['Silver / HHKB', false, null],
  ['Black / WKL', false, null], ['Black / HHKB', true, 1],
  ['Grey / WK', true, 2], ['Grey / HHKB', false, null]
];
function row(name, available, quantity, product = 1228) {
  const click = available ? "SITE_SHOP_DETAIL.selectRequireOption('prod', " + product
    + ",'group','value','" + name + "',function(){})" : 'return false;';
  const badge = quantity === null ? '' : '<div><span class="low-stock-nudge-option">'
    + quantity + '개 남았어요!</span></div>';
  return '<div class="dropdown-item"><div class="tabled" onclick="' + click + '">'
    + '<div class="table-cell"><a class="_requireOption blocked"><span>' + name
    + '</span><span class="no-margin"><strong>499,000원'
    + (available ? '' : ' (품절)') + '</strong></span></a></div></div>' + badge + '</div>';
}
const wrap = rows => '<h1>Integral</h1><div id="prod_options"><div class="option_title">옵션</div>'
  + '<div class="_form_select_wrap">' + rows + '</div></div>'
  + '<div class="_form_select_wrap"><div class="dropdown-item"><a class="_requireOption">착불</a></div></div>';

test('actual legacy captured HTML: ten options, stable identifiers and stock', async () => {
  const result = await parse(legacy);
  assert.equal(result.ok, true);
  assert.equal(result.source, 'SWAGKEY_DOM');
  assert.equal(result.options.length, 10);
  assert.equal(result.options.filter(x => !x.available).length, 5);
  assert.equal(result.options.find(x => x.id === 'imweb:Champagne / WKL').stockQuantity, 3);
  assert.equal(result.options.find(x => x.id === 'imweb:Champagne / HHKB').stockQuantity, null);
});

test('V2 reported DOM layout: four available, six sold out and three low-stock badges', async () => {
  const result = await parse(wrap(variants.map(v => row(...v)).join('')));
  assert.equal(result.ok, true);
  assert.equal(result.source, 'SWAGKEY_DOM');
  assert.equal(result.options.length, 10);
  assert.deepEqual(result.options.map(x => [x.optionName1,x.available,x.stockQuantity]),
    variants.map(([name,available,qty]) => [name,available,available ? qty : 0]));
  assert.deepEqual(result.options.map(x => x.id), variants.map(([name]) => 'imweb:' + name));
  assert.equal(result.options.some(x => /선결제|착불/.test(x.optionName1)), false);
});

test('actual 2026-11-28 captured V2 DOM: all ten options and stable IDs', async () => {
  const result = await parse(capturedV2);
  assert.equal(result.ok, true);
  assert.equal(result.source, 'SWAGKEY_DOM');
  assert.equal(result.options.length, 10);
  assert.deepEqual(result.options.map(x => [x.id, x.optionName1, x.available, x.stockQuantity]),
    variants.map(([name, available, qty]) => ['imweb:' + name, name, available, available ? qty : 0]));
});

test('V2 rejects foreign product and unverified click handlers; no default fallback', async () => {
  const foreign = await parse(wrap(row('Grey / WK', true, 2, 9999)));
  assert.equal(foreign.error, 'SWAGKEY_OPTION_DATA_UNVERIFIED');
  const malformed = await parse(wrap(row('Grey / WK', true, 2)
    .replace(/onclick="[^"]*"/, 'onclick="not-a-product-option()"')));
  assert.equal(malformed.error, 'SWAGKEY_OPTION_DATA_UNVERIFIED');
  const pending = await parse(wrap(''));
  assert.equal(pending.error, 'STATE_UNKNOWN');
});

test('V2 stock transitions keep existing option IDs; sold-out stale badge is zero', async () => {
  const soldOut = await parse(wrap(row('Black / HHKB', false, 2)));
  const inStock = await parse(wrap(row('Black / HHKB', true, 1)));
  assert.equal(soldOut.options[0].id, inStock.options[0].id);
  assert.equal(soldOut.options[0].stockQuantity, 0);
  assert.equal(soldOut.options[0].available, false);
  assert.equal(inStock.options[0].available, true);
  assert.equal(inStock.options[0].stockQuantity, 1);
});

test('genuine no-option product still has one default option', async () => {
  const result = await parse('<h1>상품</h1><button>구매하기</button>');
  assert.equal(result.ok, true);
  assert.equal(result.options[0].id, 'default');
});

 
// Partial endpoint feasibility only. Do not enable this path in Android until
// fresh full-page/partial captures match and product-level sale state is proven.
async function parsePartial(payload, productUrl = url) {
  assert.equal(typeof payload?.option_html, 'string', 'missing option_html');
  assert.ok(payload.option_html.trim(), 'empty option_html');
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.request().isNavigationRequest()
      && route.request().url() === productUrl
      ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8',
          headers: { 'content-security-policy': "default-src 'none'; base-uri 'none'; form-action 'none'" },
          body: '<!doctype html><html><body></body></html>' })
      : route.abort());
    await page.goto(productUrl);
    return await page.evaluate(({ code, html }) => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const roots = doc.querySelectorAll('#prod_options');
      if (roots.length > 1) throw new Error('ambiguous option root');
      const root = roots[0] || doc.createElement('div');
      if (!roots.length) {
        root.id = 'prod_options';
        root.append(...doc.body.childNodes);
      }
      if (!root.querySelector('._form_select_wrap .dropdown-item a._requireOption')) {
        throw new Error('no verified option rows; full page required');
      }
      document.body.replaceChildren(document.importNode(root, true));
      let value;
      window.RestockBridge = { onResult: json => { value = JSON.parse(json); } };
      (0, eval)(code);
      return value;
    }, { code: script, html: payload.option_html });
  } finally {
    await page.close();
  }
}

function optionSnapshot(result) {
  assert.equal(result?.ok, true, 'inventory parser failed');
  assert.equal(result.source, 'SWAGKEY_DOM', 'not verified option rows');
  assert.ok(Array.isArray(result.options) && result.options.length > 0);
  const ids = new Set();
  return result.options.map(o => {
    assert.ok(typeof o.id === 'string' && o.id.startsWith('imweb:') && !ids.has(o.id));
    ids.add(o.id);
    assert.equal(typeof o.available, 'boolean');
    assert.ok(o.stockQuantity === null || (Number.isSafeInteger(o.stockQuantity) && o.stockQuantity >= 0));
    return [o.id, o.optionName1, o.available, o.stockQuantity];
  }).sort((a, b) => a[0].localeCompare(b[0]));
}

test('partial feasibility: unchanged parser agrees for synthetic wrapped and unwrapped option HTML', async () => {
  const html = wrap(variants.map(v => row(...v)).join(''));
  const expected = optionSnapshot(await parse(html));
  const root = html.slice(html.indexOf('<div id="prod_options">'), html.lastIndexOf('<div class="_form_select_wrap">'));
  const partial = root.replace('<div id="prod_options">', '').slice(0, -6);
  assert.deepEqual(optionSnapshot(await parsePartial({ option_html: root })), expected);
  assert.deepEqual(optionSnapshot(await parsePartial({ option_html: partial })), expected);
  await assert.rejects(parsePartial({ option_html: '' }));
  await assert.rejects(parsePartial({ option_html: '<button>구매하기</button>' }));
});

test('partial feasibility: missing rows, stock change and foreign IDs cannot pass parity', async () => {
  const expected = optionSnapshot(await parse(wrap(variants.map(v => row(...v)).join(''))));
  const missing = await parsePartial({ option_html: wrap(variants.slice(1).map(v => row(...v)).join('')) });
  assert.notDeepEqual(optionSnapshot(missing), expected);
  const changed = await parsePartial({ option_html: wrap(variants.map((v, i) => row(...(i === 1 ? [v[0], true, 2] : v))).join('')) });
  assert.notDeepEqual(optionSnapshot(changed), expected);
  const foreign = await parsePartial({ option_html: wrap(row('Grey / WK', true, 2, 9999)) });
  assert.equal(foreign.ok, false);
});

// FULL_HTML must be an independently captured JS-rendered DOM snapshot, not
// raw server HTML or a DOM reconstructed from the partial response.
// Optional external evidence: captures must be from the same public product,
// taken close together, with no cookies/headers/secrets saved in these files.
// This does not issue requests to the shop. No data is committed by the test.
const liveInputs = [
  process.env.RESTOCK_SWAGKEY_CAPTURE_URL,
  process.env.RESTOCK_SWAGKEY_FULL_HTML,
  process.env.RESTOCK_SWAGKEY_PARTIAL_JSON
];
test('partial feasibility: paired live captures (offline)', { skip: !liveInputs.some(Boolean) }, async () => {
  assert.ok(liveInputs.every(Boolean), 'set all three RESTOCK_SWAGKEY capture variables');
  const [productUrl, fullPath, partialPath] = liveInputs;
  const parsed = new URL(productUrl);
  assert.ok(parsed.protocol === 'https:' && ['swagkey.kr', 'www.swagkey.kr'].includes(parsed.hostname)
    && !parsed.username && !parsed.password && !parsed.port);
  assert.ok(/^\d+$/.test(parsed.searchParams.get('idx') || '')
    || /\/shop_view\/\d+(?:\/|$)/.test(parsed.pathname));
  const full = readFileSync(fullPath, 'utf8');
  const partialText = readFileSync(partialPath, 'utf8');
  const expected = optionSnapshot(await parse(full, productUrl));
  const actual = optionSnapshot(await parsePartial(JSON.parse(partialText), productUrl));
  assert.deepEqual(actual, expected, 'option ID/name/availability/quantity mismatch');
  console.log(JSON.stringify({ options: actual.length, available: actual.filter(o => o[2]).length,
    fullHtmlBytes: Buffer.byteLength(full), partialJsonBytes: Buffer.byteLength(partialText) }));
});

test('shadow comparison never overrides DOM inventory', async () => {
  const html = wrap(row('Grey / WK', true, 2));
  const match = await parse(html, url, { state: 'CAPTURED', html, status: 200 });
  assert.equal(match.shadow.state, 'MATCH');
  const mismatch = await parse(html, url, { state: 'CAPTURED', html: wrap(row('Grey / WK', false, null)), status: 200 });
  assert.equal(mismatch.shadow.state, 'MISMATCH');
  assert.equal(mismatch.options[0].available, true);
  assert.equal(mismatch.options[0].stockQuantity, 2);
  const foreign = await parse(html, url, { idx: '9999', state: 'CAPTURED', html, status: 200 });
  assert.equal(foreign.shadow.state, 'NO_CAPTURE');
});

test('explicit product closure with selectable options preserves previous inventory', async () => {
  const result = await parse(wrap(row('Grey / WK', true, 2)) + '<p>판매 기간이 마감된 상품입니다</p>');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'SWAGKEY_PRODUCT_UNAVAILABLE_UNVERIFIED');
});

test('empty option root with initial request pending must not fabricate a default option', async () => {
  const result = await parse('<div id="prod_options"></div><button>구매하기</button>', url, { state: 'PENDING' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'STATE_UNKNOWN');
});

const captureSource = readFileSync(new URL(
  '../android/restock-worker/app/src/main/java/com/techhun/keyboardalert/restock/SwagkeyPageCapture.java',
  import.meta.url), 'utf8');
const captureScript = captureSource.split('static final String SCRIPT = """')[1]
  .split('""";')[0].replaceAll('\\\\', '\\');

test('document-start hook observes the existing XHR and fetch only; no extra requests', async () => {
  const page = await browser.newPage();
  const api = 'https://www.swagkey.kr/shop/load_option.cm';
  const body = 'type=prod&prod_idx=1228&selected_require_options=&__=fixture';
  let posts = 0;
  try {
    await page.addInitScript(captureScript);
    await page.route('**/*', route => {
      if (route.request().isNavigationRequest() && route.request().url() === url)
        return route.fulfill({ contentType: 'text/html', body: '<h1>fixture</h1>' });
      if (route.request().url() === api && route.request().method() === 'POST') {
        posts++;
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ msg: 'SUCCESS', option_html: wrap(row('Grey / WK', true, 2)) }) });
      }
      return route.abort();
    });
    await page.goto(url);
    await page.evaluate(async ({ api, body }) => {
      const response = await fetch(api, { method: 'POST', body });
      if ((await response.json()).msg !== 'SUCCESS') throw new Error('page response changed');
    }, { api, body });
    await page.waitForFunction(() => window.__RESTOCK_SWAGKEY_CAPTURE__?.state === 'CAPTURED');
    assert.equal(await page.evaluate(() => window.__RESTOCK_SWAGKEY_CAPTURE__.serial), 1);
    await page.evaluate(({ api, body }) => new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', api);
      xhr.onload = () => xhr.status === 200 ? resolve() : reject(new Error('XHR failed'));
      xhr.onerror = reject;
      xhr.send(body);
    }), { api, body });
    await page.waitForFunction(() => window.__RESTOCK_SWAGKEY_CAPTURE__?.serial === 2 && window.__RESTOCK_SWAGKEY_CAPTURE__?.state === 'CAPTURED');
    await page.evaluate(({ api, body }) => fetch(api, { method: 'POST', body: body.replace('prod_idx=1228', 'prod_idx=9999') }), { api, body });
    assert.equal(await page.evaluate(() => window.__RESTOCK_SWAGKEY_CAPTURE__.serial), 2);
    assert.equal(posts, 3);
  } finally { await page.close(); }
});

test('captured 429 and 403 preserve inventory and trigger protection, not an option result', async () => {
  for (const status of [429, 403]) {
    const result = await parse(wrap(row('Grey / WK', true, 2)), url, { state: 'LIMITED', status, retryAfter: '120' });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'RATE_LIMITED');
    assert.equal(result.status, status);
    assert.equal(result.retryAfter, '120');
    assert.equal(result.options, undefined);
  }
});

test('product-wide sold-out markup does not block all-sold-out options or interactive registration', async () => {
  const closure = '<p>품절된 상품입니다</p>';
  const soldOut = await parse(wrap(row('Grey / WK', false, null)) + closure);
  assert.equal(soldOut.ok, true);
  assert.equal(soldOut.options[0].available, false);
  const manual = await parse(wrap(row('Grey / WK', true, 2)) + closure, url, null, false);
  assert.equal(manual.ok, true);
  assert.equal(manual.options[0].id, 'imweb:Grey / WK');
});

/* Reconstructed from the 2026-12-02 independent QA report for idx=1281:
 * both the rendered #prod_options and successful option_html contain quantity
 * controls but no required option rows or headings. Not a verbatim capture. */
const noOptionUrl = 'https://www.swagkey.kr/227/?idx=1281';
const noOptionFragment = '<div class="quantity"><input type="number" value="1"></div>';
const noOptionPage = '<h1>Switch</h1><div id="prod_options">' + noOptionFragment + '</div>';
const capturedEmpty = { idx: '1281', state: 'CAPTURED', status: 200, html: noOptionFragment };

test('49A no-option regression: completed zero-row response restores stable default stock', async () => {
  const sold = await parse(noOptionPage + '<button disabled>품절</button>', noOptionUrl, capturedEmpty);
  const available = await parse(noOptionPage + '<button>구매하기</button>', noOptionUrl, capturedEmpty);
  assert.equal(sold.ok, true);
  assert.equal(available.ok, true);
  assert.deepEqual(sold.options.map(o => [o.id, o.available, o.stockQuantity]), [['default', false, 0]]);
  assert.deepEqual(available.options.map(o => [o.id, o.available, o.stockQuantity]), [['default', true, null]]);
});

test('49A empty root fails closed if capture is pending, invalid, missing or contains option markers', async () => {
  const live = noOptionPage + '<button>구매하기</button>';
  for (const cap of [
    { ...capturedEmpty, state: 'PENDING' },
    { ...capturedEmpty, state: 'UNVERIFIED' },
    { ...capturedEmpty, status: 500 },
    { ...capturedEmpty, html: '' },
    { ...capturedEmpty, html: '<div class="option_title">옵션</div>' },
    { ...capturedEmpty, html: '<a class="_requireOption">Option</a>' },
    { ...capturedEmpty, html: '<div id="prod_options"></div><div id="prod_options"></div>' },
    { ...capturedEmpty, html: '<div onclick="SITE_SHOP_DETAIL.selectRequireOption()">Option</div>' }
  ]) {
    const result = await parse(live, noOptionUrl, cap);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'STATE_UNKNOWN');
  }
  const missingRoot = await parse('<button>구매하기</button>', noOptionUrl, capturedEmpty);
  assert.equal(missingRoot.ok, false);
  const genericOnly = await parse(noOptionPage + '<div class="shop_view"></div>', noOptionUrl, capturedEmpty);
  assert.equal(genericOnly.ok, false);
  const heading = await parse(live.replace('id="prod_options">', 'id="prod_options"><div class="option_title">옵션</div>'), noOptionUrl, capturedEmpty);
  assert.equal(heading.ok, false);
  const closed = await parse(noOptionPage + '<p>판매 기간이 마감된 상품입니다</p><button>구매하기</button>', noOptionUrl, capturedEmpty);
  assert.equal(closed.ok, true);
  assert.equal(closed.options[0].available, false);
});


// 49B: synthetic contracts, not verbatim 2026-12-02 captures.
// The candidate consumes raw response text inside inert templates only.
const lightweightSource = readFileSync(new URL(
  '../android/restock-worker/app/src/main/java/com/techhun/keyboardalert/restock/SwagkeyLightweightScript.java',
  import.meta.url), 'utf8');
const lightweightScript = lightweightSource.split('static final String SCRIPT = """')[1]
  .split('""";')[0].replaceAll('\\\\', '\\');
const hashA = 'a'.repeat(40);
const hashB = 'b'.repeat(40);
const metadata49B = (overrides = {}) => ({prod_idx: 1228, require_option_count: 1,
  is_soldout: false, options_hash: hashA, prod_edit_time: '2026-12-02 08:00:00', ...overrides});
function document49B(overrides = {}, controls = '<button>구매하기</button>', extra = '') {
  return '<html><head><script>SITE_SHOP_DETAIL.initDetail(' + JSON.stringify(metadata49B(overrides))
    + '); const messages = ["판매 기간이 마감된 상품입니다", "판매대기"]; </script>'
    + '<style>/* 판매대기 */</style></head><body class="shop_view"><div id="prod_detail">'
    + '<div class="goods_form_wrap"><div id="prod_goods_form" class="goods_form">'
    + '<div class="opt-group"><div id="goods_wrap"><div id="prod_options"></div></div></div>'
    + controls + '</div></div></div>' + extra + '</body></html>';
}
function input49B(html, overrides = {}) {
  return { productUrl: url, documentResponse: { url, status: 200, redirected: false, html }, ...overrides };
}
const partial49B = (html, overrides = {}, payload = {}) => ({
  url: 'https://www.swagkey.kr/shop/load_option.cm', redirected: false, status: 200,
  productIdx: '1228', referer: url,
  json: JSON.stringify({msg: 'SUCCESS', options_hash: hashA, option_html: html, ...payload}), ...overrides
});
async function inspect49B(input) {
  const page = await browser.newPage();
  try {
    let requests = 0;
    await page.route('**/*', route => { requests++; return route.abort(); });
    const result = await page.evaluate(({ code, input }) => {
      const parse = (0, eval)(code);
      const result = parse(input);
      return { result, documentUnchanged: document.body.children.length === 0,
        scriptsExecuted: window.__49B_EXECUTED__ === true };
    }, { code: lightweightScript, input });
    assert.equal(requests, 0);
    assert.equal(result.documentUnchanged, true);
    assert.equal(result.scriptsExecuted, false);
    return result.result;
  } finally { await page.close(); }
}
test('49B document states separate SALE, OUTOFSTOCK, CLOSED and PENDING', async () => {
  const sale = await inspect49B(input49B(document49B()));
  assert.equal(sale.productStatus, 'SALE');
  assert.equal(sale.decision, 'PARTIAL_REQUIRED');
  const sold = await inspect49B(input49B(document49B({is_soldout:true}, '<button disabled>품절</button>')));
  assert.equal(sold.productStatus, 'OUTOFSTOCK');
  const closed = await inspect49B(input49B(document49B({is_soldout:false},
    '<p>판매 기간이 마감된 상품입니다</p><p>판매대기</p><button>구매하기</button>')));
  assert.equal(closed.productStatus, 'CLOSED');
  assert.equal(closed.decision, 'STATE_ONLY_CANDIDATE');
  const pending = await inspect49B(input49B(document49B({}, '<p>판매대기</p>')));
  assert.equal(pending.productStatus, 'PENDING');
  assert.equal(pending.decision, 'STATE_ONLY_CANDIDATE');
  const externalText = await inspect49B(input49B(document49B({}, undefined, '<article>판매 기간이 마감된 상품입니다</article>')));
  assert.equal(externalText.decision, 'FALLBACK');
  const hiddenText = await inspect49B(input49B(document49B({}, '<p hidden>판매대기</p><button>구매하기</button>')));
  assert.equal(hiddenText.productStatus, 'SALE');
});
test('49B group gates: zero, multi, conflicting or unknown', async () => {
  const zero = await inspect49B(input49B(document49B({require_option_count:0})));
  assert.equal(zero.decision, 'DEFAULT_CANDIDATE');
  const multi = await inspect49B(input49B(document49B({require_option_count:2})));
  assert.equal(multi.reason, 'MULTI_GROUP');
  const conflict = await inspect49B(input49B(document49B({require_option_count:0}).replace('id="prod_options"></div>', 'id="prod_options"><span class="option_title">옵션</span></div>')));
  assert.equal(conflict.reason, 'ZERO_GROUP_CONFLICT');
  for (const html of [
    document49B({prod_idx:9999}), document49B({require_option_count:'1x'}),
    document49B({is_soldout:'false'}), document49B({is_soldout:true}),
    document49B({options_hash:''}), document49B({}, '<div>상품 설명</div>'),
    document49B().replace('id="prod_goods_form"', 'id="unknown"'),
    document49B().replace('</head>', '<script>SITE_SHOP_DETAIL.initDetail({});</script></head>'),
    document49B().replace('"prod_idx":1228', 'prod_idx:1228'),
    document49B().replace('"prod_idx":1228', '"prod_idx":9999,"prod_idx":1228')
  ]) assert.equal((await inspect49B(input49B(html))).decision, 'FALLBACK');
});
// Use a partial response fixture for candidate tests. The existing full DOM
// wrap() includes a separate delivery row (착불), which is not part of any
// of the six preserved partial responses. Do not silently ignore ambiguous
// required rows outside an explicit option root in the lightweight path.
const partialWrap = rows => '<div id="prod_options"><div class="option_title">옵션</div>'
  + '<div class="_form_select_wrap">' + rows + '</div></div>';

test('49B partial gate validates identity, hash, group structure and status without stock writes', async () => {
  const html = partialWrap(row('Grey / WK', true, 2));
  const good = await inspect49B(input49B(document49B(), {partialResponse: partial49B(html)}));
  assert.equal(good.decision, 'PARTIAL_CANDIDATE');
  assert.equal(good.rowCount, 1);
  assert.equal(good.options, undefined);
  for (const partial of [
    partial49B(html, {}, {options_hash:hashB}),
    partial49B(html, {productIdx:'9999'}),
    partial49B(html, {referer:'https://www.swagkey.kr/227/?idx=9999'}),
    partial49B(html, {url:'https://example.com/shop/load_option.cm'}),
    partial49B(html, {redirected:true}),
    partial49B(html, {json:'not json'}),
    partial49B(html, {}, {msg:'ERROR'}),
    partial49B(partialWrap('')),
    partial49B(partialWrap(row('Grey / WK', true, 2, 9999))),
    partial49B(partialWrap(row('Grey / WK', false, null))),
    partial49B('<div id="prod_options"><div class="_form_select_wrap">' + row('A', true, 1)
      + '</div><div class="_form_select_wrap">' + row('B', true, 1) + '</div></div>')
  ]) assert.equal((await inspect49B(input49B(document49B(), {partialResponse:partial}))).decision, 'FALLBACK');
  // A matching hash is not an unchanged-stock result; inspect the response.
  const changed = await inspect49B(input49B(document49B(), {partialResponse:partial49B(partialWrap(row('Grey / WK', true, 1)))}));
  assert.equal(changed.decision, 'PARTIAL_CANDIDATE');
  const closed = await inspect49B(input49B(document49B({}, '<p>판매 기간이 마감된 상품입니다</p>'), {partialResponse:partial49B(html)}));
  assert.equal(closed.productStatus, 'CLOSED');
  assert.equal(closed.decision, 'STATE_ONLY_CANDIDATE');
});
test('49B rate-limited responses never become fallback, invalid documents fail closed', async () => {
  const valid = input49B(document49B());
  for (const status of [403,429]) {
    const limitedDoc = await inspect49B({...valid, documentResponse:{...valid.documentResponse,status}});
    assert.equal(limitedDoc.decision, 'BACKOFF');
    const limitedPartial = await inspect49B({...valid, partialResponse:partial49B('', {status})});
    assert.equal(limitedPartial.decision, 'BACKOFF');
  }
  for (const documentResponse of [
    {...valid.documentResponse, status:404},
    {...valid.documentResponse, url:'https://www.swagkey.kr/227/?idx=9999'},
    {...valid.documentResponse, redirected:true},
    {...valid.documentResponse, html:''},
    {...valid.documentResponse, html:'x'.repeat(2000001)}
  ]) assert.equal((await inspect49B({...valid,documentResponse})).decision, 'FALLBACK');
});
test('49B raw markup is inert and never initiates resource loads or executes scripts', async () => {
  const result = await inspect49B(input49B(document49B({}, '<button>구매하기</button>',
    '<script>window.__49B_EXECUTED__=true;fetch("https://example.com/")</script>'
    + '<img src="https://example.com/image"><iframe src="https://example.com/frame"></iframe>')));
  assert.equal(result.decision, 'PARTIAL_REQUIRED');
});


// Minimal contract fixtures derived from the six 2026-12-02 sanitized captures.
// The full private capture archive is NOT committed. The raw body wrapper is
// stripped by template parsing, and mobile sold-out controls remain in markup.
const retainedSoldoutControls49B = '<div class="buy_btns mobile _mobile_action_btn_wrap">'
  + '<div class="pay-box no-pay-btn btn-soldout"><div class="cart_btn_child _cart_btn_child">'
  + '<a class="btn defualt-cart">장바구니</a></div>'
  + '<a class="btn defualt buy bg-brand btn-soldout-before">구매하기</a></div></div>';
test('49B captured purchase-form contract: body wrapper loss and retained sold-out mobile controls', async () => {
  const valid = await inspect49B(input49B(document49B()));
  assert.equal(valid.productStatus, 'SALE');
  const soldMulti = await inspect49B(input49B(document49B({is_soldout:true,require_option_count:2}, retainedSoldoutControls49B)));
  assert.equal(soldMulti.productStatus, 'OUTOFSTOCK');
  assert.equal(soldMulti.reason, 'MULTI_GROUP');
  const soldSingle = await inspect49B(input49B(document49B({is_soldout:true}, retainedSoldoutControls49B),
    {partialResponse:partial49B(partialWrap(row('Sold',false,null)))}));
  assert.equal(soldSingle.productStatus, 'OUTOFSTOCK');
  assert.equal(soldSingle.reason, 'PARTIAL_IDENTITY_UNPROVEN');
  const contradictory = await inspect49B(input49B(document49B({is_soldout:true},
    retainedSoldoutControls49B + '<a class="btn _btn_buy">구매하기</a>')));
  assert.equal(contradictory.reason, 'SOLDOUT_CONFLICT');
  for (const markup of [retainedSoldoutControls49B,
    '<div aria-disabled="true"><button>구매하기</button></div>',
    '<fieldset disabled><button>구매하기</button></fieldset>',
    '<div class="disabled"><a>장바구니</a></div>',
    '<a class="btn-soldout-before">구매하기</a>']) {
    const inactive = await inspect49B(input49B(document49B({is_soldout:false}, markup)));
    assert.equal(inactive.decision, 'FALLBACK');
    assert.equal(inactive.reason, 'SALE_UNVERIFIED');
  }
});
test('49B purchase scope cannot be broadened or disambiguated by hiding duplicates', async () => {
  for (const html of [
    document49B().replace('id="prod_goods_form"', 'id="other"'),
    document49B().replace('class="goods_form"', 'class="other"'),
    document49B({}, undefined, '<div id="prod_goods_form" hidden></div>'),
    document49B({}, undefined, '<div id="prod_goods_form" class="goods_form"></div>'),
    document49B({}, undefined, '<div id="prod_options" hidden></div>'),
    document49B().replace('<div id="prod_options"></div>','').replace('</body>','<div id="prod_options"></div></body>'),
    document49B({}, '<div>설명</div>', '<a>구매하기</a>')
  ]) {
    const result = await inspect49B(input49B(html));
    assert.equal(result.decision,'FALLBACK');
    assert.equal(result.productStatus,'UNKNOWN');
  }
});

// Optional read-only capture replay. Set this to the extracted private package
// directory containing manifest.json, not a shop URL. No request headers were
// preserved; the public Referer is reconstructed from the recorded product URL.
// 1228's document and partial come from different rounds. This is compatibility
// evidence, NOT simultaneous capture parity or production application coverage.
const captureDir49B = process.env.RESTOCK_SWAGKEY_49B_CAPTURE_DIR;
test('49B six sanitized original captures (offline, external archive)', {skip: !captureDir49B}, async () => {
  const {resolve, sep} = await import('node:path');
  const dir = resolve(captureDir49B);
  const readCapture = path => {
    const full = resolve(dir,path);
    assert.ok(full.startsWith(dir + sep),'capture path escapes package');
    return readFileSync(full,'utf8');
  };
  const manifest = JSON.parse(readCapture('manifest.json'));
  const expected = {
    '1228':['SALE','PARTIAL_CANDIDATE',null,10],
    '1281':['SALE','DEFAULT_CANDIDATE',null,null],
    '1178':['CLOSED','STATE_ONLY_CANDIDATE',null,null],
    '1314':['OUTOFSTOCK','FALLBACK','MULTI_GROUP',null],
    '1576':['SALE','PARTIAL_CANDIDATE',null,2],
    '1802':['OUTOFSTOCK','FALLBACK','PARTIAL_IDENTITY_UNPROVEN',null]
  };
  assert.deepEqual(Object.keys(manifest.products).sort(),Object.keys(expected).sort());
  for (const [idx,v] of Object.entries(manifest.products)) {
    const html = readCapture(v.htmlFile);
    const json = readCapture(v.partialFile);
    const productUrl = v.request.requestUrl;
    const input = {productUrl,documentResponse:{url:v.request.finalUrl,status:v.request.status,
      redirected:v.request.redirect,html},partialResponse:{url:v.partialRequest.finalUrl,
      status:v.partialRequest.status,redirected:v.partialRequest.redirect,
      productIdx:idx,referer:productUrl,json}};
    const actual = await inspect49B(input);
    assert.deepEqual([actual.productStatus,actual.decision,actual.reason ?? null,actual.rowCount ?? null],expected[idx],idx);
    console.log(JSON.stringify({idx,productStatus:actual.productStatus,decision:actual.decision,reason:actual.reason,rowCount:actual.rowCount}));
  }
});


// 49B-2A is an isolated admission contract; no HTTP or monitor integration.
const candidateScript = javaScript(readFileSync(new URL(
  '../android/restock-worker/app/src/main/java/com/techhun/keyboardalert/restock/SwagkeyCandidateScript.java',
  import.meta.url),'utf8')).replace('/* LIGHTWEIGHT_CLASSIFIER */',lightweightScript)
  .replace('/* SHARED_SWAGKEY_ROWS */',sharedRows);
const candidateInput = (html, partial, cycle=7) => {
  const input = input49B(html);
  input.documentResponse.cycleId = cycle;
  input.documentResponse.method = 'GET';
  if (partial) input.partialResponse = {...partial,cycleId:cycle,method:'POST',
    requestType:'prod',selectedRequireOptions:''};
  return input;
};
const candidateContext = (ref, selectedIds, refCycle=7) => ({
  active:true,productUrl:url,cycleId:7,reference:{cycleId:refCycle,result:ref},selectedIds
});
async function inspectCandidate(input,context) {
  const page = await browser.newPage();
  try {
    let requests = 0;
    await page.route('**/*', route => {requests++; return route.abort();});
    const out = await page.evaluate(({code,input,context}) => {
      const before = JSON.stringify({input,context});
      const value = (0,eval)(code)(input,context);
      return {value,unchanged:before === JSON.stringify({input,context}),
        empty:document.body.children.length === 0};
    },{code:candidateScript,input,context});
    assert.equal(requests,0);
    assert.equal(out.unchanged,true);
    assert.equal(out.empty,true);
    return out.value;
  } finally { await page.close(); }
}
test('49B-2A shared row parser matches 49A complete snapshot and stable selected IDs', async () => {
  const html = partialWrap(variants.map(v=>row(...v)).join(''));
  const ref = await parse(html);
  const ctx = candidateContext(ref,['imweb:Champagne / WKL','imweb:Silver / WK']);
  const out = await inspectCandidate(candidateInput(document49B(),partial49B(html)),ctx);
  assert.equal(out.decision,'CANDIDATE_ONLY');
  assert.equal(out.parity,'SAME_CYCLE_MATCH');
  assert.deepEqual(out.options,ref.options);
  assert.deepEqual(out.options.map(o=>[o.id,o.available,o.stockQuantity]),
    variants.map(([n,a,q])=>['imweb:'+n,a,a?q:0]));
});
test('49B-2A does not equate hash or historical stock with same-cycle parity', async () => {
  const ref = await parse(partialWrap(row('A',true,2)+row('B',false,null)));
  const changed = partialWrap(row('A',true,1)+row('B',true,null));
  const input = candidateInput(document49B(),partial49B(changed));
  const ctx = candidateContext(ref,['imweb:B']);
  assert.equal((await inspectCandidate(input,ctx)).reason,'SNAPSHOT_MISMATCH');
  const historical = await inspectCandidate(input,candidateContext(ref,['imweb:B'],6));
  assert.equal(historical.decision,'CANDIDATE_ONLY');
  assert.equal(historical.parity,'ID_SET_ONLY');
  assert.deepEqual(historical.options.map(o=>[o.id,o.available,o.stockQuantity]),
    [['imweb:A',true,1],['imweb:B',true,null]]);
});
test('49B-2A rejects missing extra duplicate foreign options and unverified selection', async () => {
  const ref = await parse(partialWrap(row('A',true,2)+row('B',false,null)));
  const ctx = candidateContext(ref,['imweb:A']);
  for (const rows of [row('A',true,2),row('A',true,2)+row('B',false,null)+row('C',true,1),
    row('A',true,2)+row('A',true,2),row('A',true,2,9999)+row('B',false,null),
    row('A',true,2)+row('B',true,2147483648)]) {
    assert.equal((await inspectCandidate(candidateInput(document49B(),partial49B(partialWrap(rows))),ctx)).decision,'FALLBACK');
  }
  const input = candidateInput(document49B(),partial49B(partialWrap(row('A',true,2)+row('B',false,null))));
  for (const selectedIds of [[],['imweb:missing'],['imweb:A','imweb:A'],['A']])
    assert.equal((await inspectCandidate(input,{...ctx,selectedIds})).reason,'SELECTION_MISMATCH');
  assert.equal((await inspectCandidate(input,{...ctx,reference:null})).reason,'REFERENCE_REQUIRED');
});
test('49B-2A default needs same-cycle completed empty response, state-only never emits options', async () => {
  const ref = await parse('<div id="prod_options"></div><button>구매하기</button>');
  const ctx = candidateContext(ref,['default']);
  const html = document49B({require_option_count:0});
  const empty = partial49B('<div class="quantity"><input type="number"></div>');
  const out = await inspectCandidate(candidateInput(html,empty),ctx);
  assert.equal(out.decision,'CANDIDATE_ONLY');
  assert.deepEqual(out.options,ref.options);
  assert.equal((await inspectCandidate(candidateInput(html,null),ctx)).reason,'PARTIAL_REQUIRED');
  assert.equal((await inspectCandidate(candidateInput(html,partial49B('<div class="option_title">옵션</div>')),ctx)).reason,'ZERO_GROUP_CONFLICT');
  const closed = await inspectCandidate(candidateInput(document49B({},'<p>판매 기간이 마감된 상품입니다</p>'),null),ctx);
  assert.deepEqual(closed,{decision:'STATE_ONLY',productStatus:'CLOSED'});
  const pending = await inspectCandidate(candidateInput(document49B({},'<p>판매대기</p>'),null),ctx);
  assert.deepEqual(pending,{decision:'STATE_ONLY',productStatus:'PENDING'});
});
test('49B-2A stale cycles discard and current restrictions precede early classifier decisions', async () => {
  const ref = await parse(partialWrap(row('A',true,1)));
  const ctx = candidateContext(ref,['imweb:A']);
  const input = candidateInput(document49B(),partial49B(partialWrap(row('A',true,1))));
  for (const c of [{...ctx,active:false},{...ctx,cycleId:8},{...ctx,productUrl:'https://www.swagkey.kr/227/?idx=9999'}])
    assert.equal((await inspectCandidate(input,c)).decision,'DISCARD');
  assert.equal((await inspectCandidate({...input,partialResponse:{...input.partialResponse,cycleId:6,status:429}},ctx)).decision,'DISCARD');
  for (const status of [403,429]) {
    for (const html of [document49B({require_option_count:0}),document49B({require_option_count:2}),
      document49B({},'<p>판매대기</p>'),document49B()]) {
      const out = await inspectCandidate(candidateInput(html,partial49B('',{status,retryAfter:'120'})),ctx);
      assert.deepEqual(out,{decision:'BACKOFF',httpStatus:status,retryAfter:'120'});
    }
    const restricted = {...input,documentResponse:{...input.documentResponse,status,retryAfter:'60'}};
    assert.deepEqual(await inspectCandidate(restricted,ctx),{decision:'BACKOFF',httpStatus:status,retryAfter:'60'});
  }
});
test('49B-2A keeps deliberate multi-group and all-sold-out identity fallbacks', async () => {
  const ref = await parse(partialWrap(row('A',true,1)));
  const ctx = candidateContext(ref,['imweb:A']);
  const multi = await inspectCandidate(candidateInput(document49B({require_option_count:2}),null),ctx);
  assert.equal(multi.reason,'MULTI_GROUP');
  const sold = await inspectCandidate(candidateInput(document49B({is_soldout:true},retainedSoldoutControls49B),
    partial49B(partialWrap(row('A',false,null)))),ctx);
  assert.equal(sold.reason,'PARTIAL_IDENTITY_UNPROVEN');
});

test('49B-2A requires initial request evidence and preserves document backoff despite an invalid partial envelope', async () => {
  const ref = await parse(partialWrap(row('A',true,1)));
  const ctx = candidateContext(ref,['imweb:A']);
  const input = candidateInput(document49B(),partial49B(partialWrap(row('A',true,1))));
  for (const change of [{method:'GET'},{requestType:'add'},{selectedRequireOptions:'group:value'},
    {selectedRequireOptions:undefined}]) {
    const actual = await inspectCandidate({...input,partialResponse:{...input.partialResponse,...change}},ctx);
    assert.equal(actual.reason,'PARTIAL_REQUEST');
  }
  const doc = {...input.documentResponse,method:undefined};
  assert.equal((await inspectCandidate({...input,documentResponse:doc},ctx)).reason,'DOCUMENT_METHOD');
  const restricted = {...input,documentResponse:{...input.documentResponse,status:429,retryAfter:'60'},
    partialResponse:{...input.partialResponse,referer:'https://example.com/'}};
  assert.deepEqual(await inspectCandidate(restricted,ctx),{decision:'BACKOFF',httpStatus:429,retryAfter:'60'});
});


// 49B-2B: drive the real scripts with an in-memory transport and clock.
// No actual HTTP implementation or production policy defaults are installed.
const cycleScript = javaScript(readFileSync(new URL(
  '../android/restock-worker/app/src/main/java/com/techhun/keyboardalert/restock/SwagkeyCycleScript.java',
  import.meta.url),'utf8')).replace('/* LIGHTWEIGHT_CLASSIFIER */',lightweightScript)
  .replace('/* CANDIDATE_CONTRACT */',candidateScript);
async function cycleScenario(run, args={}) {
  const page = await browser.newPage();
  try {
    let requests = 0;
    await page.route('**/*', route => {requests++;return route.abort();});
    const full = await parse(partialWrap(row('A',true,2)+row('B',false,null)));
    const defaultFull = await parse('<div id="prod_options"></div><button>구매하기</button>');
    const out = await page.evaluate(({code,fn,fixtures}) => {
      let now=100, siteLimited=false;
      const proofs = new WeakMap();
      const create = (overrides={}) => (0,eval)(code)(()=>now,
        {baselineTtlMs:1000,timeoutMs:50,maxCandidates:2,siteBlocked:()=>siteLimited,
          verifyFull:token=>proofs.get(token),...overrides});
      const send = (machine,token) => { if (!machine.markSent(token)) throw Error('dispatch rejected'); };
      const attest = (token,ref) => proofs.set(token,{token,complete:true,result:structuredClone(ref)});
      const c=create();
      const target={productUrl:fixtures.url,selectedIds:['imweb:A']};
      const fakeTransport=(req,body,overrides={})=>({sent:{method:req.method,url:req.url,
        referer:req.referer,body:req.body},url:req.url,redirected:false,status:200,body,...overrides});
      const configure=(machine=c, config=target)=>machine.configure(config);
      const seed=(machine=c,ref=fixtures.full,verified=fixtures.full)=>{
        const start=machine.start(true);
        send(machine,start.request);
        if (verified) attest(start.request,verified);
        return machine.completeFull(start.request,{...ref,checkSerial:start.request.cycleId});
      };
      const doc=(machine=c,html=fixtures.doc,overrides={})=>{
        const start=machine.start();
        send(machine,start.request);
        return machine.receive(start.request,fakeTransport(start.request,html,overrides));
      };
      const complete=(machine=c,html=fixtures.doc,json=fixtures.partial)=>{
        const next=doc(machine,html);
        send(machine,next.request);
        return machine.receive(next.request,fakeTransport(next.request,json));
      };
      return (0,eval)('('+fn+')')({c,create,configure,seed,doc,complete,fakeTransport,fixtures,send,attest,
        setNow:v=>{now=v;},setLimited:v=>{siteLimited=v;},target});
    },{code:cycleScript,fn:run.toString(),fixtures:{url,full,defaultFull,doc:document49B(),
      partial:partial49B(partialWrap(row('A',true,1)+row('B',true,null))).json,
      closed:document49B({},'<p>판매 기간이 마감된 상품입니다</p>'),
      pending:document49B({},'<p>판매대기</p>'),multi:document49B({require_option_count:2}),
      defaultDoc:document49B({require_option_count:0}),
      defaultPartial:partial49B('<div class="quantity"><input type="number"></div>').json,
      ...args}});
    assert.equal(requests,0);
    assert.equal(await page.evaluate(()=>document.body.children.length),0);
    return out;
  } finally {await page.close();}
}
test('49B-2B full baseline then two sequential request plans reuse the actual candidate contract', async ()=>{
  const out=await cycleScenario(({c,configure,seed,doc,fakeTransport,fixtures,send})=>{
    const configured=configure(), seeded=seed();
    const d=c.start(), busy=c.start();
    send(c,d.request);
    const p=c.receive(d.request,fakeTransport(d.request,fixtures.doc));
    const duplicate=c.receive(d.request,fakeTransport(d.request,fixtures.doc));
    send(c,p.request);
    const final=c.receive(p.request,fakeTransport(p.request,fixtures.partial));
    const replay=c.receive(p.request,fakeTransport(p.request,fixtures.partial));
    return {configured,seeded,d,busy,p,duplicate,final,replay,frozen:Object.isFrozen(p.request)};
  });
  assert.equal(out.configured.decision,'CONFIGURED');
  assert.equal(out.seeded.decision,'BASELINE_READY');
  assert.equal(out.d.request.method,'GET');
  assert.equal(out.busy.decision,'BUSY');
  assert.equal(out.p.request.method,'POST');
  assert.equal(out.p.request.referer,url);
  assert.equal(out.p.request.followRedirects,false);
  assert.equal(out.p.request.cycleId,out.d.request.cycleId);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(out.p.request.body)),
    {type:'prod',prod_idx:'1228',selected_require_options:'',__:'2026-12-02 08:00:00'});
  assert.equal(out.duplicate.decision,'DISCARD');
  assert.equal(out.replay.decision,'DISCARD');
  assert.equal(out.final.decision,'CANDIDATE_ONLY');
  assert.equal(out.final.parity,'ID_SET_ONLY');
  assert.deepEqual(out.final.options.map(o=>[o.id,o.available,o.stockQuantity]),
    [['imweb:A',true,1],['imweb:B',true,null]]);
  assert.equal(out.frozen,true);
});
test('49B-2B only a current full-path result may seed the bounded selected-ID baseline', async ()=>{
  const out=await cycleScenario(({c,configure,fixtures,seed,send})=>{
    configure();
    const missing=c.start();
    send(c,missing.request);
    const bad=c.completeFull(missing.request,{...fixtures.full,checkSerial:999});
    const foreign=seed(c,{...fixtures.full,pageUrl:'https://www.swagkey.kr/227/?idx=9999'});
    const candidate=seed(c,{...fixtures.full,source:'CANDIDATE_ONLY'});
    const duplicate=seed(c,{...fixtures.full,options:[fixtures.full.options[0],fixtures.full.options[0]]});
    const absent=seed(c,{...fixtures.full,options:[fixtures.full.options[1]]});
    const good=seed();
    const replay=c.completeFull(missing.request,{...fixtures.full,checkSerial:missing.request.cycleId});
    return {missing,bad,foreign,candidate,duplicate,absent,good,replay};
  });
  assert.equal(out.missing.decision,'FULL_PATH_REQUIRED');
  for (const name of ['bad','foreign','candidate','duplicate','absent']) assert.equal(out[name].reason,'FULL_REFERENCE_INVALID');
  assert.equal(out.good.decision,'BASELINE_READY');
  assert.equal(out.replay.decision,'DISCARD');
});
test('49B-2B baseline is copied and never refreshed by candidates; TTL and usage force full path', async ()=>{
  const out=await cycleScenario(({c,create,configure,seed,complete,setNow,fixtures})=>{
    configure();
    const ref=JSON.parse(JSON.stringify(fixtures.full));
    seed(c,ref);
    ref.options[0].id='mutated';
    const first=complete(), second=complete(), forced=c.start();
    const d=create({baselineTtlMs:100,maxCandidates:10});
    configure(d); seed(d);
    setNow(199);
    const near=complete(d);
    setNow(200);
    const expired=d.start();
    return {first,second,forced,near,expired};
  });
  for (const name of ['first','second','near']) assert.equal(out[name].decision,'CANDIDATE_ONLY');
  assert.equal(out.forced.decision,'FULL_PATH_REQUIRED');
  assert.equal(out.expired.decision,'FULL_PATH_REQUIRED');
});
test('49B-2B cancellation and configuration changes discard late or copied tokens', async ()=>{
  const out=await cycleScenario(({c,configure,seed,fakeTransport,fixtures,target})=>{
    configure();seed();
    const first=c.start(), copied=c.receive({...first.request},fakeTransport(first.request,fixtures.doc));
    c.cancel();
    const cancelled=c.receive(first.request,fakeTransport(first.request,'',{status:429}));
    seed();
    const second=c.start();
    configure(c,{...target,selectedIds:['imweb:B']});
    const stale=c.receive(second.request,fakeTransport(second.request,'',{status:403}));
    const next=c.start();
    return {copied,cancelled,stale,next};
  });
  for (const name of ['copied','cancelled','stale']) assert.equal(out[name].decision,'DISCARD');
  assert.equal(out.next.decision,'FULL_PATH_REQUIRED');
});
test('49B-2B timeout and clock rollback invalidate the active round without retry', async ()=>{
  const out=await cycleScenario(({c,create,configure,seed,doc,fakeTransport,fixtures,setNow,send})=>{
    configure();seed();
    const d=c.start();
    send(c,d.request);
    setNow(149);
    const waiting=c.expire();
    setNow(150);
    const expired=c.expire();
    const late=c.receive(d.request,fakeTransport(d.request,fixtures.doc));
    const next=c.start();
    const other=create();configure(other);seed(other);
    const p=doc(other);
    send(other,p.request);
    setNow(200);
    const partialTimeout=other.receive(p.request,fakeTransport(p.request,fixtures.partial));
    setNow(199);
    const backwards=other.start();
    return {waiting,expired,late,next,partialTimeout,backwards};
  });
  assert.equal(out.waiting.decision,'PENDING');
  assert.equal(out.expired.reason,'TIMEOUT');
  assert.equal(out.late.decision,'DISCARD');
  assert.equal(out.next.decision,'FULL_PATH_REQUIRED');
  assert.equal(out.partialTimeout.reason,'TIMEOUT');
  assert.equal(out.backwards.reason,'CLOCK_INVALID');
});
test('49B-2B current limits latch across settings; only acknowledged site deadline permits full path', async ()=>{
  const out=await cycleScenario(({c,configure,seed,doc,fakeTransport,fixtures,setNow,setLimited,send})=>{
    configure();seed();
    const d=c.start();
    send(c,d.request);
    const limited=c.receive(d.request,{status:429,retryAfter:'120'});
    const held=c.start();
    configure();
    const heldAgain=c.start();
    const bad=c.setCooldownDeadline({...limited},200);
    const ack=c.setCooldownDeadline(limited,300);
    const duplicateAck=c.setCooldownDeadline(limited,200);
    setNow(299);const before=c.start();
    setNow(300);setLimited(true);const external=c.start();
    setLimited(false);const resumed=c.start();
    return {limited,held,heldAgain,bad,ack,duplicateAck,before,external,resumed};
  });
  assert.equal(out.limited.decision,'BACKOFF');
  assert.equal(out.limited.httpStatus,429);
  assert.equal(out.limited.retryAfter,'120');
  for (const name of ['held','heldAgain','before','external']) assert.equal(out[name].decision,'DEFER');
  assert.equal(out.bad,false);
  assert.equal(out.ack,true);
  assert.equal(out.duplicateAck,false);
  assert.equal(out.resumed.decision,'FULL_PATH_REQUIRED');
});
test('49B-2B partial restrictions precede invalid envelopes; other bad envelopes fail closed', async ()=>{
  const out=await cycleScenario(({c,create,configure,seed,doc,fakeTransport,fixtures,send})=>{
    configure();seed();
    const p=doc();
    send(c,p.request);
    const limited=c.receive(p.request,{status:403,retryAfter:'300'});
    const held=c.start();
    const failures=[];
    for (const override of [{sent:null},{redirected:true},{url:'https://example.com/'},
      {status:500},{body:''},{body:'한'.repeat(700000)}]) {
      const m=create();configure(m);seed(m);
      const d=m.start();
      send(m,d.request);
      failures.push(m.receive(d.request,fakeTransport(d.request,fixtures.doc,override)));
    }
    const m=create();configure(m);seed(m);
    const next=doc(m);
    send(m,next.request);
    const mismatched=m.receive(next.request,fakeTransport(next.request,fixtures.partial,
      {sent:{method:'POST',url:next.request.url,referer:next.request.referer,
        body:next.request.body+'&selected_require_options=changed'}}));
    return {limited,held,failures,mismatched};
  });
  assert.equal(out.limited.httpStatus,403);
  assert.equal(out.held.decision,'DEFER');
  assert.ok(out.failures.every(x=>x.decision==='FALLBACK'));
  assert.equal(out.mismatched.reason,'TRANSPORT_IDENTITY');
});
test('49B-2B closed and pending never issue partial plans; multi-group falls back and default needs POST', async ()=>{
  const out=await cycleScenario(({c,create,configure,seed,doc,fixtures,fakeTransport,target,send})=>{
    configure();seed();
    const closed=doc(c,fixtures.closed);
    seed();
    const pending=doc(c,fixtures.pending);
    seed();
    const multi=doc(c,fixtures.multi);
    const m=create();configure(m,{...target,selectedIds:['default']});
    seed(m,{ok:true,pageUrl:fixtures.url,options:[{id:'default',optionName1:'기본 상품',
      optionName2:null,optionName3:null,stockQuantity:null,available:true}]},fixtures.defaultFull);
    const p=doc(m,fixtures.defaultDoc);
    send(m,p.request);
    const zero=m.receive(p.request,fakeTransport(p.request,fixtures.defaultPartial));
    return {closed,pending,multi,p,zero};
  });
  assert.deepEqual(out.closed,{decision:'STATE_ONLY',productStatus:'CLOSED'});
  assert.deepEqual(out.pending,{decision:'STATE_ONLY',productStatus:'PENDING'});
  assert.equal(out.multi.reason,'MULTI_GROUP');
  assert.equal(out.p.request.method,'POST');
  assert.equal(out.zero.decision,'CANDIDATE_ONLY');
  assert.deepEqual(out.zero.options.map(o=>[o.id,o.available,o.stockQuantity]),[['default',true,null]]);
});


// Independent QA regressions: actual Chromium selectors and decoded JSON keys.
test('49B-2 hardening rejects escaped duplicate metadata and partial fields',async()=>{
  const ambiguous=document49B({require_option_count:2}).replace('"require_option_count":2',
    '"require_option_count":2,"require_option_coun\\u0074":0');
  assert.equal((await inspect49B(input49B(ambiguous))).reason,'DOCUMENT_METADATA');
  const partial=partial49B(partialWrap(row('A',true,1)));
  partial.json=partial.json.replace('"msg":"SUCCESS"','"msg":"FAIL","m\\u0073g":"SUCCESS"');
  assert.equal((await inspect49B(input49B(document49B(),{partialResponse:partial}))).reason,'PARTIAL_METADATA');
  const zero=partial49B('<div class="quantity"></div>');
  zero.json=zero.json.replace('"msg":"SUCCESS"','"msg":"FAIL","m\\u0073g":"SUCCESS"');
  assert.equal((await inspect49B(input49B(document49B({require_option_count:0}),{partialResponse:zero}))).reason,'PARTIAL_METADATA');
});
test('49B-2 hardening rejects required options outside the declared root',async()=>{
  const html=partialWrap(row('A',true,1))+'<div class="_form_select_wrap">'+row('B',true,2)+'</div>';
  const input=candidateInput(document49B(),partial49B(html));
  const ref=await parse(partialWrap(row('A',true,1)));
  const actual=await inspectCandidate(input,candidateContext(ref,['imweb:A'],6));
  assert.equal(actual.reason,'PARTIAL_OPTION_SCOPE');
});
test('49B-2 hardening allows only observed product route shapes for lightweight plans',async()=>{
  const out=await cycleScenario(({c,configure,target})=>{
    const invalid=['https://www.swagkey.kr/shop/load_option.cm?idx=1228',
      'https://www.swagkey.kr/?idx=1228','https://www.swagkey.kr/shop_view/1281?idx=1228'];
    const denied=invalid.map(productUrl=>[configure(c,{...target,productUrl}),c.start()]);
    const allowed=['https://www.swagkey.kr/227/?idx=1228','https://www.swagkey.kr/shop_view/1228',
      'https://www.swagkey.kr/shop_view/?idx=1228'];
    return {denied,allowed:allowed.map(productUrl=>configure(c,{...target,productUrl}))};
  });
  for (const [config,start] of out.denied) {
    assert.equal(config.reason,'INVALID_TARGET');assert.equal(start.reason,'NO_TARGET');
  }
  assert.ok(out.allowed.every(x=>x.decision==='CONFIGURED'));
});
test('49B-2 hardening dispatched late limits survive timeout, cancel, generation and clock failure exactly once',async()=>{
  const out=await cycleScenario(({create,configure,seed,send,setNow,target})=>{
    const cases=[];
    for (const mode of ['timeout','cancel','generation','clock','full']) {
      setNow(100);
      const m=create();configure(m);
      if(mode!=='full') seed(m);
      const t=m.start().request;send(m,t);
      if(mode==='timeout'){setNow(150);m.expire();}
      if(mode==='cancel'||mode==='full')m.cancel();
      if(mode==='generation')configure(m,{...target,selectedIds:['imweb:B']});
      if(mode==='clock')setNow(99);
      const drained=mode==='clock'?null:m.start();
      const late=mode==='full'?m.completeFull(t,{checkSerial:t.cycleId,pageUrl:t.url,error:'RATE_LIMITED',status:403}):
        m.receive(t,{status:429,retryAfter:'120'});
      const duplicate=m.receive(t,{status:429,retryAfter:'120'});
      setNow(160);
      cases.push({mode,drained,late,duplicate,next:m.start()});
    }
    return cases;
  });
  for(const v of out){
    if(v.drained)assert.equal(v.drained.reason,'TRANSPORT_DRAIN',v.mode);
    assert.equal(v.late.decision,'BACKOFF',v.mode);
    assert.equal(v.duplicate.decision,'DISCARD',v.mode);
    assert.equal(v.next.decision,'DEFER',v.mode);
  }
});
test('49B-2 hardening plans alone never count as sent; drain requires exact termination',async()=>{
  const out=await cycleScenario(({c,configure,seed,send,setNow,fixtures,fakeTransport})=>{
    configure();seed();
    const plan=c.start().request;
    const unissued=c.receive(plan,{status:429});
    const copied=c.markSent({...plan});
    send(c,plan);
    const repeat=c.markSent(plan);
    c.cancel();
    const waiting=c.start();
    const fake=c.confirmTerminated({...plan});
    const stillWaiting=c.start();
    const done=c.confirmTerminated(plan);
    const replay=c.receive(plan,{status:429});
    const next=c.start();
    return {unissued,copied,repeat,waiting,fake,stillWaiting,done,replay,next};
  });
  for(const k of ['unissued','replay'])assert.equal(out[k].decision,'DISCARD');
  for(const k of ['copied','repeat','fake'])assert.equal(out[k],false);
  for(const k of ['waiting','stillWaiting'])assert.equal(out[k].reason,'TRANSPORT_DRAIN');
  assert.equal(out.done,true);
  assert.equal(out.next.decision,'FULL_PATH_REQUIRED');
});
test('49B-2 hardening timeout at start and at POST dispatch does not issue replacement work',async()=>{
  const out=await cycleScenario(({c,create,configure,seed,doc,send,setNow,fixtures,fakeTransport})=>{
    configure();seed();
    const plan=c.start().request;send(c,plan);
    setNow(150);
    const expired=c.start(), drained=c.start();
    c.confirmTerminated(plan);
    const next=c.start();
    const m=create({baselineTtlMs:100,timeoutMs:50});setNow(100);configure(m);seed(m);
    setNow(199);
    const p=doc(m);
    setNow(200);
    const rejected=m.markSent(p.request);
    return {expired,drained,next,rejected,after:m.start()};
  });
  assert.equal(out.expired.reason,'TIMEOUT');
  assert.equal(out.drained.reason,'TRANSPORT_DRAIN');
  assert.equal(out.next.decision,'FULL_PATH_REQUIRED');
  assert.equal(out.rejected,false);
  assert.equal(out.after.decision,'FULL_PATH_REQUIRED');
});
test('49B-2 hardening full reference requires separate full DOM proof, not shape or source',async()=>{
  const out=await cycleScenario(({c,create,configure,seed,fixtures,target})=>{
    configure();
    const missing=seed(c,fixtures.full,null);
    const selectedOnly=seed(c,{...fixtures.full,options:[fixtures.full.options[0]]});
    const changed=seed(c,{...fixtures.full,options:fixtures.full.options.map((o,i)=>i===0?{...o,stockQuantity:1}:o)});
    const good=seed();
    const m=create();configure(m,{...target,selectedIds:['default']});
    const arbitraryDefault=seed(m,fixtures.defaultFull,null);
    const defaultGood=seed(m,fixtures.defaultFull,fixtures.defaultFull);
    return {missing,selectedOnly,changed,good,arbitraryDefault,defaultGood};
  });
  assert.equal(out.missing.reason,'FULL_PROOF_REQUIRED');
  assert.equal(out.selectedOnly.reason,'FULL_PROOF_MISMATCH');
  assert.equal(out.changed.reason,'FULL_PROOF_MISMATCH');
  assert.equal(out.arbitraryDefault.reason,'FULL_PROOF_REQUIRED');
  assert.equal(out.good.decision,'BASELINE_READY');
  assert.equal(out.defaultGood.decision,'BASELINE_READY');
});
test('49B-2 hardening two-step baseline expiry and current restriction precedence',async()=>{
  const out=await cycleScenario(({create,configure,seed,doc,send,setNow,fixtures,fakeTransport})=>{
    const m=create({baselineTtlMs:100,maxCandidates:4});configure(m);seed(m);
    setNow(199);const p=doc(m);send(m,p.request);
    setNow(200);const expired=m.receive(p.request,fakeTransport(p.request,fixtures.partial));
    setNow(100);const z=create({baselineTtlMs:100});configure(z);seed(z);
    setNow(199);const next=doc(z);send(z,next.request);
    setNow(200);const limited=z.receive(next.request,{status:403});
    return {expired,limited};
  });
  assert.equal(out.expired.reason,'REFERENCE_EXPIRED');
  assert.equal(out.limited.decision,'BACKOFF');
});

test('49B-2 hardening separates full DOM delivery row from partial response admission',async()=>{
  const html=wrap(row('A',true,1));
  const full=await parse(html);
  assert.deepEqual(full.options.map(o=>o.id),['imweb:A']);
  const uncertain=await inspect49B(input49B(document49B(),{partialResponse:partial49B(html)}));
  assert.equal(uncertain.reason,'PARTIAL_OPTION_SCOPE');
  const valid=await inspect49B(input49B(document49B(),{partialResponse:partial49B(partialWrap(row('A',true,1)))}));
  assert.equal(valid.decision,'PARTIAL_CANDIDATE');
});


// 49B-2C-1: the actual composed adapter runs only with local fake ports.
const adapterScript = javaScript(readFileSync(new URL(
  '../android/restock-worker/app/src/main/java/com/techhun/keyboardalert/restock/SwagkeyShadowAdapterScript.java',
  import.meta.url),'utf8')).replace('/* CYCLE_CONTRACT */',cycleScript)
  .replace('/* ADAPTER_CLASSIFIER */',lightweightScript)
  .replace('/* ADAPTER_CANDIDATE */',candidateScript)
  .replace('/* ADAPTER_FULL_PARSER */',script);
async function adapterScenario(run, extraFixtures = {}) {
  const page=await browser.newPage();
  try {
    let network=0;
    await page.route('**/*',r=>{network++;return r.abort();});
    const html=document49B(), fullRows=row('A',true,2)+row('B',false,null);
    const rendered=html.replace('<div id="prod_options"></div>',partialWrap(fullRows));
    const fullJson=partial49B(partialWrap(fullRows)).json;
    const single=partialWrap(row('A',true,2));
    const singleRendered=html.replace('<div id="prod_options"></div>',single);
    const singleJson=partial49B(single).json;
    const differentRaw=html.replace('<div id="prod_options"></div>',partialWrap(row('A',true,3)+row('B',false,null)));
    const zeroHtml=document49B({require_option_count:0});
    const zeroSold=document49B({require_option_count:0,is_soldout:true},'<button disabled>품절된 상품입니다</button>');
    const zeroJson=partial49B('<div class="quantity"><input type="number"></div>').json;
    const out=await page.evaluate(({code,fn,fixtures})=>{
      let mono=100,wall=100000,target={enabled:true,siteType:'swagkey_imweb',
        productId:'swagkey-1228',revision:'1',productUrl:fixtures.url,selectedIds:['imweb:A']};
      let until=0,extendThrows=false,synchronous=false,lease=null;
      let invalidUntil,afterPersist=null,onClaim=null;
      const siteCooldown={monotonicUntil:0};
      const launched=[],limits=[],store={availability:{'imweb:A':false},lastProductStatus:'OUTOFSTOCK'},
        alerts=[],naverUntil=0;
      const endpoint=new URL(fixtures.url).origin+'/shop/load_option.cm';
      const partial=()=>({status:200,url:endpoint,redirected:false,body:fixtures.fullJson,
        sent:{method:'POST',url:endpoint,referer:fixtures.url,
          body:'type=prod&prod_idx=1228&selected_require_options=&__=2026-12-02+08%3A00%3A00'}});
      const full=()=>({kind:'RESPONSE',status:200,url:fixtures.url,redirected:false,
        documentSent:{method:'GET',url:fixtures.url,referer:null,body:null},documentHtml:fixtures.html,
        renderedHtml:fixtures.rendered,initialPartial:partial()});
      const response=(request,body,extra={})=>({kind:'RESPONSE',status:200,url:request.url,
        redirected:false,body,sent:{method:request.method,url:request.url,
          referer:request.referer,body:request.body},...extra});
      const create=()=> (0,eval)(code)({monotonicNow:()=>mono,wallNow:()=>wall,
        baselineTtlMs:1000,timeoutMs:50,maxCandidates:2,readTarget:()=>target,siteCooldown,
        remainingSwagkeyRateLimitMillis:()=>Math.max(0,until-wall),
        extendSwagkeyRateLimit:(status,retryAfter)=>{
          limits.push({status,retryAfter});if(extendThrows)throw Error('persistence');
          if (invalidUntil !== undefined) return invalidUntil;
          until=Math.max(until,wall+300);afterPersist?.();return until; // fake existing policy, not production timing
        },
        claimSwagkeyDispatch:token=>{
          if(lease)return false;lease=token;onClaim?.(token);return true;
        },
        releaseSwagkeyDispatch:token=>{
          if(lease!==token)return false;lease=null;return true;
        },
        launch:(request,done)=>{
          if(lease!==request)throw Error('missing site lease');
          const entry={request,done,cancelled:0};
          launched.push(entry);
          if(synchronous)done(request.kind==='FULL'?full():response(request,
            request.kind==='DOCUMENT'?fixtures.html:fixtures.changedJson));
          return {cancel:()=>{entry.cancelled++;}};
        }});
      const adapter=create();
      const current=()=>launched.at(-1);
      const deliver=(record,entry=current())=>entry.done(record);
      const seed=(a=adapter)=>{a.start();deliver(full());return a.status();};
      const doc=(a=adapter)=>{a.start();const e=current();deliver(response(e.request,fixtures.html),e);return current();};
      const snapshot=()=>({store:structuredClone(store),alerts:[...alerts],naverUntil,
        limits:structuredClone(limits),count:launched.length,leased:lease!==null});
      return (0,eval)('('+fn+')')({adapter,create,current,deliver,seed,doc,full,response,partial,snapshot,fixtures,launched,
        change:v=>{target={...target,...v};},setMono:v=>{mono=v;},setWall:v=>{wall=v;},
        setUntil:v=>{until=v;},failPolicy:()=>{extendThrows=true;},sync:()=>{synchronous=true;},
        invalidPolicy:v=>{invalidUntil=v;},afterPersist:fn=>{afterPersist=fn;},onClaim:fn=>{onClaim=fn;}});
    },{code:adapterScript,fn:run.toString(),fixtures:{url,html,rendered,fullJson,zeroHtml,zeroSold,zeroJson,
      singleRendered,singleJson,differentRaw,...extraFixtures,
      changedJson:partial49B(partialWrap(row('A',true,1)+row('B',true,null))).json,
      closed:document49B({},'<p>판매 기간이 마감된 상품입니다</p>')}});
    assert.equal(network,0);
    assert.equal(await page.evaluate(()=>document.body.children.length),0);
    return out;
  }finally{await page.close();}
}
test('49B-2C-1 actual full parser and paired fixture seed baseline; changed stock is shadow only',async()=>{
  const o=await adapterScenario(({adapter,seed,doc,deliver,response,fixtures,snapshot})=>{
    const before=snapshot(), seeded=seed(), p=doc();
    deliver(response(p.request,fixtures.changedJson));
    return {before,seeded,shadow:adapter.status(),after:snapshot()};
  });
  assert.equal(o.seeded.decision,'BASELINE_READY',JSON.stringify(o.seeded));
  assert.deepEqual(o.shadow,{decision:'SHADOW_ONLY',parity:'ID_SET_ONLY',productStatus:'SALE',optionCount:2});
  assert.equal(o.after.count,3);
  assert.deepEqual(o.after.store,o.before.store);assert.deepEqual(o.after.alerts,[]);
});
test('49B-2C-1 full proof rejects missing capture, truncated DOM, wrong request and fabricated result',async()=>{
  const o=await adapterScenario(({adapter,create,full,deliver,current,fixtures})=>{
    const bad=[];
    for(const change of [{initialPartial:null},{renderedHtml:fixtures.rendered.replace(/<div class="dropdown-item"><div class="tabled" onclick="return false;"[\s\S]*?<\/a><\/div><\/div><\/div>/,'')},
      {initialPartial:{...full().initialPartial,sent:{...full().initialPartial.sent,referer:'https://example.com/'}}},
      {renderedHtml:null,options:[{id:'imweb:A',available:true}]},{documentSent:null},
      {renderedHtml:fixtures.rendered.replace('</body>','<div class="_requireOption">Other</div></body>')}]){
      const a=create();a.start();deliver({...full(),...change});bad.push(a.status());
    }
    return bad;
  });
  assert.ok(o.every(x=>x.decision==='FALLBACK'));
});
test('49B-2C-1 cancellation waits for terminal; late limits persist once and do not mutate new target',async()=>{
  const o=await adapterScenario(({adapter,seed,doc,deliver,change,snapshot,launched})=>{
    seed();const p=doc();change({revision:'2',selectedIds:['imweb:B']});
    const drained=adapter.start(), cancelled=p.cancelled;
    deliver({kind:'RESPONSE',status:429,retryAfter:'120'},p);
    const limit=adapter.status();deliver({kind:'RESPONSE',status:429,retryAfter:'120'},p);
    return {drained,cancelled,limit,next:adapter.start(),after:snapshot()};
  });
  assert.equal(o.drained.reason,'TRANSPORT_DRAIN');
  assert.equal(o.cancelled,1);assert.equal(o.limit.decision,'BACKOFF');
  assert.equal(o.next.reason,'SITE_COOLDOWN');
  assert.deepEqual(o.after.limits,[{status:429,retryAfter:'120'}]);assert.equal(o.after.count,3);
  assert.deepEqual(o.after.store,{availability:{'imweb:A':false},lastProductStatus:'OUTOFSTOCK'});
  assert.deepEqual(o.after.alerts,[]);assert.equal(o.after.naverUntil,0);
});
test('49B-2C-1 timeout requests cancel, does not dispatch until physical stop callback',async()=>{
  const o=await adapterScenario(({adapter,seed,doc,deliver,setMono,snapshot})=>{
    seed();const p=doc();setMono(150);
    const timeout=adapter.start(), wait=adapter.start();
    const count=snapshot().count;
    deliver({kind:'STOPPED'},p);
    const restarted=adapter.start();
    return {timeout,wait,count,restarted,cancelled:p.cancelled,after:snapshot().count};
  });
  assert.equal(o.timeout.reason,'TIMEOUT');assert.equal(o.wait.reason,'TRANSPORT_DRAIN');
  assert.equal(o.count,3);assert.equal(o.cancelled,1);
  assert.equal(o.restarted.reason,'FULL');assert.equal(o.after,4);
});
test('49B-2C-1 persistent cooldown is reread after adapter recreation and monotonic deadline survives wall jump',async()=>{
  const o=await adapterScenario(({adapter,create,seed,doc,deliver,setWall,setMono,snapshot})=>{
    seed();const p=doc();deliver({kind:'RESPONSE',status:403,retryAfter:'1'},p);
    const other=create(), persisted=other.start();
    setWall(101000);const early=adapter.start();
    setMono(400);const resumed=adapter.start();
    return {persisted,early,resumed,after:snapshot()};
  });
  assert.equal(o.persisted.reason,'SITE_COOLDOWN');assert.equal(o.early.reason,'SITE_COOLDOWN');
  assert.equal(o.resumed.reason,'FULL');assert.equal(o.after.limits.length,1);
});
test('49B-2C-1 policy failure blocks without double persistence; SmartStore is never dispatched',async()=>{
  const o=await adapterScenario(({adapter,seed,doc,deliver,failPolicy,change,snapshot})=>{
    seed();const p=doc();failPolicy();deliver({kind:'RESPONSE',status:429},p);
    const failed=adapter.status(), next=adapter.start();
    change({siteType:'naver_smartstore',productUrl:'https://smartstore.naver.com/x/products/1'});
    return {failed,next,other:adapter.start(),after:snapshot()};
  });
  assert.equal(o.failed.policyFault,true);assert.equal(o.next.reason,'SITE_COOLDOWN');
  assert.equal(o.other.reason,'NO_TARGET');assert.equal(o.after.limits.length,1);assert.equal(o.after.count,3);
});
test('49B-2C-1 closed state and synchronous transport never write inventory or reenter launch',async()=>{
  const o=await adapterScenario(({adapter,seed,doc,deliver,response,fixtures,snapshot,sync,create,current})=>{
    seed();adapter.start();const d=current();deliver(response(d.request,fixtures.closed));
    const closed=adapter.status(), count=snapshot().count;
    sync();const a=create();const full=a.start(), shadow=a.start();
    return {closed,count,full,shadow,after:snapshot()};
  });
  assert.deepEqual(o.closed,{decision:'STATE_ONLY',productStatus:'CLOSED'});
  assert.equal(o.count,2);assert.equal(o.full.decision,'BASELINE_READY');
  assert.equal(o.shadow.decision,'SHADOW_ONLY');assert.equal(o.after.count,5);
  assert.deepEqual(o.after.alerts,[]);assert.deepEqual(o.after.store,{availability:{'imweb:A':false},lastProductStatus:'OUTOFSTOCK'});
});


test('49B-2C-1 shared site dispatch lease spans adapter recreation and persistence uncertainty',async()=>{
  const o=await adapterScenario(({adapter,create,seed,doc,deliver,snapshot,failPolicy})=>{
    seed();const p=doc();const other=create(), blocked=other.start();
    adapter.cancel();const still=other.start();
    deliver({kind:'STOPPED'},p);
    const resumed=other.start();
    deliver({kind:'RESPONSE',status:429}); // full path terminal restriction
    return {blocked,still,resumed,after:snapshot(),held:other.start()};
  });
  assert.equal(o.blocked.reason,'SITE_TRANSPORT_DRAIN');
  assert.equal(o.still.reason,'SITE_TRANSPORT_DRAIN');
  assert.equal(o.resumed.reason,'FULL');
  assert.equal(o.after.count,4);assert.equal(o.after.leased,false);
  assert.equal(o.held.reason,'SITE_COOLDOWN');
  const f=await adapterScenario(({adapter,create,seed,doc,deliver,failPolicy,snapshot})=>{
    seed();const p=doc();failPolicy();deliver({kind:'RESPONSE',status:403},p);
    return {other:create().start(),after:snapshot()};
  });
  assert.equal(f.other.reason,'SITE_TRANSPORT_DRAIN');
  assert.equal(f.after.leased,true);
  assert.equal(f.after.limits.length,1);
});
test('49B-2C-1 zero-group baseline uses original default parser and verified initial response',async()=>{
  const o=await adapterScenario(({adapter,change,full,deliver,fixtures,doc,current,response})=>{
    change({selectedIds:['default']});adapter.start();
    const f=full();const partial={...f.initialPartial,body:fixtures.zeroJson};
    deliver({...f,documentHtml:fixtures.zeroHtml,renderedHtml:fixtures.zeroHtml,initialPartial:partial});
    const seeded=adapter.status();
    adapter.start();const g=current();deliver(response(g.request,fixtures.zeroSold),g);
    const p=current();deliver(response(p.request,fixtures.zeroJson),p);
    return {seeded,shadow:adapter.status()};
  });
  assert.equal(o.seeded.decision,'BASELINE_READY',JSON.stringify(o.seeded));
  assert.deepEqual(o.shadow,{decision:'SHADOW_ONLY',parity:'ID_SET_ONLY',productStatus:'OUTOFSTOCK',optionCount:1});
});

test('49B-2C-1 F1 target changes during partial lease claim before dispatch',async()=>{
  const o=await adapterScenario(({adapter,seed,doc,change,onClaim,snapshot,launched})=>{
    seed();
    onClaim(token=>{if(token.kind==='PARTIAL')change({enabled:false,revision:'2'});});
    doc();
    return {kinds:launched.map(e=>e.request.kind),status:adapter.status(),after:snapshot()};
  });
  assert.deepEqual(o.kinds,['FULL','DOCUMENT']);
  assert.equal(o.status.reason,'TARGET_CHANGED');
  assert.equal(o.after.leased,false);
});
test('49B-2C-1 F2 nonfuture or unconfirmed policy acknowledgement quarantines lease',async()=>{
  for(const value of [0,100000,100300]){
    const o=await adapterScenario(({adapter,create,invalidPolicy,deliver,snapshot,fixtures})=>{
      adapter.start();invalidPolicy(fixtures.invalidUntil);deliver({kind:'RESPONSE',status:429,retryAfter:'120'});
      return {fault:adapter.status().policyFault,other:create().start(),after:snapshot()};
    },{invalidUntil:value});
    assert.equal(o.fault,true,String(value));
    assert.equal(o.other.decision,'DEFER');
    assert.equal(o.after.leased,true);
    assert.equal(o.after.count,1);
    assert.equal(o.after.limits.length,1);
  }
});
test('49B-2C-1 F3 wall jump between policy persistence and acknowledgement retains deadline',async()=>{
  const o=await adapterScenario(({adapter,create,deliver,setWall,setMono,afterPersist,snapshot})=>{
    adapter.start();afterPersist(()=>setWall(1100000));
    deliver({kind:'RESPONSE',status:429,retryAfter:'120'});
    const receipt=adapter.start(), before=snapshot();
    setMono(101);const early=adapter.start(),other=create().start(),during=snapshot();
    setMono(400);const resumed=adapter.start();
    return {receipt,before,early,other,during,resumed,after:snapshot()};
  });
  for(const x of [o.receipt,o.early,o.other])assert.equal(x.decision,'DEFER');
  assert.equal(o.during.count,1);
  assert.equal(o.before.leased,false);
  assert.equal(o.resumed.decision,'IN_FLIGHT');
  assert.equal(o.after.count,2);
});
test('49B-2C-1 F4 shared monotonic cooldown survives adapter recreation and wall jump',async()=>{
  const o=await adapterScenario(({adapter,create,deliver,setWall,setMono,snapshot})=>{
    adapter.start();deliver({kind:'RESPONSE',status:429,retryAfter:'120'});
    const before=create().start();setWall(1100000);setMono(101);
    const old=adapter.start(),recreated=create().start(),during=snapshot();
    setMono(400);const resumed=create().start();
    return {before,old,recreated,during,resumed,after:snapshot()};
  });
  for(const x of [o.before,o.old,o.recreated])assert.equal(x.decision,'DEFER');
  assert.equal(o.during.count,1);
  assert.equal(o.resumed.decision,'IN_FLIGHT');
  assert.equal(o.after.count,2);
});
test('49B-2C-1 F5 raw positive option evidence cannot contradict paired snapshots',async()=>{
  const o=await adapterScenario(({create,full,deliver,fixtures,current})=>{
    const bad=full();bad.documentHtml=fixtures.rendered;bad.renderedHtml=fixtures.singleRendered;
    bad.initialPartial.body=fixtures.singleJson;
    const other=full();other.documentHtml=fixtures.differentRaw;
    const good=full();good.documentHtml=fixtures.rendered;
    return [bad,other,good,full()].map(f=>{
      const a=create();a.start();deliver(f);const result=a.status().decision;
      a.start();const next=current().request.kind;deliver({kind:'STOPPED'});
      return [result,next];
    });
  });
  assert.deepEqual(o,[['FALLBACK','FULL'],['FALLBACK','FULL'],['BASELINE_READY','DOCUMENT'],['BASELINE_READY','DOCUMENT']]);
});
test('49B-2C-1 F6 full initial request attestation rejects body, referer and unknown fields',async()=>{
  const o=await adapterScenario(({create,full,deliver,current})=>{
    const mutations=[
      f=>{f.documentSent.body='synthetic=value';},
      f=>{delete f.documentSent.body;},
      f=>{f.documentSent.referer='https://example.invalid/';},
      f=>{f.initialPartial.sent.body+='&selectedRequireOptions=abc';},
      f=>{f.initialPartial.sent.body+='&prod_idx=1228';}
    ];
    return mutations.map(mutate=>{
      const a=create(),f=full();mutate(f);a.start();deliver(f);
      const result=a.status().decision;a.start();const next=current().request.kind;deliver({kind:'STOPPED'});
      return [result,next];
    });
  });
  assert.ok(o.every(x=>x[0]==='FALLBACK' && x[1]==='FULL'),JSON.stringify(o));
});
