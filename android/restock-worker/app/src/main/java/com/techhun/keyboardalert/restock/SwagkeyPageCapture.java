package com.techhun.keyboardalert.restock;

import android.webkit.WebView;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.util.Arrays;
import java.util.HashSet;

final class SwagkeyPageCapture {
    private SwagkeyPageCapture() {}

    static final String SCRIPT = """
        (() => {
          if (window.top !== window || window.__RESTOCK_SWAGKEY_CAPTURE__) return;
          const host = location.hostname;
          if (location.protocol !== 'https:' || !['swagkey.kr','www.swagkey.kr'].includes(host)) return;
          const pageUrl = location.href;
          const idx = new URL(pageUrl).searchParams.get('idx') || (location.pathname.match(/\\/shop_view\\/(\\d+)/) || [])[1] || '';
          if (!/^\\d+$/.test(idx)) return;
          const limit = 2000000;
          const capture = window.__RESTOCK_SWAGKEY_CAPTURE__ = { pageUrl, idx, serial: 0, state: 'NO_CAPTURE' };
          const endpoint = value => {
            try {
              const u = new URL(String(value || ''), pageUrl);
              return u.origin === location.origin && u.pathname === '/shop/load_option.cm';
            } catch (_) { return false; }
          };
          const begin = (method, url, body) => {
            try {
              if (String(method).toUpperCase() !== 'POST' || !endpoint(url) || location.href !== pageUrl) return 0;
              let p;
              if (typeof body === 'string') p = new URLSearchParams(body);
              else if (body instanceof URLSearchParams || body instanceof FormData) p = body;
              else return 0;
              if (p.get('type') !== 'prod' || p.get('prod_idx') !== idx
                  || p.get('selected_require_options') !== '') return 0;
              const serial = ++capture.serial;
              Object.assign(capture, { state: 'PENDING', status: 0, html: null, bytes: 0, ms: 0, retryAfter: null, start: performance.now() });
              return serial;
            } catch (_) { return 0; }
          };
          const active = serial => serial > 0 && serial === capture.serial && location.href === pageUrl;
          const finish = (serial, finalUrl, status, data, size, retryAfter) => {
            if (!active(serial)) return;
            capture.ms = Math.round(performance.now() - capture.start);
            capture.status = Number(status || 0);
            capture.retryAfter = typeof retryAfter === 'string' ? retryAfter.slice(0, 128) : null;
            capture.html = null;
            capture.bytes = size || 0;
            if (!endpoint(finalUrl)) { capture.state = 'UNVERIFIED'; return; }
            if (capture.status === 429 || capture.status === 403) { capture.state = 'LIMITED'; return; }
            if (capture.status !== 200 || !data || data.msg !== 'SUCCESS'
                || typeof data.option_html !== 'string' || !data.option_html.trim()
                || data.option_html.length > limit || size > limit) {
              capture.state = 'UNVERIFIED'; return;
            }
            capture.html = data.option_html;
            capture.state = 'CAPTURED';
          };
          const invalid = serial => {
            if (active(serial)) { capture.html = null; capture.state = 'UNVERIFIED'; }
          };
          // Observe only the page's own initial option request. Never issue a request,
          // retain cookies or request bodies, modify the response or alter page timing.
          try {
            const originalFetch = window.fetch;
            if (typeof originalFetch === 'function') {
              window.fetch = function(input, init) {
                const serial = begin(init?.method || input?.method || 'GET', input?.url || input, init?.body);
                const result = originalFetch.apply(this, arguments);
                if (serial) result.then(async response => {
                  try {
                    if (!active(serial)) return;
                    if (response.redirected || !endpoint(response.url)) { invalid(serial); return; }
                    const retryAfter = response.headers.get('Retry-After');
                    if (response.status !== 200) { finish(serial, response.url, response.status, null, 0, retryAfter); return; }
                    const reader = response.clone().body?.getReader();
                    if (!reader) { invalid(serial); return; }
                    const decoder = new TextDecoder();
                    let size = 0, body = '';
                    try {
                      for (;;) {
                        const chunk = await reader.read();
                        if (chunk.done) break;
                        size += chunk.value.byteLength;
                        if (!active(serial) || size > limit) { void reader.cancel().catch(() => {}); invalid(serial); return; }
                        body += decoder.decode(chunk.value, { stream: true });
                      }
                      body += decoder.decode();
                      finish(serial, response.url, response.status, JSON.parse(body), size, retryAfter);
                    } finally { reader.releaseLock(); }
                  } catch (_) { invalid(serial); }
                }, () => invalid(serial)).catch(() => {});
                return result;
              };
            }
          } catch (_) {}
          try {
            const originalOpen = XMLHttpRequest.prototype.open;
            const originalSend = XMLHttpRequest.prototype.send;
            const requests = new WeakMap();
            XMLHttpRequest.prototype.open = function(method, url) {
              const value = originalOpen.apply(this, arguments);
              requests.set(this, { method, url });
              return value;
            };
            XMLHttpRequest.prototype.send = function(body) {
              const request = requests.get(this);
              const serial = request ? begin(request.method, request.url, body) : 0;
              if (serial) this.addEventListener('loadend', () => {
                try {
                  if (!active(serial)) return;
                  const status = this.status, finalUrl = this.responseURL;
                  const retryAfter = this.getResponseHeader('Retry-After');
                  if (status !== 200) { finish(serial, finalUrl, status, null, 0, retryAfter); return; }
                  let data, raw;
                  if (this.responseType === 'json') { data = this.response; raw = JSON.stringify(data); }
                  else if (!this.responseType || this.responseType === 'text') raw = this.responseText;
                  else { invalid(serial); return; }
                  if (typeof raw !== 'string' || raw.length > limit) { invalid(serial); return; }
                  const size = new TextEncoder().encode(raw).byteLength;
                  if (size > limit) { invalid(serial); return; }
                  finish(serial, finalUrl, status, data || JSON.parse(raw), size, retryAfter);
                } catch (_) { invalid(serial); }
              }, { once: true });
              return originalSend.apply(this, arguments);
            };
          } catch (_) {}
        })();
        """;

    static void install(WebView webView) {
        if (webView == null || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return;
        try {
            WebViewCompat.addDocumentStartJavaScript(webView, SCRIPT,
                new HashSet<>(Arrays.asList("https://swagkey.kr", "https://www.swagkey.kr")));
        } catch (RuntimeException ignored) { /* Existing DOM lookup remains available. */ }
    }
}
