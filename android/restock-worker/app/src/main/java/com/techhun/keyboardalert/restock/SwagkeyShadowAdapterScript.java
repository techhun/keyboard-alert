package com.techhun.keyboardalert.restock;

/**
 * 49B-2C-1 isolated shadow adapter. Not constructed by MonitorService.
 * All ports are injected; there is no HTTP client, scheduler, preference
 * implementation, product mutation, or alert sink. A trusted transport must
 * emit a single terminal callback only after I/O has physically terminated.
 * Full capture must come from the same existing WebView visit, not a new POST.
 * The trusted site owner supplies one shared siteCooldown object across adapter
 * instances in the same monotonic clock domain. It is not Android persistence;
 * actual process restart, settings/dispatch atomicity and quarantine remain gates.
 */
final class SwagkeyShadowAdapterScript {
    private SwagkeyShadowAdapterScript() {}

    static final String SCRIPT = """
        (ports => {
          const makeCycle = /* CYCLE_CONTRACT */;
          const classify = /* ADAPTER_CLASSIFIER */;
          const candidate = /* ADAPTER_CANDIDATE */;
          const parseFull = (document, location, window) => /* ADAPTER_FULL_PARSER */;
          const outcome = (decision, reason) => ({decision,reason});
          const bounded = s => typeof s === 'string' && s.length > 0 && s.length <= 2000000
            && new TextEncoder().encode(s).byteLength <= 2000000;
          const integer = n => Number.isSafeInteger(n) && n >= 0;
          if (!ports || ['monotonicNow','wallNow','readTarget','launch',
              'remainingSwagkeyRateLimitMillis','extendSwagkeyRateLimit',
              'claimSwagkeyDispatch','releaseSwagkeyDispatch'].some(k=>typeof ports[k] !== 'function'))
            throw Error('TRUSTED_PORTS_REQUIRED');
          const proofs = new WeakMap();
          // Never allocate a per-adapter default: all adapters for this site
          // must retain the same monotonic deadline until it expires.
          const siteCooldown = ports.siteCooldown;
          if (!siteCooldown || !integer(siteCooldown.monotonicUntil))
            throw Error('SHARED_COOLDOWN_REQUIRED');
          let pending = null, configured = null, target = null;
          let policyFault = false, launching = false, last = outcome('IDLE','NOT_STARTED');
          const remaining = () => {
            const value = ports.remainingSwagkeyRateLimitMillis();
            if (!integer(value)) throw Error('COOLDOWN_VALUE');
            return value;
          };
          const machine = makeCycle(ports.monotonicNow, {
            baselineTtlMs:ports.baselineTtlMs, timeoutMs:ports.timeoutMs, maxCandidates:ports.maxCandidates,
            siteBlocked:()=>{
              if (policyFault) return true;
              const now = ports.monotonicNow(), until = siteCooldown.monotonicUntil;
              return !integer(now) || !integer(until) || now < until || remaining() > 0;
            },
            verifyFull:token=>proofs.get(token)
          });
          const snapshotTarget = () => {
            try {
              const c = ports.readTarget();
              if (c?.enabled !== true || c.siteType !== 'swagkey_imweb'
                  || typeof c.productId !== 'string' || !c.productId
                  || typeof c.revision !== 'string' || !c.revision
                  || typeof c.productUrl !== 'string' || !Array.isArray(c.selectedIds)
                  || c.selectedIds.length < 1 || c.selectedIds.length > 200
                  || c.selectedIds.some(id=>typeof id !== 'string' || !id || id.length > 512)) return null;
              return {productId:c.productId,revision:c.revision,productUrl:c.productUrl,
                selectedIds:[...c.selectedIds]};
            } catch (_) { return null; }
          };
          const requestCancel = () => {
            if (!pending || pending.cancelRequested) return;
            pending.cancelRequested = true;
            // A cancel call is only a request. Never release the dispatch here.
            try { if (pending.handle) pending.handle.cancel(); }
            catch (_) { /* remain drained until the trusted terminal callback */ }
          };
          const refreshTarget = () => {
            const next = snapshotTarget();
            const key = JSON.stringify(next);
            if (key === configured) return false;
            configured = key; target = next;
            const configuredResult = machine.configure(next);
            if (configuredResult.decision !== 'CONFIGURED') target = null;
            requestCancel();
            return true;
          };
          const timeSnapshot = () => {
            try { return {mono:ports.monotonicNow(),wall:ports.wallNow()}; }
            catch (_) { return {mono:NaN,wall:NaN}; }
          };
          const persistRestriction = signal => {
            // Sample before the policy call: a wall jump between its durable
            // write and return must not erase the acknowledged duration.
            const before = timeSnapshot();
            const until = ports.extendSwagkeyRateLimit(signal.httpStatus,signal.retryAfter);
            const after = timeSnapshot(), rest = remaining();
            if (![before.mono,before.wall,after.mono,after.wall,until].every(integer)
                || after.mono < before.mono || until <= before.wall
                || (rest === 0 && until > after.wall)) throw Error('COOLDOWN_PERSISTENCE');
            const delay = Math.max(rest,until-before.wall,until-after.wall);
            const deadline = after.mono+delay, previous = siteCooldown.monotonicUntil;
            if (!integer(deadline) || deadline <= after.mono || !integer(previous))
              throw Error('COOLDOWN_CLOCK');
            const sharedDeadline = Math.max(previous,deadline);
            // Publish the shared deadline before releasing the site's lease.
            // Unknown write/acknowledgement must quarantine the lease, not retry.
            siteCooldown.monotonicUntil = sharedDeadline;
            if (siteCooldown.monotonicUntil !== sharedDeadline
                || !machine.setCooldownDeadline(signal,sharedDeadline))
              throw Error('COOLDOWN_ACKNOWLEDGEMENT');
          };
          const publish = result => {
            if (result.decision === 'BACKOFF') {
              // A stale-product limit still belongs to the site. Do not call
              // applySwagkeyRateLimit (which mutates the current product).
              try {
                persistRestriction(result);
              } catch (_) {
                // Unknown persistence outcome: no automatic retry/double extension.
                policyFault = true;
              }
              last = {decision:'BACKOFF',httpStatus:result.httpStatus,policyFault};
            } else if (result.decision === 'CANDIDATE_ONLY') {
              last = {decision:'SHADOW_ONLY',parity:result.parity,productStatus:result.productStatus,
                optionCount:result.options.length};
            } else if (result.decision === 'STATE_ONLY') {
              last = {decision:'STATE_ONLY',productStatus:result.productStatus};
            } else {
              last = {decision:result.decision,reason:result.reason};
            }
            return {...last};
          };
          // Derive the reference from independently retained rendered DOM.
          // The transport supplies raw document + page's own initial response
          // from that SAME visit, never a caller-selected option subset.
          const fullResult = (token,record,config) => {
            if (!config || record?.url !== token.url || record.redirected !== false
                || record.status !== 200 || record.documentSent?.method !== 'GET'
                || record.documentSent.url !== token.url || record.documentSent.body !== null
                || record.documentSent.referer !== null || !bounded(record.renderedHtml)
                || !bounded(record.documentHtml)) return null;
            const partial = record.initialPartial;
            if (!partial || partial.redirected !== false || partial.status !== 200
                || !bounded(partial.body)) return null;
            const u = new URL(token.url);
            const idx = u.searchParams.get('idx') || (u.pathname.match(/\\/shop_view\\/(\\d+)\\/?$/)||[])[1];
            const endpoint = u.origin+'/shop/load_option.cm', sent = partial.sent;
            if (!sent || sent.method !== 'POST' || sent.url !== endpoint || sent.referer !== token.url
                || partial.url !== endpoint || !bounded(sent.body)) return null;
            const params = new URLSearchParams(sent.body);
            const exact = (key,value)=>params.getAll(key).length === 1 && params.get(key) === value;
            // Initial POST has exactly the four observed plan fields; unknown
            // aliases and duplicates do not prove the same request.
            if ([...params.keys()].length !== 4 || !exact('type','prod')
                || !exact('prod_idx',idx) || !exact('selected_require_options',''))
              return null;
            const input = {productUrl:token.url,documentResponse:{cycleId:token.cycleId,method:'GET',
              url:token.url,redirected:false,status:200,html:record.documentHtml},
              partialResponse:{cycleId:token.cycleId,method:'POST',url:endpoint,redirected:false,
                status:200,productIdx:idx,referer:sent.referer,requestType:'prod',
                selectedRequireOptions:'',json:partial.body}};
            const gate = classify(input);
            if (!['PARTIAL_CANDIDATE','DEFAULT_CANDIDATE'].includes(gate.decision)
                || !exact('__',gate.editTime)) return null;
            // Use inert markup. This is not a substitute for a real rendered
            // WebView capture; the future full-path adapter must attest provenance.
            const template = document.createElement('template');
            template.innerHTML = record.renderedHtml;
            const tree = template.content;
            const roots = tree.querySelectorAll('#prod_options');
            const forms = tree.querySelectorAll('#prod_goods_form.goods_form');
            if (roots.length !== 1 || forms.length !== 1 || !forms[0].contains(roots[0])) return null;
            const renderedGate = classify({...input,documentResponse:{...input.documentResponse,
              html:record.renderedHtml}});
            if (renderedGate.decision !== gate.decision || renderedGate.productStatus !== gate.productStatus
                || renderedGate.optionHash !== gate.optionHash || renderedGate.editTime !== gate.editTime) return null;
            const root = roots[0], rows = [...root.querySelectorAll('._form_select_wrap .dropdown-item a._requireOption')];
            if (root.querySelectorAll('._requireOption').length !== rows.length) return null;
            // Full baseline is stricter than the legacy read path. An ambiguous
            // external required row cannot certify completeness. Existing full
            // inventory handling is unchanged (including delivery selectors).
            const markers = '.option_title, .option_require, ._requireOption, [onclick*="selectRequireOption"]';
            if ([...tree.querySelectorAll(markers)].some(el=>!root.contains(el))) return null;
            if (gate.decision === 'PARTIAL_CANDIDATE' &&
                (rows.length !== gate.rowCount || new Set(rows.map(r=>r.closest('._form_select_wrap'))).size !== 1))
              return null;
            // Reuse the original row parser for both captured DOM and any
            // positive raw-document row evidence. Never infer rows from a
            // normally empty raw root; require parity if rows were observed.
            const parseTree = snapshot => {
              for (const el of snapshot.querySelectorAll('script,style,noscript,template,iframe,object,embed')) el.remove();
              let result = null, sends = 0;
              const dom = {querySelector:s=>snapshot.querySelector(s),querySelectorAll:s=>snapshot.querySelectorAll(s),
                createElement:tag=>{
                  if (tag !== 'template') throw Error('INERT_TEMPLATE_ONLY');
                  return document.createElement('template');
                },
                body:snapshot,title:snapshot.querySelector('title')?.textContent || ''};
              const capture = JSON.parse(partial.body);
              const w = {__RESTOCK_SWAGKEY_CHECK_SERIAL__:token.cycleId,
                __RESTOCK_SWAGKEY_CAPTURE__:{pageUrl:token.url,idx,state:'CAPTURED',status:200,html:capture.option_html},
                RestockBridge:{onResult:value=>{sends++;result=JSON.parse(value);}}};
              parseFull(dom,u,w);
              return sends === 1 && result?.ok === true && result.pageUrl === token.url
                && result.checkSerial === token.cycleId ? result : null;
            };
            const sameCycle = result => {
              if (!result) return false;
              const checked = candidate(input,{active:true,cycleId:token.cycleId,productUrl:token.url,
                selectedIds:config.selectedIds,reference:{cycleId:token.cycleId,result}});
              return checked.decision === 'CANDIDATE_ONLY' && checked.parity === 'SAME_CYCLE_MATCH';
            };
            const result = parseTree(tree);
            if (!sameCycle(result)) return null;
            const raw = document.createElement('template');
            raw.innerHTML = record.documentHtml;
            const rawTree = raw.content;
            const observed = [...rawTree.querySelectorAll('._requireOption, [onclick*="selectRequireOption"]')];
            if (observed.length) {
              const rawRoot = rawTree.querySelector('#prod_options');
              if (!rawRoot || gate.decision !== 'PARTIAL_CANDIDATE'
                  || observed.some(el=>!rawRoot.contains(el))) return null;
              const rawRows = [...rawRoot.querySelectorAll('._form_select_wrap .dropdown-item a._requireOption')];
              if (rawRows.length !== gate.rowCount || rawRoot.querySelectorAll('._requireOption').length !== rawRows.length
                  || new Set(rawRows.map(r=>r.closest('._form_select_wrap'))).size !== 1
                  || !sameCycle(parseTree(rawTree))) return null;
            }
            proofs.set(token,{token,complete:true,result:JSON.parse(JSON.stringify(result))});
            return result;
          };
          // The trusted owner shares this lease across adapter recreation and
          // other SWAGKEY paths. Release only after terminal processing AND any
          // site restriction has been persisted. Unknown persistence holds it.
          const release = token => {
            if (policyFault) return false;
            try {
              if (ports.releaseSwagkeyDispatch(token) === true) return true;
            } catch (_) {}
            policyFault = true; machine.cancel();
            publish(outcome('DEFER','SITE_LEASE_UNCERTAIN'));
            return false;
          };
          const terminal = (entry,record) => {
            if (entry !== pending || entry.ended) return;
            entry.ended = true; pending = null;
            const token = entry.token;
            // Invalidate stale data before processing a terminal result. Limits
            // are still processed by the cycle against its dispatched token.
            refreshTarget();
            let out;
            const limit = [403,429].includes(record?.status) ? record
              : token.kind === 'FULL' && [403,429].includes(record?.initialPartial?.status) ? record.initialPartial : null;
            if (limit) {
              out = token.kind === 'FULL'
                ? machine.completeFull(token,{ok:false,error:'RATE_LIMITED',checkSerial:token.cycleId,
                    pageUrl:token.url,status:limit.status,retryAfter:limit.retryAfter})
                : machine.receive(token,{status:limit.status,retryAfter:limit.retryAfter});
            } else if (record?.kind !== 'RESPONSE') {
              // The trusted port only calls terminal after confirmed physical stop.
              machine.confirmTerminated(token);
              out = outcome('FALLBACK','TRANSPORT_TERMINATED');
            } else if (token.kind === 'FULL') {
              let full = null;
              if (configured === entry.configKey) {
                try { full = fullResult(token,record,entry.target); } catch (_) { /* fail closed */ }
              }
              out = machine.completeFull(token,full);
              proofs.delete(token);
            } else out = machine.receive(token,record);
            if (out.decision !== 'REQUEST') publish(out);
            // Publish BACKOFF (persist it) before releasing the shared lease.
            if (!release(token)) return;
            if (out.decision === 'REQUEST') {
              // Avoid reentrant sends while launch is still on stack. The trusted
              // port may finish synchronously, so dispatch only after launch returns.
              if (launching) { queued = out; return; }
              dispatch(out);
            }
          };
          let queued = null;
          const dispatch = plan => {
            if (refreshTarget() || !target) {
              machine.cancel();return publish(outcome('DISCARD','TARGET_CHANGED'));
            }
            if (pending) return publish(outcome('DEFER','TRANSPORT_DRAIN'));
            try {
              if (ports.claimSwagkeyDispatch(plan.request) !== true) {
                machine.cancel();return publish(outcome('DEFER','SITE_TRANSPORT_DRAIN'));
              }
            } catch (_) {
              policyFault=true;machine.cancel();return publish(outcome('DEFER','SITE_LEASE_UNCERTAIN'));
            }
            // Claim may run owner code that changes settings. Check again
            // before recording a send, then again after clock/policy callbacks.
            // The real owner must make the last check and launch atomic.
            if (refreshTarget() || !target) {
              machine.cancel();
              if (!release(plan.request)) return {...last};
              return publish(outcome('DISCARD','TARGET_CHANGED'));
            }
            if (!machine.markSent(plan.request)) {
              if (!release(plan.request)) return {...last};
              return publish(outcome('DEFER','DISPATCH_REJECTED'));
            }
            if (refreshTarget() || !target) {
              // No I/O was started for this token.
              machine.confirmTerminated(plan.request);
              machine.cancel();
              if (!release(plan.request)) return {...last};
              return publish(outcome('DISCARD','TARGET_CHANGED'));
            }
            const entry = {token:plan.request,configKey:configured,target,ended:false,cancelRequested:false,handle:null};
            pending = entry; launching = true;
            try {
              const handle = ports.launch(entry.token,record=>terminal(entry,record));
              if (!handle || typeof handle.cancel !== 'function') throw Error('TRANSPORT_HANDLE');
              entry.handle = handle;
              if (pending === entry && entry.cancelRequested) handle.cancel();
            } catch (_) {
              // Launch may already have started I/O. Do not assert termination.
              if (pending === entry) requestCancel();
              else queued = null;
              machine.cancel();
              return publish(outcome('DEFER','TRANSPORT_LAUNCH_UNCERTAIN'));
            } finally { launching = false; }
            if (queued) { const next = queued;queued=null;return dispatch(next); }
            if (pending === entry) return publish(outcome('IN_FLIGHT',entry.token.kind));
            return {...last};
          };
          const start = (forceFull = false) => {
            if (launching) return publish(outcome('BUSY','LAUNCH_IN_PROGRESS'));
            refreshTarget();
            if (!target) return publish(outcome('DISCARD','NO_TARGET'));
            const plan = machine.start(forceFull);
            if (plan.decision === 'REQUEST' || plan.decision === 'FULL_PATH_REQUIRED') return dispatch(plan);
            if (pending && ['FALLBACK','DISCARD','DEFER'].includes(plan.decision)) requestCancel();
            return publish(plan);
          };
          const tick = () => {
            refreshTarget();
            const out = machine.expire();
            if (pending && out.decision !== 'PENDING') requestCancel();
            return publish(out);
          };
          const cancel = () => {
            machine.cancel();queued=null;requestCancel();
            return publish(outcome('DISCARD','CANCELLED'));
          };
          return Object.freeze({start,tick,cancel,status:()=>({...last})});
        })
        """.replace("/* CYCLE_CONTRACT */", SwagkeyCycleScript.SCRIPT)
            .replace("/* ADAPTER_CLASSIFIER */", SwagkeyLightweightScript.SCRIPT)
            .replace("/* ADAPTER_CANDIDATE */", SwagkeyCandidateScript.SCRIPT)
            .replace("/* ADAPTER_FULL_PARSER */", SwagkeyScript.SCRIPT);
}
