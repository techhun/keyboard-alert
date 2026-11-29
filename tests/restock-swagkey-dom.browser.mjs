import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { chromium } from 'playwright';

const source = readFileSync(new URL(
  '../android/restock-worker/app/src/main/java/com/techhun/keyboardalert/restock/SwagkeyScript.java',
  import.meta.url), 'utf8');
const script = source.split('static final String SCRIPT = """')[1]
  .split('""";')[0].replaceAll('\\\\', '\\');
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
async function parse(html, productUrl = url) {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === productUrl
      ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': "default-src 'none'; base-uri 'none'; form-action 'none'" }, body: html })
      : route.abort());
    await page.goto(productUrl);
    return await page.evaluate(code => {
      let value;
      window.RestockBridge = { onResult: json => { value = JSON.parse(json); } };
      (0, eval)(code);
      return value;
    }, script);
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
