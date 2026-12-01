package com.techhun.keyboardalert.restock;

final class SwagkeyScript {
    private SwagkeyScript() {}

    static final String SCRIPT = """
        (() => {
          const send = (value) => window.RestockBridge.onResult(JSON.stringify({ ...value,
            checkSerial: window.__RESTOCK_SWAGKEY_CHECK_SERIAL__ }));
          try {
            const host = (location.hostname || '').toLowerCase();
            if (host !== 'swagkey.kr' && host !== 'www.swagkey.kr') {
              send({ ok: false, error: 'UNTRUSTED_HOST', pageUrl: location.href });
              return 'BLOCKED';
            }

            const textOf = (el) => String(
              el?.innerText || el?.textContent || el?.value || el?.getAttribute?.('aria-label') || ''
            ).replace(/\\s+/g, ' ').trim();
            const cleanTitle = (value) => String(value || '')
              .replace(/\\s+/g, ' ')
              .replace(/\\s*[:|-]\\s*스웨그키\\s*공식\\s*온라인\\s*스토어\\s*$/i, '')
              .trim();
            const title =
              cleanTitle(document.querySelector('h1')?.innerText)
              || cleanTitle(document.querySelector('.shop-title')?.innerText)
              || cleanTitle(document.querySelector('meta[property="og:title"]')?.content)
              || cleanTitle(document.title)
              || 'SWAGKEY 상품';

            const parseRows = (rows, urlIdx) => {
              if (!/^\\d+$/.test(urlIdx) || rows.length === 0 || rows.length > 200) return null;
              const options = [];
              const seen = new Set();
              for (const row of rows) {
                const item = row.closest('.dropdown-item');
                if (!item) {
                  return null;
                }
                // Imweb V2 moves the click handler to an ancestor of the anchor
                // and the low-stock badge to a sibling inside the same row.
                // Do not inspect handlers belonging to neighboring options.
                const ancestry = [];
                for (let node = row; node; node = node.parentElement) {
                  ancestry.push(node);
                  if (node === item) break;
                }
                const label = textOf(row.querySelector('.margin-bottom-lg')
                  || row.querySelector('.option_name')
                  || row.querySelector('span:not(.low-stock-nudge-option):not(.no-margin)'));
                const raw = textOf(item);
                const handlers = ancestry.map(node => node.getAttribute('onclick') || '');
                const soldOut = /\\(품절\\)|품절|sold\\s*out/i.test(raw)
                  || handlers.some(handler => /return\\s+false\\s*;?/.test(handler))
                  || ancestry.some(node => node.getAttribute('aria-disabled') === 'true'
                    || node.hasAttribute('disabled') || node.classList?.contains('opacity-40'))
                  || !!item.querySelector('.opacity-40');
                const calls = handlers.map(handler => handler.match(
                  /SITE_SHOP_DETAIL\\.selectRequireOption\\(\\s*['"]prod['"]\\s*,\\s*(\\d+)\\s*,/
                )).filter(Boolean);
                const selectable = calls.length > 0 && calls.every(call => call[1] === urlIdx);
                const id = 'imweb:' + label.normalize('NFKC');
                if (!label || /^[\\d,]+\\s*원$/.test(label)
                  || /\\d+\\s*개\\s*남았어요/.test(label) || seen.has(id)
                  || (calls.length > 0 && !selectable) || (!soldOut && !selectable)) {
                  return null;
                }
                seen.add(id);

                const badge = textOf(item.querySelector('.low-stock-nudge-option'));
                const match = badge.match(/([\\d,]+)\\s*개\\s*남았어요/);
                const quantity = soldOut ? 0 : (match ? Number(match[1].replace(/,/g, '')) : null);
                const available = !soldOut && selectable && (quantity === null || quantity > 0);
                options.push({
                  id,
                  optionName1: label,
                  optionName2: null,
                  optionName3: null,
                  stockQuantity: quantity,
                  available
                });
              }

              return options;
            };
            const capture = window.__RESTOCK_SWAGKEY_CAPTURE__;
            const urlIdx = new URLSearchParams(location.search || '').get('idx')
              || (location.pathname.match(/\\/shop_view\\/(\\d+)/) || [])[1] || '';
            if (capture && capture.pageUrl === location.href && capture.idx === urlIdx
                && capture.state === 'LIMITED' && [429, 403].includes(capture.status)) {
              send({ ok: false, error: 'RATE_LIMITED', status: capture.status,
                retryAfter: capture.retryAfter, pageUrl: location.href });
              return 'RATE_LIMITED';
            }
            const productClosed = () => /품절된\\s*상품입니다|판매\\s*기간이\\s*마감된\\s*상품입니다/.test(textOf(document.body));
            const compareCapture = (options, urlIdx) => {
              const shadow = { state: 'NO_CAPTURE' };
              try {
                if (!capture || capture.pageUrl !== location.href || capture.idx !== urlIdx) return shadow;
                shadow.state = String(capture.state || 'UNVERIFIED');
                shadow.status = Number(capture.status || 0);
                shadow.ms = Number(capture.ms || 0);
                shadow.bytes = Number(capture.bytes || 0);
                if (capture.state !== 'CAPTURED') return shadow;
                // Template contents are inert and never inserted into the live page.
                const template = document.createElement('template');
                template.innerHTML = capture.html;
                const roots = template.content.querySelectorAll('#prod_options');
                if (roots.length > 1) { shadow.state = 'UNVERIFIED'; return shadow; }
                const root = roots[0] || template.content;
                const partial = parseRows([...root.querySelectorAll('._form_select_wrap .dropdown-item a._requireOption')], urlIdx);
                if (!partial) { shadow.state = 'UNVERIFIED'; return shadow; }
                const snapshot = list => JSON.stringify(list.slice().sort((a,b) => a.id.localeCompare(b.id)));
                shadow.rows = partial.length;
                shadow.state = snapshot(partial) === snapshot(options) ? 'MATCH' : 'MISMATCH';
              } catch (_) { shadow.state = 'UNVERIFIED'; }
              return shadow;
            };

            // Imweb exposes real option combinations under the PRODUCT option
            // block. Never mix these with the adjacent delivery-payment dropdown.
            const root = document.querySelector('#prod_options');
            const rows = [...document.querySelectorAll(
              '#prod_options ._form_select_wrap .dropdown-item a._requireOption'
            )];
            if (rows.length > 0) {
              // Product option pages can have unavailable combinations which do
              // not include a server option ID. A stable label-derived ID keeps
              // selections unchanged when a sold-out option becomes available.

              if (!/^\\d+$/.test(urlIdx) || rows.length > 200) {
                send({ ok: false, error: 'SWAGKEY_OPTION_DATA_UNVERIFIED', title,
                  pageUrl: location.href });
                return 'UNVERIFIED';
              }

              const options = parseRows(rows, urlIdx);
              if (!options) {
                send({ ok: false, error: 'SWAGKEY_OPTION_DATA_UNVERIFIED', title, pageUrl: location.href });
                return 'UNVERIFIED';
              }
              // A product-level sale closure can coexist with selectable option
              // markup. Preserve the last snapshot until the sale state is verified.
              if (typeof window.__RESTOCK_SWAGKEY_CHECK_SERIAL__ === 'number'
                  && productClosed() && options.some(option => option.available)) {
                send({ ok: false, error: 'SWAGKEY_PRODUCT_UNAVAILABLE_UNVERIFIED', title, pageUrl: location.href });
                return 'UNVERIFIED';
              }
              const shadow = compareCapture(options, urlIdx);
              send({ ok: true, title, pageUrl: location.href,
                source: 'SWAGKEY_DOM', options, shadow });
              return 'OPTIONS';
            }

            // The page also calls load_option.cm for genuine no-option products.
            // A completed successful response with zero option markers in BOTH
            // the live root and the captured fragment is not a pending request.
            // Require a real purchase/sold-out control below before allowing
            // the default option; never infer stock from the captured fragment.
            const optionMarkers = '.option_title, ._requireOption, .option_require, [onclick*="selectRequireOption"]';
            const matchingCapture = capture && capture.pageUrl === location.href && capture.idx === urlIdx;
            let verifiedEmptyCapture = false;
            if (matchingCapture && capture.state === 'CAPTURED' && capture.status === 200
                && root && !root.querySelector(optionMarkers)
                && typeof capture.html === 'string' && capture.html.trim()
                && capture.html.length <= 2000000) {
              const template = document.createElement('template');
              template.innerHTML = capture.html;
              const roots = template.content.querySelectorAll('#prod_options');
              verifiedEmptyCapture = roots.length <= 1
                && !template.content.querySelector(optionMarkers);
            }
            // A pending/invalid response or evidence of actual option groups
            // must still fail closed, including when the live root is missing.
            if ((root && root.querySelector(optionMarkers))
                || (matchingCapture && ['PENDING', 'CAPTURED', 'UNVERIFIED', 'LIMITED'].includes(capture.state)
                  && !verifiedEmptyCapture)) {
              send({ ok: false, error: 'STATE_UNKNOWN', title, pageUrl: location.href });
              return 'OPTIONS_PENDING';
            }

            // Preserve the existing behavior for genuine no-option products.
            const controls = [...document.querySelectorAll('button, a, input[type="button"], input[type="submit"]')];
            const soldOutControl = controls.find((el) => /품절|sold\\s*out/i.test(textOf(el)));
            const buyControl = controls.find((el) =>
              /구매하기|바로\\s*구매|buy\\s*now|장바구니|cart/i.test(textOf(el))
              && !el.disabled
              && el.getAttribute('aria-disabled') !== 'true'
            );
            const bodyText = textOf(document.body);
            const unavailableText = /품절된\\s*상품입니다|판매\\s*기간이\\s*마감된\\s*상품입니다|판매대기|sold\\s*out/i.test(bodyText);
            const genericSoldOutText = /품절|sold\\s*out/i.test(bodyText);

            let available = null;
            if (soldOutControl || unavailableText) available = false;
            else if (buyControl) available = true;
            else if (!verifiedEmptyCapture && !genericSoldOutText && document.querySelector('[data-product-code], [data-product-no], .shop_view')) available = true;

            if (available === null) {
              send({ ok: false, error: 'STATE_UNKNOWN', title, pageUrl: location.href });
              return 'UNKNOWN';
            }

            send({
              ok: true,
              pageUrl: location.href,
              title,
              stockQuantity: available ? null : 0,
              options: [{
                id: 'default',
                optionName1: '기본 상품',
                optionName2: null,
                optionName3: null,
                stockQuantity: available ? null : 0,
                available
              }]
            });
          } catch (error) {
            send({ ok: false, error: 'JS_ERROR', message: String(error), pageUrl: location.href });
          }
          return 'STARTED';
        })()
        """;
}
