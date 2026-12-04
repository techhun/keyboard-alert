package com.techhun.keyboardalert.restock;

/** Offline 49B candidate: classify a document and gate its partial response.
 * Not installed in MonitorService or interactive lookup. No inventory writes. */
final class SwagkeyLightweightScript {
    private SwagkeyLightweightScript() {}

    static final String SCRIPT = """
        (input => {
          // Candidate only. No navigation, fetch, storage, alerts or live DOM mutation.
          const LIMIT = 2000000;
          const unknown = reason => ({ decision: 'FALLBACK', productStatus: 'UNKNOWN', reason });
          const limited = status => ({ decision: 'BACKOFF', productStatus: 'UNKNOWN', httpStatus: status });
          const bounded = text => typeof text === 'string' && text.length > 0
            && text.length <= LIMIT && new TextEncoder().encode(text).byteLength <= LIMIT;
          const productIdentity = value => {
            try {
              const u = new URL(value);
              if (u.protocol !== 'https:' || !['swagkey.kr', 'www.swagkey.kr'].includes(u.hostname)
                  || u.username || u.password || u.port || u.hash) return null;
              const query = u.searchParams.getAll('idx');
              const path = u.pathname.match(/^\\/shop_view\\/(\\d+)\\/?$/);
              if (!path && !/^\\/(?:[1-9]\\d*|shop_view)\\/?$/.test(u.pathname)) return null;
              if (query.length > 1 || (query.length && path && query[0] !== path[1])) return null;
              const idx = query[0] || path?.[1] || '';
              if (!/^[1-9]\\d*$/.test(idx)) return null;
              return { url: u.href, origin: u.origin, idx };
            } catch (_) { return null; }
          };
          const inert = html => {
            const t = document.createElement('template');
            t.innerHTML = html;
            return t.content;
          };
          const number = value => {
            if (typeof value === 'string' && !/^\\d+$/.test(value)) return null;
            if (typeof value !== 'string' && typeof value !== 'number') return null;
            const n = Number(value);
            return Number.isSafeInteger(n) && n >= 0 ? n : null;
          };
          const hash = value => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
          // Only accept a single strict JSON argument. Do not eval site JS. Unknown
          // object literal formats intentionally fall back until real fixtures prove them.
          // JSON.parse accepts repeated keys (including escaped spellings).
          // Scan complete JSON string tokens, decode property names, and reject
          // duplicates of protected keys even in nested objects.
          const protectedJson = (raw, required, optional = []) => {
            const data = JSON.parse(raw);
            if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
            const counts = new Map();
            const protectedKeys = new Set([...required,...optional]);
            for (const m of raw.matchAll(/"(?:\\\\.|[^"\\\\])*"\\s*(:)?/g)) {
              if (!m[1]) continue;
              const key = JSON.parse(m[0].slice(0,m[0].lastIndexOf(':')).trim());
              if (protectedKeys.has(key)) counts.set(key,(counts.get(key)||0)+1);
            }
            const own = key => Object.prototype.hasOwnProperty.call(data,key);
            if (required.some(key => !own(key) || counts.get(key) !== 1)
                || optional.some(key => (counts.get(key)||0) !== (own(key)?1:0))) return null;
            return data;
          };
          const metadata = doc => {
            const matches = [];
            for (const node of doc.querySelectorAll('script:not([src])')) {
              const script = node.textContent || '';
              const marker = /SITE_SHOP_DETAIL\\s*\\.\\s*initDetail\\s*\\(/g;
              for (const m of script.matchAll(marker)) {
                let i = m.index + m[0].length;
                while (/\\s/.test(script[i] || '') && i < script.length) i++;
                if (script[i] !== '{') return null;
                const start = i;
                let depth = 0, quote = false, escaped = false;
                for (; i < script.length; i++) {
                  const c = script[i];
                  if (quote) {
                    if (escaped) escaped = false;
                    else if (c === '\\\\') escaped = true;
                    else if (c === '"') quote = false;
                  } else if (c === '"') quote = true;
                  else if (c === '{') depth++;
                  else if (c === '}') {
                    if (--depth === 0) break;
                  }
                }
                if (depth !== 0 || !/^\\s*\\)/.test(script.slice(i+1))) return null;
                let data;
                try { data = protectedJson(script.slice(start,i+1),
                  ['prod_idx','require_option_count','is_soldout','options_hash','prod_edit_time']); }
                catch (_) { return null; }
                if (!data) return null;
                matches.push(data);
              }
            }
            return matches.length === 1 ? matches[0] : null;
          };
          const hidden = el => {
            for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
              if (n.hidden || n.getAttribute('aria-hidden') === 'true'
                  || /(?:display\\s*:\\s*none|visibility\\s*:\\s*hidden)/i.test(n.getAttribute('style') || '')
                  || n.matches('.hidden,.hide,.d-none,.sr-only')) return true;
            }
            return false;
          };
          const text = value => String(value || '').replace(/\\s+/g, ' ').trim();
          const purchase = scope => [...scope.querySelectorAll('button,a,input[type="button"],input[type="submit"]')]
            .some(el => !hidden(el) && !el.disabled && !el.hasAttribute('disabled')
              // Imweb retains mobile buy/cart anchors in sold-out wrappers.
              // A disabled ancestor is not evidence of a usable purchase action.
              && !el.closest('[disabled], [aria-disabled="true"], .disabled, .btn-soldout, .btn-soldout-before')
              && /^(구매하기|바로\\s*구매(?:하기)?|장바구니)$/.test(text(el.value || el.textContent)));
          const closed = /판매\\s*기간이\\s*마감된\\s*상품입니다/;
          const pending = /판매\\s*대기/;
          const soldout = /품절된\\s*상품입니다|^품절$|^sold\\s*out$/i;
          const optionMarkers = '.option_title, .option_require, ._requireOption, [onclick*="selectRequireOption"]';
          try {
            const expected = productIdentity(input?.productUrl);
            const response = input?.documentResponse;
            if (!expected || !response || !productIdentity(response.url)
                || productIdentity(response.url).url !== expected.url || response.redirected !== false) return unknown('DOCUMENT_IDENTITY');
            if (response.status === 429 || response.status === 403) return limited(response.status);
            if (response.status !== 200 || !bounded(response.html)) return unknown('DOCUMENT_RESPONSE');
            const doc = inert(response.html);
            const meta = metadata(doc);
            const groups = number(meta?.require_option_count);
            if (!meta || String(meta.prod_idx) !== expected.idx || groups === null || groups > 200
                || typeof meta.is_soldout !== 'boolean' || !hash(meta.options_hash)
                || !['number','string'].includes(typeof meta.prod_edit_time)
                || !String(meta.prod_edit_time).trim() || String(meta.prod_edit_time).length > 128) return unknown('DOCUMENT_METADATA');
            // Validate uniqueness before removing hidden nodes. Hidden duplicate
            // product forms/roots must not turn an ambiguous document into a match.
            if (doc.querySelectorAll('#prod_options').length !== 1) return unknown('DOCUMENT_OPTION_ROOT');
            if (doc.querySelectorAll('#prod_goods_form').length !== 1) return unknown('PURCHASE_SCOPE');
            // Never count script/style wording (present even on sale pages).
            for (const node of doc.querySelectorAll('script,style,noscript,template,iframe,object,embed')) node.remove();
            for (const node of [...doc.querySelectorAll('*')]) if (hidden(node)) node.remove();
            const roots = doc.querySelectorAll('#prod_options');
            if (roots.length !== 1) return unknown('DOCUMENT_OPTION_ROOT');
            const root = roots[0];
            // The six 2026-12-02 captures use this form. The body.shop_view
            // wrapper is lost during inert template parsing; never broaden to body.
            const scope = doc.querySelector('#prod_goods_form.goods_form');
            if (!scope || !scope.contains(root) || scope.querySelectorAll('#prod_options').length !== 1)
              return unknown('PURCHASE_SCOPE');
            const area = text(scope.textContent);
            const body = text(doc.textContent);
            const buy = purchase(scope);
            let state;
            if (closed.test(area)) state = 'CLOSED';
            else if (pending.test(area)) state = 'PENDING';
            else if (closed.test(body) || pending.test(body)) return unknown('SALE_TEXT_OUTSIDE_SCOPE');
            else if (meta.is_soldout) {
              if (buy) return unknown('SOLDOUT_CONFLICT');
              state = 'OUTOFSTOCK';
            } else {
              const negative = [...scope.querySelectorAll('button,a,p,span,div')].some(el => soldout.test(text(el.textContent)));
              if (!buy || negative) return unknown('SALE_UNVERIFIED');
              state = 'SALE';
            }
            const facts = { productStatus: state, productIdx: expected.idx, optionGroupCount: groups,
              optionHash: meta.options_hash, editTime: String(meta.prod_edit_time) };
            const fallback = reason => ({ ...facts, decision: 'FALLBACK', reason });
            if (groups >= 2) return fallback('MULTI_GROUP');
            // CLOSED/PENDING may display stale available options; keep the product
            // state distinct from option inventory. Never generate a stock snapshot.
            if (state === 'CLOSED' || state === 'PENDING') return { ...facts, decision: 'STATE_ONLY_CANDIDATE' };
            if (groups === 0 && doc.querySelector(optionMarkers)) return fallback('ZERO_GROUP_CONFLICT');
            const partial = input.partialResponse;
            if (!partial) return { ...facts, decision: groups === 0 ? 'DEFAULT_CANDIDATE' : 'PARTIAL_REQUIRED' };
            if (partial.url !== expected.origin + '/shop/load_option.cm' || partial.redirected !== false
                || partial.productIdx !== expected.idx || partial.referer !== expected.url) return fallback('PARTIAL_IDENTITY');
            if (partial.status === 429 || partial.status === 403) return limited(partial.status);
            if (partial.status !== 200 || !bounded(partial.json)) return fallback('PARTIAL_RESPONSE');
            let payload;
            try { payload = protectedJson(partial.json,['msg','options_hash','option_html'],['prod_idx']); }
            catch (_) { return fallback('PARTIAL_JSON'); }
            if (!payload || payload.msg !== 'SUCCESS' || payload.options_hash !== meta.options_hash
                || (Object.prototype.hasOwnProperty.call(payload, 'prod_idx') && String(payload.prod_idx) !== expected.idx)
                || !bounded(payload.option_html)) return fallback('PARTIAL_METADATA');
            const fragment = inert(payload.option_html);
            const partialRoots = fragment.querySelectorAll('#prod_options');
            if (partialRoots.length > 1) return fallback('PARTIAL_ROOT');
            const optionRoot = partialRoots[0] || fragment;
            if (groups === 0) {
              if (fragment.querySelector(optionMarkers)) return fallback('ZERO_GROUP_CONFLICT');
              return { ...facts, decision: 'DEFAULT_CANDIDATE' };
            }
            // Never ignore required markers or groups elsewhere in the returned fragment.
            if ([...fragment.querySelectorAll(optionMarkers)].some(el => !optionRoot.contains(el)))
              return fallback('PARTIAL_OPTION_SCOPE');
            const rows = [...optionRoot.querySelectorAll('._form_select_wrap .dropdown-item a._requireOption')];
            if (!rows.length || rows.length > 200 || rows.length !== fragment.querySelectorAll('._requireOption').length)
              return fallback('PARTIAL_ROWS');
            const rowGroups = new Set(rows.map(row => row.closest('._form_select_wrap')));
            if (rowGroups.size !== 1 || rowGroups.has(null)) return fallback('PARTIAL_GROUPS');
            let identityEvidence = false;
            for (const row of rows) {
              const item = row.closest('.dropdown-item');
              if (!item) return fallback('PARTIAL_ROWS');
              for (let node = row; node; node = node.parentElement) {
                const raw = node.getAttribute('onclick') || '';
                if (raw.includes('selectRequireOption')) {
                  const m = raw.match(/SITE_SHOP_DETAIL\\.selectRequireOption\\(\\s*['"]prod['"]\\s*,\\s*(\\d+)\\s*,/);
                  if (!m || m[1] !== expected.idx) return fallback('PARTIAL_ROW_IDENTITY');
                  identityEvidence = true;
                }
                if (node === item) break;
              }
            }
            // All-sold-out rows have no product-bearing handlers. Until a stronger
            // identity proof is established, keep those on the existing full path.
            if (!identityEvidence) return fallback('PARTIAL_IDENTITY_UNPROVEN');
            // This gate is NOT the option parser or an inventory result. The existing
            // SwagkeyScript row parser, known option-set/selection parity and Android
            // cycle guards still need to run before any candidate can be applied.
            return { ...facts, decision: 'PARTIAL_CANDIDATE', rowCount: rows.length };
          } catch (_) { return unknown('PARSER_ERROR'); }
        })
        """;
}
