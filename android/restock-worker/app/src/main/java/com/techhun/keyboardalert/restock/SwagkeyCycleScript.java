package com.techhun.keyboardalert.restock;

/**
 * 49B-2B isolated request-plan state machine. The caller supplies a monotonic
 * clock, policy and transport evidence; no network, Android, storage or alert
 * API is called here. Only a separately verified full path may seed a baseline.
 * Policy durations are injected for tests, not production recommendations.
 */
final class SwagkeyCycleScript {
    private SwagkeyCycleScript() {}

    static final String SCRIPT = """
        ((clock, policy) => {
          const classify = /* LIGHTWEIGHT_CLASSIFIER */;
          const candidate = /* CANDIDATE_CONTRACT */;
          const positive = n => Number.isSafeInteger(n) && n > 0;
          if (typeof clock !== 'function' || !positive(policy?.baselineTtlMs)
              || !positive(policy?.timeoutMs) || !positive(policy?.maxCandidates)
              || typeof policy?.siteBlocked !== 'function' || typeof policy?.verifyFull !== 'function')
            throw Error('POLICY_REQUIRED');
          const ttl = policy.baselineTtlMs, timeout = policy.timeoutMs, maxUses = policy.maxCandidates;
          const siteBlocked = policy.siteBlocked, verifyFull = policy.verifyFull;
          // Single outstanding dispatch across all target generations. A plan
          // is not sent evidence. The trusted adapter must mark before sending,
          // deliver one terminal outcome, or confirm physical termination.
          let dispatched = null;
          let target = null, generation = 0, serial = 0, lastTime = -1;
          let baseline = null, active = null, restriction = null, blockedUntil = null;
          const result = (decision, reason) => ({decision,reason});
          const clockNow = () => {
            let t;
            try { t = clock(); } catch (_) { t = NaN; }
            if (!Number.isSafeInteger(t) || t < 0 || t < lastTime) {
              active = null; baseline = null;
              return null;
            }
            lastTime = t;
            return t;
          };
          const identity = value => {
            try {
              const u = new URL(value);
              if (u.protocol !== 'https:' || !['www.swagkey.kr','swagkey.kr'].includes(u.hostname)
                  || u.username || u.password || u.port || u.hash || u.href !== value) return null;
              const q = u.searchParams.getAll('idx'), p = u.pathname.match(/^\\/shop_view\\/(\\d+)\\/?$/);
              if (!p && !/^\\/(?:[1-9]\\d*|shop_view)\\/?$/.test(u.pathname)) return null;
              if (q.length > 1 || (q.length && p && q[0] !== p[1])) return null;
              const idx = q[0] || p?.[1] || '';
              return /^[1-9]\\d*$/.test(idx) ? {url:u.href,origin:u.origin,idx} : null;
            } catch (_) { return null; }
          };
          const validSelection = ids => Array.isArray(ids) && ids.length > 0 && ids.length <= 200
            && new Set(ids).size === ids.length
            && ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512);
          const bounded = s => typeof s === 'string' && s.length > 0 && s.length <= 2000000
            && new TextEncoder().encode(s).byteLength <= 2000000;
          const blocked = now => {
            if (restriction && blockedUntil !== null && now >= blockedUntil) {
              restriction = null; blockedUntil = null;
            }
            try { return !!restriction || siteBlocked() !== false; }
            catch (_) { return true; }
          };
          const finish = (decision, reason, invalidate = true) => {
            active = null;
            if (invalidate) baseline = null;
            return result(decision,reason);
          };
          const limit = response => {
            active = null; baseline = null; blockedUntil = null;
            // No default cooldown duration here. The existing site policy must
            // acknowledge this exact event with its calculated deadline.
            restriction = Object.freeze({decision:'BACKOFF',httpStatus:response.status,
              retryAfter:typeof response.retryAfter === 'string' && response.retryAfter.length <= 128
                ? response.retryAfter : null});
            return restriction;
          };
          const setCooldownDeadline = (event, until) => {
            const now = clockNow();
            if (now === null || !restriction || event !== restriction || blockedUntil !== null
                || !Number.isSafeInteger(until) || until <= now) return false;
            blockedUntil = until;
            return true;
          };
          const fresh = now => baseline && baseline.generation === generation
            && now >= baseline.at && now - baseline.at < ttl && baseline.uses < maxUses;
          const configure = config => {
            active = null; baseline = null; target = null;
            if (!Number.isSafeInteger(generation + 1)) return result('DISCARD','GENERATION_EXHAUSTED');
            generation++;
            const id = identity(config?.productUrl);
            if (!id || !validSelection(config.selectedIds)) return result('DISCARD','INVALID_TARGET');
            target = {...id,selectedIds:[...config.selectedIds]};
            return {decision:'CONFIGURED',generation};
          };
          const request = (kind, fields) => {
            // Reference identity is the capability; a copied or previous token
            // cannot consume a request. The transport must not follow redirects.
            const token = Object.freeze({kind,generation,cycleId:active.cycleId,
              deadline:active.deadline,...fields});
            active.token = token;
            return token;
          };
          const start = (forceFull = false) => {
            const now = clockNow();
            if (now === null) return result('DISCARD','CLOCK_INVALID');
            if (!target) return result('DISCARD','NO_TARGET');
            if (blocked(now)) {
              active = null; baseline = null;
              return result('DEFER','SITE_COOLDOWN');
            }
            // Expire without issuing a replacement request in this call.
            if (active && now >= active.deadline) return finish('FALLBACK','TIMEOUT');
            if (dispatched) return result('DEFER','TRANSPORT_DRAIN');
            if (active) return result('BUSY','ACTIVE_CYCLE');
            if (!Number.isSafeInteger(serial + 1) || !Number.isSafeInteger(now + timeout))
              return result('DISCARD','COUNTER_EXHAUSTED');
            active = {cycleId:++serial,deadline:now + timeout,doc:null,token:null};
            if (forceFull === true || !fresh(now)) {
              baseline = null;
              return {decision:'FULL_PATH_REQUIRED',request:request('FULL',{url:target.url})};
            }
            return {decision:'REQUEST',request:request('DOCUMENT',{method:'GET',url:target.url,
              referer:null,body:null,followRedirects:false})};
          };
          const current = (token, kind) => active && token === active.token
            && token.kind === kind && token.generation === generation;
          const markSent = token => {
            if (!active || token !== active.token || dispatched) return false;
            const now = clockNow();
            if (now === null || blocked(now) || now >= active.deadline
                || (token.kind !== 'FULL' && !fresh(now))) {
              active = null; baseline = null;
              return false;
            }
            dispatched = token;
            return true;
          };
          // Acknowledgement is not cancellation itself. The adapter must first
          // deliver any observed restriction and prove the physical I/O ended.
          const confirmTerminated = token => {
            if (!dispatched || token !== dispatched) return false;
            dispatched = null;
            if (active?.token === token) { active = null; baseline = null; }
            return true;
          };
          const consume = token => {
            if (!dispatched || token !== dispatched) return false;
            dispatched = null;
            return true;
          };
          // Copy a bounded, canonical baseline. This entry is reserved for
          // trusted full-path integration; candidates cannot refresh it.
          const fullOptions = r => {
            if (!Array.isArray(r.options) || r.options.length < 1 || r.options.length > 200) return null;
            const seen = new Set(), out = [];
            const defaultOnly = r.options.length === 1 && r.options[0]?.id === 'default';
            if (defaultOnly ? r.source !== undefined : r.source !== 'SWAGKEY_DOM') return null;
            for (const o of r.options) {
              if (!o || typeof o.id !== 'string' || o.id.length > 512 || seen.has(o.id)
                  || typeof o.optionName1 !== 'string' || !o.optionName1.trim()
                  || o.optionName2 !== null || o.optionName3 !== null || typeof o.available !== 'boolean') return null;
              if (defaultOnly ? o.optionName1 !== '기본 상품' : o.id !== 'imweb:' + o.optionName1.normalize('NFKC'))
                return null;
              const q = o.stockQuantity;
              if (q !== null && (!Number.isInteger(q) || q < 0 || q > 2147483647)) return null;
              if (o.available ? q === 0 : q !== 0) return null;
              seen.add(o.id);
              out.push({id:o.id,optionName1:o.optionName1,optionName2:null,optionName3:null,
                available:o.available,stockQuantity:q});
            }
            return target.selectedIds.every(id => seen.has(id)) ? out : null;
          };
          const completeFull = (token, r) => {
            if (token?.kind !== 'FULL' || !consume(token)) return result('DISCARD','STALE_RESPONSE');
            if (r?.checkSerial === token.cycleId && r.pageUrl === token.url
                && r.error === 'RATE_LIMITED' && [403,429].includes(r.status)) return limit(r);
            if (!current(token,'FULL')) return result('DISCARD','STALE_RESPONSE');
            const now = clockNow();
            if (now === null) return result('DISCARD','CLOCK_INVALID');
             if (blocked(now)) return finish('DEFER','SITE_COOLDOWN');
            if (now >= active.deadline) return finish('FALLBACK','TIMEOUT');
            if (r?.ok !== true || r.pageUrl !== target.url || r.checkSerial !== token.cycleId)
              return finish('FALLBACK','FULL_REFERENCE_INVALID');
            const options = fullOptions(r);
            if (!options) return finish('FALLBACK','FULL_REFERENCE_INVALID');
            // The verifier is a trusted adapter boundary, not a flag supplied
            // by the result. It must independently attest the full DOM snapshot.
            let proof;
            try { proof = verifyFull(token); } catch (_) { proof = null; }
            if (!proof || proof.complete !== true || proof.token !== token
                || proof.result?.ok !== true || proof.result.pageUrl !== target.url
                || proof.result.source !== r.source) return finish('FALLBACK','FULL_PROOF_REQUIRED');
            const verified = fullOptions(proof.result);
            if (!verified || verified.length !== options.length
                || options.some(o => !verified.some(v => v.id === o.id
                    && v.optionName1 === o.optionName1 && v.available === o.available
                    && v.stockQuantity === o.stockQuantity)))
              return finish('FALLBACK','FULL_PROOF_MISMATCH');
            baseline = {generation,at:now,uses:0,reference:{cycleId:token.cycleId,
              result:{ok:true,pageUrl:target.url,source:r.source,options}}};
            active = null;
            return {decision:'BASELINE_READY'};
          };
          const receive = (token, response) => {
            if (!['DOCUMENT','PARTIAL'].includes(token?.kind) || !consume(token))
              return result('DISCARD','STALE_RESPONSE');
            // A genuine dispatched terminal limit survives generation changes,
            // cancellation, timeout and clock failure. Consume exactly once.
            if ([429,403].includes(response?.status)) return limit(response);
            if (!current(token,token.kind)) return result('DISCARD','STALE_RESPONSE');
            const now = clockNow();
            if (now === null) return result('DISCARD','CLOCK_INVALID');
            if (blocked(now)) return finish('DEFER','SITE_COOLDOWN');
            if (now >= active.deadline) return finish('FALLBACK','TIMEOUT');
            if (!fresh(now)) return finish('FALLBACK','REFERENCE_EXPIRED');
            // "sent" is an attestation from the future transport adapter. A
            // request plan alone is NOT proof that these bytes were sent.
            const sent = response?.sent;
            if (!sent || sent.method !== token.method || sent.url !== token.url
                || sent.referer !== token.referer || sent.body !== token.body
                || response.url !== token.url || response.redirected !== false)
              return finish('FALLBACK','TRANSPORT_IDENTITY');
            if (response.status !== 200 || !bounded(response.body))
              return finish('FALLBACK','TRANSPORT_RESPONSE');
            if (token.kind === 'DOCUMENT') {
              active.doc = {cycleId:token.cycleId,method:sent.method,url:response.url,
                status:response.status,redirected:false,html:response.body};
              const gate = classify({productUrl:target.url,documentResponse:active.doc});
              if (gate.decision === 'STATE_ONLY_CANDIDATE') {
                active = null; baseline = null;
                return {decision:'STATE_ONLY',productStatus:gate.productStatus};
              }
              if (!['PARTIAL_REQUIRED','DEFAULT_CANDIDATE'].includes(gate.decision))
                return finish('FALLBACK',gate.reason || 'DOCUMENT_GATE');
              if (gate.productIdx !== target.idx) return finish('FALLBACK','DOCUMENT_IDENTITY');
              const body = new URLSearchParams({type:'prod',prod_idx:target.idx,
                selected_require_options:'',__:gate.editTime}).toString();
              return {decision:'REQUEST',request:request('PARTIAL',{method:'POST',
                url:target.origin+'/shop/load_option.cm',referer:target.url,body,followRedirects:false})};
            }
            const fields = new URLSearchParams(sent.body);
            const input = {productUrl:target.url,documentResponse:active.doc,
              partialResponse:{cycleId:token.cycleId,method:sent.method,url:response.url,
                redirected:false,status:response.status,productIdx:fields.get('prod_idx'),
                referer:sent.referer,requestType:fields.get('type'),
                selectedRequireOptions:fields.get('selected_require_options'),json:response.body}};
            const out = candidate(input,{active:true,cycleId:token.cycleId,
              productUrl:target.url,selectedIds:[...target.selectedIds],reference:baseline.reference});
            if (out.decision !== 'CANDIDATE_ONLY') return finish('FALLBACK',out.reason || 'CANDIDATE_GATE');
            baseline.uses++;
            active = null;
            return out; // Never authorize stock writes or refresh the baseline.
          };
          const expire = () => {
            const now = clockNow();
            if (now === null) return result('DISCARD','CLOCK_INVALID');
            if (!active) return result('IDLE','NO_ACTIVE_CYCLE');
            if (blocked(now)) return finish('DEFER','SITE_COOLDOWN');
            return now >= active.deadline ? finish('FALLBACK','TIMEOUT') : result('PENDING','ACTIVE_CYCLE');
          };
          const cancel = () => finish('DISCARD','CANCELLED');
          return Object.freeze({configure,start,markSent,confirmTerminated,receive,completeFull,expire,cancel,setCooldownDeadline});
        })
        """.replace("/* LIGHTWEIGHT_CLASSIFIER */", SwagkeyLightweightScript.SCRIPT)
            .replace("/* CANDIDATE_CONTRACT */", SwagkeyCandidateScript.SCRIPT);
}
