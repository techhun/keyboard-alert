package com.techhun.keyboardalert.restock;

/** Shared row decoder: exact 49A ID, label, availability and quantity rules. */
final class SwagkeyOptionRows {
    private SwagkeyOptionRows() {}

    static final String SCRIPT = """
            const textOf = (el) => String(
              el?.innerText || el?.textContent || el?.value || el?.getAttribute?.('aria-label') || ''
            ).replace(/\\s+/g, ' ').trim();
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
        """;
}
