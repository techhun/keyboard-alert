package com.techhun.keyboardalert.restock;

/**
 * 49B-2A offline admission contract. Not wired to WebView, HTTP, scheduler,
 * ProductStore or alerts. A candidate is never a production inventory result.
 */
final class SwagkeyCandidateScript {
    private SwagkeyCandidateScript() {}

    static final String SCRIPT = """
        ((input, context) => {
          const classify = /* LIGHTWEIGHT_CLASSIFIER */;
          /* SHARED_SWAGKEY_ROWS */
          const fallback = reason => ({ decision: 'FALLBACK', reason });
          const discard = reason => ({ decision: 'DISCARD', reason });
          const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
          const validCycle = n => Number.isSafeInteger(n) && n > 0;
          const bounded = s => typeof s === 'string' && s.length > 0 && s.length <= 2000000
            && new TextEncoder().encode(s).byteLength <= 2000000;
          const same = (a, b) => a === b;
          const indexOptions = (options, type) => {
            if (!Array.isArray(options) || options.length < 1 || options.length > 200) return null;
            const map = new Map();
            for (const o of options) {
              if (!o || typeof o.id !== 'string' || typeof o.optionName1 !== 'string'
                  || !o.optionName1.trim() || o.optionName2 !== null || o.optionName3 !== null
                  || typeof o.available !== 'boolean' || !own(o, 'stockQuantity')
                  || map.has(o.id)) return null;
              if (type === 'DEFAULT_CANDIDATE' ? (o.id !== 'default' || o.optionName1 !== '기본 상품')
                  : o.id !== 'imweb:' + o.optionName1.normalize('NFKC')) return null;
              const qty = o.stockQuantity;
              if (qty !== null && (!Number.isInteger(qty) || qty < 0 || qty > 2147483647)) return null;
              if (o.available ? qty === 0 : qty !== 0) return null;
              map.set(o.id, o);
            }
            return map;
          };
          try {
            // An inactive or outdated cycle cannot cause even a fallback.
            if (!context || context.active !== true || !validCycle(context.cycleId)
                || typeof context.productUrl !== 'string' || input?.productUrl !== context.productUrl)
              return discard('STALE_CONTEXT');
            const doc = input.documentResponse;
            const partial = input.partialResponse;
            if (!doc || doc.cycleId !== context.cycleId
                || (partial && partial.cycleId !== context.cycleId)) return discard('STALE_RESPONSE');
            // Check restrictions before classifier early returns (zero/multi/closed).
            // Only current, correctly addressed responses may influence cooldown.
            const u = new URL(context.productUrl);
            const idx = u.searchParams.get('idx') || (u.pathname.match(/^\\/shop_view\\/(\\d+)\\/?$/) || [])[1];
            if (u.protocol !== 'https:' || !['www.swagkey.kr','swagkey.kr'].includes(u.hostname)
                || u.username || u.password || u.port || u.hash || !/^[1-9]\\d*$/.test(idx || '')
                || u.searchParams.getAll('idx').length > 1 || doc.url !== u.href || doc.redirected !== false)
              return fallback('DOCUMENT_IDENTITY');
            const restricted = response => response && [429,403].includes(response.status);
            const backoff = response => ({ decision:'BACKOFF', httpStatus:response.status,
              retryAfter:typeof response.retryAfter === 'string' ? response.retryAfter.slice(0,128) : null });
            if (restricted(doc)) return backoff(doc);
            if (partial && (partial.url !== u.origin + '/shop/load_option.cm'
                || partial.redirected !== false || partial.productIdx !== idx
                || partial.referer !== u.href)) return fallback('PARTIAL_IDENTITY');
            if (restricted(partial)) return backoff(partial);
            // Evidence must come from the request envelope, not inferred from
            // a matching response hash or an option's product-bearing handler.
            if (doc.method !== 'GET') return fallback('DOCUMENT_METHOD');
            if (partial && (partial.method !== 'POST' || partial.requestType !== 'prod'
                || partial.selectedRequireOptions !== '')) return fallback('PARTIAL_REQUEST');
            const gate = classify(input);
            if (gate.decision === 'BACKOFF') return gate;
            if (gate.decision === 'FALLBACK') return fallback(gate.reason);
            if (gate.productIdx !== idx) return fallback('GATE_IDENTITY');
            if (gate.decision === 'STATE_ONLY_CANDIDATE') return { decision:'STATE_ONLY',
              productStatus:gate.productStatus };
            if (gate.decision === 'PARTIAL_REQUIRED') return fallback('PARTIAL_REQUIRED');
            if (!['DEFAULT_CANDIDATE','PARTIAL_CANDIDATE'].includes(gate.decision)
                || !['SALE','OUTOFSTOCK'].includes(gate.productStatus)) return fallback('GATE_STATE');
            // Even a zero-group candidate needs an observed completed initial
            // response in this isolated contract. No hash-only inventory shortcut.
            if (!partial || partial.status !== 200 || !bounded(partial.json)) return fallback('PARTIAL_REQUIRED');
            let payload;
            try { payload = JSON.parse(partial.json); } catch (_) { return fallback('PARTIAL_JSON'); }
            if (!payload || payload.msg !== 'SUCCESS' || payload.options_hash !== gate.optionHash
                || (own(payload,'prod_idx') && String(payload.prod_idx) !== idx)
                || !bounded(payload.option_html)) return fallback('PARTIAL_METADATA');
            const template = document.createElement('template');
            template.innerHTML = payload.option_html;
            const roots = template.content.querySelectorAll('#prod_options');
            if (roots.length > 1) return fallback('PARTIAL_ROOT');
            const root = roots[0] || template.content;
            let options;
            if (gate.decision === 'DEFAULT_CANDIDATE') {
              if (template.content.querySelector('.option_title, .option_require, ._requireOption, [onclick*="selectRequireOption"]'))
                return fallback('ZERO_GROUP_CONFLICT');
              const available = gate.productStatus === 'SALE';
              options = [{id:'default',optionName1:'기본 상품',optionName2:null,optionName3:null,
                available,stockQuantity:available ? null : 0}];
            } else {
              const rows = [...root.querySelectorAll('._form_select_wrap .dropdown-item a._requireOption')];
              options = parseRows(rows, idx);
              if (!options || options.length !== gate.rowCount) return fallback('ROW_PARSE');
            }
            const actual = indexOptions(options, gate.decision);
            if (!actual) return fallback('INVALID_OPTIONS');
            if (gate.productStatus === 'OUTOFSTOCK' && options.some(o => o.available))
              return fallback('SALE_STOCK_CONFLICT');
            const ref = context.reference;
            if (!ref || !validCycle(ref.cycleId) || ref.cycleId > context.cycleId
                || ref.result?.ok !== true || ref.result.pageUrl !== u.href
                || (gate.decision === 'PARTIAL_CANDIDATE' ? ref.result.source !== 'SWAGKEY_DOM' : ref.result.source !== undefined))
              return fallback('REFERENCE_REQUIRED');
            const expected = indexOptions(ref.result.options, gate.decision);
            if (!expected || expected.size !== actual.size
                || [...actual.keys()].some(id => !expected.has(id))) return fallback('OPTION_SET_MISMATCH');
            if (!Array.isArray(context.selectedIds) || context.selectedIds.length < 1
                || context.selectedIds.length > 200 || new Set(context.selectedIds).size !== context.selectedIds.length
                || context.selectedIds.some(id => typeof id !== 'string' || !actual.has(id)))
              return fallback('SELECTION_MISMATCH');
            // Same-round shadow compares the complete option snapshots. Older
            // full-path evidence proves only IDs/labels; stock may have changed.
            for (const [id,o] of actual) {
              const baseline = expected.get(id);
              if (!same(o.optionName1,baseline.optionName1)
                  || !same(o.optionName2,baseline.optionName2) || !same(o.optionName3,baseline.optionName3))
                return fallback('OPTION_LABEL_MISMATCH');
              if (ref.cycleId === context.cycleId
                  && (!same(o.available,baseline.available) || !same(o.stockQuantity,baseline.stockQuantity)))
                return fallback('SNAPSHOT_MISMATCH');
            }
            return { decision:'CANDIDATE_ONLY', productStatus:gate.productStatus,
              parity:ref.cycleId === context.cycleId ? 'SAME_CYCLE_MATCH' : 'ID_SET_ONLY',
              options, cycleId:context.cycleId, productIdx:idx };
          } catch (_) { return fallback('CONTRACT_ERROR'); }
        })
        """.replace("/* LIGHTWEIGHT_CLASSIFIER */", SwagkeyLightweightScript.SCRIPT)
            .replace("/* SHARED_SWAGKEY_ROWS */", SwagkeyOptionRows.SCRIPT);
}
