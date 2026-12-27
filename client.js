/**
 * dsh-ghost-next — Client half.
 *
 * Renders the next-message suggestion in the composer's own placeholder seat
 * (plain gray, no glow), supports streaming preview, draft continuation and
 * local history-prefix completion, and registers a dedicated settings page in
 * Settings → 下一句预测.
 */
window.__ModuleLoader__.load({
  id: 'dsh-ghost-next',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NAMESPACE = 'ghost-next';
    const API = '/ghost-next';
    const POLL_MS = 180;
    const INLINE_DEBOUNCE_MS = 550;

    // ───────────────────────────── helpers ─────────────────────────────

    function unwrap(response) {
      let node = response;
      for (let depth = 0; depth < 4; depth += 1) {
        if (typeof node !== 'object' || node === null) return undefined;
        if (Array.isArray(node.namespaces)) return node;
        if (node.ok === true) { node = node.value; continue; }
        if ('result' in node) { node = node.result; continue; }
        if ('value' in node) { node = node.value; continue; }
        return undefined;
      }
      return undefined;
    }

    /**
     * Resolve the host's remote settings namespace without hard-depending on a
     * version-specific Cordis service key. DSH 0.3 registered it as
     * `remote.settings`; DSH 0.4 moved associated keys to `remote:settings`.
     * ctx.get() accepts both spellings on 0.4 and the legacy one on 0.3, while
     * reading `remote.settings` as a property throws on 0.4 when the namespace
     * key was not injected. Keeping only `remote` in inject lets the plugin
     * activate on both lines; the settings fallback is resolved lazily.
     */
    function remoteSettings(ctx) {
      for (const key of ['remote:settings', 'remote.settings']) {
        try {
          const svc = ctx.get?.(key);
          if (svc && typeof svc.describe === 'function') return svc;
        } catch {
          // try the next spelling
        }
      }
      try {
        const remote = ctx.get?.('remote');
        const svc = remote?.settings;
        if (svc && typeof svc.describe === 'function') return svc;
      } catch {
        // namespace is not available in this host
      }
      return undefined;
    }

    function readHintPayload(raw) {
      try {
        const parsed = JSON.parse(raw);
        return parsed && Array.isArray(parsed.items) ? parsed : null;
      } catch {
        return null;
      }
    }

    function historySuffix(history, draft) {
      if (typeof draft !== 'string' || draft === '' || !Array.isArray(history)) return null;
      for (const entry of history) {
        if (typeof entry !== 'string' || entry.length <= draft.length) continue;
        if (entry.startsWith(draft)) return entry.slice(draft.length);
      }
      return null;
    }

    /** Keep one inline completion within the same budget as predictions (default 48 chars). */
    function clipSuffix(text, maxChars) {
      const chars = [...String(text ?? '')];
      if (chars.length <= maxChars) return chars.join('');
      const head = chars.slice(0, maxChars);
      const minCut = Math.floor(maxChars * 0.5);
      // Keep a complete sentence terminator.
      for (let i = head.length - 1; i >= minCut; i -= 1) {
        if ('。！？!?…'.includes(head[i])) return head.slice(0, i + 1).join('').trim();
      }
      // Cut before a clause separator and drop it, so the ghost ends on a word
      // (never on a dangling comma/顿号/semicolon/colon that looks truncated).
      for (let i = head.length - 1; i >= minCut; i -= 1) {
        if ('，,、；;：:'.includes(head[i])) {
          const before = head.slice(0, i).join('').trim();
          if (before !== '') return before;
        }
      }
      // Hard cut: word characters plus an ellipsis.
      let cut = chars.slice(0, Math.max(1, maxChars - 1));
      while (cut.length > 0 && '，,、；;：:。！？!?…'.includes(cut[cut.length - 1])) cut.pop();
      if (cut.length === 0) cut = chars.slice(0, Math.max(1, maxChars - 1));
      return cut.join('') + '…';
    }

    function inComposer(target) {
      if (target === null || target === undefined || target.isContentEditable !== true) return false;
      if (typeof target.closest === 'function' && target.closest('[data-composer-card]') !== null) return true;
      return document.querySelector('[data-composer-card]') === null;
    }

    /** Pure helper for prediction candidate cycling: never accepts, only wraps. */
    function cycleIndex(index, count, step) {
      if (!(count > 1)) return 0;
      return (((index + step) % count) + count) % count;
    }

    /** Key-hint label: one candidate → "Tab"; two → "Tab 1/2"; three → "Tab 1/3". */
    function hintLabel(index, count) {
      return count > 1 ? `Tab ${index + 1}/${count}` : 'Tab';
    }

    async function postContinue(sessionId, draft) {
      try {
        await fetch(`${API}/continue`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ sessionId, draft }),
        });
      } catch {
        // best effort
      }
    }

    // ───────────────────────────── CSS ─────────────────────────────

    const GHOST_CSS = [
      '.dsh-gn-ghost{position:absolute;top:12px;left:14px;right:12px;display:flex;align-items:baseline;gap:8px;font-family:var(--dsw-font-family);color:var(--dsw-alias-label-caption,var(--dsw-alias-label-secondary));pointer-events:none;user-select:none;z-index:1}',
      '.dsh-gn-text{flex:1 1 auto;min-width:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden;white-space:normal;word-break:break-word;overflow-wrap:anywhere;max-height:calc(2 * (24px + var(--dsh-content-font-delta,0px)))}',
      '.dsh-gn-key{flex:none;border:.5px solid var(--dsw-alias-border-l2);border-radius:4px;padding:0 5px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-gn-inline{left:auto;right:auto;top:auto;display:inline-block;white-space:pre;pointer-events:none;visibility:hidden;color:var(--dsw-alias-label-caption,var(--dsw-alias-label-secondary));font-family:inherit}',
      '[data-composer-card]:has([data-ghost-next]) [data-composer-placeholder]{visibility:hidden}',
      '[data-composer-card]:has([data-ghost-next]) [data-composer-input] p:last-child:after{visibility:hidden}',
    ].join('');

    const PAGE_CSS = [
      '.gn-page{width:100%;max-width:none;margin:0;box-sizing:border-box;display:flex;flex-direction:column;gap:14px;padding:4px 0;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family,var(--dsw-sans,inherit));font-size:13px;line-height:1.5}',
      '.gn-page *{box-sizing:border-box}',
      '.gn-head{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.gn-title{display:flex;align-items:center;gap:8px;margin:0;font-size:16px;font-weight:650;letter-spacing:-.01em;line-height:1.35}',
      '.gn-badge{font-size:10.5px;font-weight:600;letter-spacing:.02em;padding:1px 7px;border-radius:999px;color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,var(--dsw-alias-label-secondary) 12%,transparent)}',
      '.gn-sub{margin:0;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.5}',
      '.gn-groups{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:14px 16px;align-items:start;width:100%}',
      '.gn-group{margin:0;min-width:0}',
      '.gn-group-title{margin:0 0 6px 2px;font-size:11.5px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-secondary)}',
      '.gn-card{border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1,rgba(127,127,127,.2)) 88%,transparent);border-radius:14px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-layer-2,transparent));overflow:hidden}',
      '.gn-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 15px;border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-border-l1,rgba(127,127,127,.16)) 70%,transparent)}',
      '.gn-row:last-child{border-bottom:none}',
      '.gn-row-text{min-width:0;flex:1 1 auto}',
      '.gn-row-label{font-size:13px;font-weight:600;line-height:1.4;margin:0}',
      '.gn-row-hint{margin:3px 0 0;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.gn-row-stack{display:block;padding:12px 15px;border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-border-l1,rgba(127,127,127,.16)) 70%,transparent)}',
      '.gn-row-stack:last-child{border-bottom:none}',
      '.gn-stack-line{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap}',
      '.gn-stack-control{display:flex;align-items:center;gap:10px;flex:0 0 auto}',
      '.gn-switch{flex:none;position:relative;width:38px;height:22px;border-radius:999px;border:none;padding:0;cursor:pointer;background:color-mix(in srgb,var(--dsw-alias-border-l1,#bbb) 78%,var(--dsw-alias-label-secondary,#555));box-shadow:inset 0 1px 2px rgba(0,0,0,.12);transition:background .2s ease;outline:none}',
      '.gn-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4b6bfb);outline-offset:2px}',
      '.gn-switch[data-on="true"]{background:var(--dsw-alias-brand-primary,#1f6feb)}',
      '.gn-knob{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:var(--dsw-alias-label-primary-foreground,#fff);box-shadow:0 1px 3px rgba(0,0,0,.22);transition:transform .2s ease}',
      '.gn-switch[data-on="true"] .gn-knob{transform:translateX(16px)}',
      '.gn-seg{display:inline-flex;gap:3px;padding:3px;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-label-secondary,#888) 10%,transparent)}',
      '.gn-seg-btn{min-width:30px;height:24px;padding:0 9px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer;transition:background .15s ease,color .15s ease}',
      '.gn-seg-btn:hover{color:var(--dsw-alias-label-primary)}',
      '.gn-seg-btn[data-on="true"]{background:var(--dsw-alias-bg-layer-1,#fff);border-color:color-mix(in srgb,var(--dsw-alias-border-l1,#ccc) 85%,transparent);box-shadow:0 1px 2px rgba(0,0,0,.1);color:var(--dsw-alias-label-primary);font-weight:600}',
      '.gn-range{width:150px;max-width:42vw;accent-color:var(--dsw-alias-brand-primary,#1f6feb);cursor:pointer;margin:0}',
      '.gn-range-val{min-width:60px;text-align:right;font-size:11.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.gn-notes{display:flex;flex-direction:column;gap:2px;width:100%;padding-top:10px;border-top:1px solid color-mix(in srgb,var(--dsw-alias-border-l1,rgba(127,127,127,.16)) 70%,transparent)}',
      '.gn-foot{margin:0 2px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.6}',
      '.gn-error{margin:0;padding:8px 12px;border-radius:10px;color:var(--dsw-alias-state-error-primary,#c33);font-size:12px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c33) 10%,transparent)}',
      '.gn-loading{padding:24px 4px;color:var(--dsw-alias-label-secondary);font-size:13px}',
    ].join('');

    // ───────────────────────────── typewriter ─────────────────────────────

    const DEFAULT_TYPE_TICK_MS = 20;

    /**
     * Reveal `target` progressively, one character every `tickMs` milliseconds.
     * The target may itself grow while the model streams; whatever was already
     * revealed is kept as long as it is still a prefix of the new target.
     * When `enabled` is false or tickMs is 0 the full text is shown immediately.
     */
    function useTypewriter(target, enabled, tickMs) {
      const text = typeof target === 'string' ? target : '';
      const ms = Number.isFinite(tickMs) ? Math.max(0, Math.min(200, tickMs)) : DEFAULT_TYPE_TICK_MS;
      const [shown, setShown] = React.useState('');
      const shownRef = React.useRef('');
      const timerRef = React.useRef(null);
      React.useEffect(() => {
        if (timerRef.current !== null) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }
        const chars = [...text];
        if (!enabled || ms <= 0) {
          shownRef.current = text;
          setShown(text);
          return undefined;
        }
        let current = [...shownRef.current];
        const stillPrefix = current.length <= chars.length && current.every((ch, i) => ch === chars[i]);
        if (!stillPrefix) {
          current = [];
          shownRef.current = '';
          setShown('');
        }
        if (current.length >= chars.length) return undefined;
        timerRef.current = setInterval(() => {
          const cur = [...shownRef.current];
          if (cur.length >= chars.length) {
            if (timerRef.current !== null) {
              clearInterval(timerRef.current);
              timerRef.current = null;
            }
            return;
          }
          cur.push(chars[cur.length]);
          shownRef.current = cur.join('');
          setShown(cur.join(''));
        }, ms);
        return () => {
          if (timerRef.current !== null) {
            clearInterval(timerRef.current);
            timerRef.current = null;
          }
        };
      }, [text, enabled, ms]);
      return shown;
    }

    // ───────────────────────────── ghost component ─────────────────────────────

    function GhostNext(props) {
      const { useInput, inputActions, sessionId, useSession, readSettings } = props;
      const input = typeof useInput === 'function' ? useInput((state) => state) : undefined;
      const running = typeof useSession === 'function' ? useSession((snapshot) => snapshot?.running === true) : false;

      const [httpState, setHttpState] = React.useState(null);
      const httpStateRef = React.useRef(null);
      httpStateRef.current = httpState;
      const [fallback, setFallback] = React.useState({ raw: '', enabled: undefined, showKeyHint: false });

      // Primary channel: cheap polling of the plugin's own state API.
      React.useEffect(() => {
        let alive = true;
        let timer;
        setHttpState(null);
        const tick = async () => {
          if (!alive) return;
          try {
            const response = await fetch(`${API}/state?sessionId=${encodeURIComponent(sessionId)}`, {
              cache: 'no-store',
              credentials: 'same-origin',
            });
            if (response.ok) {
              const data = await response.json();
              if (alive && data && typeof data === 'object') setHttpState(data);
            }
          } catch {
            // keep the last known state; the fallback channel covers a dead API
          }
          if (alive) timer = setTimeout(tick, document.visibilityState === 'hidden' ? 1500 : POLL_MS);
        };
        const onVisible = () => {
          if (document.visibilityState === 'hidden') return;
          if (timer !== undefined) clearTimeout(timer);
          void tick();
        };
        document.addEventListener('visibilitychange', onVisible);
        void tick();
        return () => {
          alive = false;
          document.removeEventListener('visibilitychange', onVisible);
          if (timer !== undefined) clearTimeout(timer);
        };
      }, [sessionId]);

      // Safety net: when the API is unreachable the settings row still carries the final suggestions.
      React.useEffect(() => {
        if (httpState !== null) return undefined;
        let alive = true;
        let timer;
        let reading = false;
        const tick = async () => {
          if (!alive || reading) return;
          reading = true;
          try {
            const remote = readSettings?.();
            if (remote !== undefined) {
              const doc = unwrap(await remote.describe());
              const row = doc?.namespaces?.find((entry) => entry?.ns === NAMESPACE);
              const hintRaw = row?.value?.hint;
              const raw = typeof hintRaw === 'string' ? hintRaw : '';
              const enabled = row ? row.value?.enabled !== false : undefined;
              const showKeyHint = row?.value?.showKeyHint === true;
              if (alive) {
                setFallback((prev) =>
                  prev.raw === raw && prev.enabled === enabled && prev.showKeyHint === showKeyHint ? prev : { raw, enabled, showKeyHint },
                );
              }
            }
          } catch {
            // settings not ready yet
          }
          reading = false;
          if (alive) timer = setTimeout(tick, 1000);
        };
        void tick();
        return () => {
          alive = false;
          if (timer !== undefined) clearTimeout(timer);
        };
      }, [httpState === null]);

      // Build effective state from HTTP or fallback.
      let ui;
      let item;
      let inline = null;
      let history = [];
      if (httpState !== null) {
        ui = httpState.ui || {};
        item = httpState.item || null;
        inline = httpState.inline || null;
        history = Array.isArray(httpState.history) ? httpState.history : [];
      } else {
        const payload = readHintPayload(fallback.raw);
        item = payload?.items?.find((entry) => entry?.sessionId === sessionId) ?? null;
        ui = { enabled: fallback.enabled, showKeyHint: fallback.showKeyHint, streaming: false, draftContinuation: false, historyPrefix: false };
      }

      const draft = typeof input?.draft === 'string' ? input.draft : '';
      const plain = input === undefined || input.phase === undefined || input.phase === 'plain';
      const empty = draft === '' && plain && (input?.attachmentIds?.length ?? 0) === 0;
      const enabled = ui.enabled !== false && ui.enabled !== undefined;

      const candidates = item && Array.isArray(item.candidates)
        ? item.candidates.filter((c) => typeof c === 'string' && c.trim() !== '')
        : [];
      const itemKey = `${sessionId}:${item?.rev ?? ''}:${item?.turn ?? ''}:${item?.at ?? ''}`;
      const [picked, setPicked] = React.useState({ key: '', index: 0 });
      const count = candidates.length;
      const index = picked.key === itemKey && count > 0 ? ((picked.index % count) + count) % count : 0;
      const chosen = candidates[index] ?? '';
      const [dismissed, setDismissed] = React.useState({ key: '', on: false });
      const dismissedNow = dismissed.key === itemKey && dismissed.on;
      const placeholderVisible = enabled && count > 0 && chosen !== '' && !running && empty && !dismissedNow;
      const streamingNow = item?.streaming === true;

      // Inline (draft) ghosts: local history prefix first, otherwise the model's continuation.
      // After the user accepts a completion/prediction, do not immediately complete the
      // resulting draft again (that used to chain into ever-longer text); wait for the
      // next edit.
      const suppressDraftRef = React.useRef('');
      const acceptedDraft = suppressDraftRef.current;
      const acceptSuppressed = acceptedDraft !== '' && draft === acceptedDraft;
      const inlineActive = enabled && !running && draft !== '' && plain && !acceptSuppressed;
      const maxGuessChars = Number.isFinite(ui.maxInlineChars) ? Math.max(4, Math.min(200, Math.round(ui.maxInlineChars))) : 24;
      let historySuffixText = null;
      if (inlineActive && ui.historyPrefix === true) {
        const rawSuffix = historySuffix(history, draft);
        if (rawSuffix !== null) historySuffixText = clipSuffix(rawSuffix, maxGuessChars);
      }
      let llmText = '';
      if (inlineActive && ui.draftContinuation === true && inline !== null && inline.draft === draft && typeof inline.text === 'string') {
        llmText = inline.text;
      }
      let suffix = '';
      if (inlineActive) {
        if (ui.historyPrefix === true && historySuffixText !== null) suffix = historySuffixText;
        else if (ui.draftContinuation === true && llmText !== '') suffix = llmText;
      }
      const [dismissDraft, setDismissDraft] = React.useState('');
      const inlineVisible = inlineActive && suffix !== '' && dismissDraft !== draft;
      // With streaming on, the text is revealed character by character on screen
      // (smooth even when the whole answer arrives in a few hundred milliseconds).
      const typeTickMs = Number.isFinite(ui.typewriterMs) ? ui.typewriterMs : DEFAULT_TYPE_TICK_MS;
      const typedChosen = useTypewriter(chosen, ui.streaming === true, typeTickMs);
      const typedSuffix = useTypewriter(suffix, ui.streaming === true && inlineActive, typeTickMs);
      const typingDone = typedChosen === chosen;

      // Reset picked/dismiss state when the suggestion or draft context changes.
      React.useEffect(() => {
        setPicked((p) => (p.key === itemKey ? p : { key: itemKey, index: 0 }));
      }, [itemKey]);
      React.useEffect(() => {
        if (running || !empty) setDismissed((d) => (d.on ? { key: d.key, on: false } : d));
      }, [running, empty]);
      React.useEffect(() => {
        if (dismissDraft !== '' && dismissDraft !== draft) setDismissDraft('');
      }, [draft, dismissDraft]);
      React.useEffect(() => {
        if (suppressDraftRef.current !== '' && suppressDraftRef.current !== draft) suppressDraftRef.current = '';
      }, [draft]);

      // Draft continuation requests: debounce after a pause, cancel on every further keystroke.
      const sentRef = React.useRef({ sessionId: '', draft: '' });
      const timerRef = React.useRef(null);
      const hasHistoryMatch = historySuffixText !== null;
      React.useEffect(() => {
        const sent = sentRef.current;
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        if (sent.draft !== '' && (sent.sessionId !== sessionId || sent.draft !== draft)) {
          void postContinue(sent.sessionId, '');
          sentRef.current = { sessionId, draft: '' };
        }
        const canCall = enabled && ui.draftContinuation === true && !running && draft.trim() !== '' && !hasHistoryMatch && !acceptSuppressed;
        if (!canCall) return undefined;
        const cur = sentRef.current;
        if (cur.sessionId === sessionId && cur.draft === draft) return undefined;
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          sentRef.current = { sessionId, draft };
          void postContinue(sessionId, draft);
        }, INLINE_DEBOUNCE_MS);
        return () => {
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
          }
        };
      }, [draft, sessionId, enabled, ui.draftContinuation, running, hasHistoryMatch, acceptSuppressed]);
      React.useEffect(() => () => {
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        const sent = sentRef.current;
        if (sent.draft !== '') void postContinue(sent.sessionId, '');
        sentRef.current = { sessionId: '', draft: '' };
      }, []);

      // Keyboard handling.
      const claim = React.useRef(null);
      claim.current = placeholderVisible
        ? {
            mode: 'placeholder',
            accept: () => {
              suppressDraftRef.current = chosen;
              if (typeof inputActions?.setDraft === 'function') inputActions.setDraft(chosen);
            },
            cycle: (step) => {
              // Tab only cycles prediction candidates; it never accepts or fills.
              // With a single candidate there is nothing else to show.
              if (count <= 1) return;
              setPicked({ key: itemKey, index: cycleIndex(index, count, step) });
            },
            dismiss: () => setDismissed({ key: itemKey, on: true }),
          }
        : inlineVisible
          ? {
              mode: 'inline',
              accept: () => {
                const nextDraft = draft + suffix;
                // Do not chain another completion onto the just-accepted draft.
                suppressDraftRef.current = nextDraft;
                if (typeof inputActions?.setDraft === 'function') inputActions.setDraft(nextDraft);
              },
              dismiss: () => setDismissDraft(draft),
            }
          : null;

      React.useEffect(() => {
        const onKeyDown = (event) => {
          const active = claim.current;
          if (active === null || event.defaultPrevented || event.isComposing) return;
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          if (!inComposer(event.target)) return;
          if (active.mode === 'inline') {
            if (event.key === 'Tab' && !event.shiftKey) {
              event.preventDefault();
              event.stopPropagation();
              active.accept();
              return;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              active.dismiss();
            }
            return;
          }
          if (event.key === 'Tab') {
            event.preventDefault();
            event.stopPropagation();
            active.cycle(event.shiftKey ? -1 : 1);
            return;
          }
          if (event.shiftKey) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            setTimeout(() => active.accept(), 0);
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            active.dismiss();
          }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
      }, []);

      // Placeholder-seat alignment: measure where the host actually paints its placeholder.
      const ghostRef = React.useRef(null);
      React.useLayoutEffect(() => {
        if (!placeholderVisible) return;
        const el = ghostRef.current;
        if (!el) return;
        try {
          const card = typeof el.closest === 'function' ? el.closest('[data-composer-card]') : null;
          const placeholder = card ? card.querySelector('[data-composer-placeholder]') : null;
          const parent = el.offsetParent;
          if (!placeholder || !parent) return;
          const pr = placeholder.getBoundingClientRect();
          const br = parent.getBoundingClientRect();
          if (pr.width <= 0 || pr.height <= 0) return;
          const placeholderStyle = window.getComputedStyle(placeholder);
          // Typography comes from the text the user actually types (the paragraph
          // inside the editor), so placeholder prediction, typed text and inline
          // completion share the same font metrics; only the colour differs.
          const editor = card.querySelector('[data-composer-input]');
          const textHost = (editor && (editor.querySelector('p') || editor.firstElementChild || editor)) || placeholder;
          const textStyle = window.getComputedStyle(textHost);
          for (const prop of ['fontFamily', 'fontSize', 'lineHeight', 'fontWeight', 'letterSpacing']) {
            const value = textStyle[prop];
            if (value) el.style[prop] = value;
          }
          const placeholderColor = placeholderStyle.color;
          if (placeholderColor) el.style.color = placeholderColor;
          el.style.top = `${pr.top - br.top}px`;
          el.style.left = `${pr.left - br.left}px`;
          el.style.right = 'auto';
          el.style.width = `${pr.width}px`;
        } catch {
          // keep static fallback
        }
      }, [placeholderVisible, chosen]);

      // Inline alignment: put the suffix right after the caret, using the same
      // font metrics as the typed text and correcting the vertical offset by
      // comparing the real glyph boxes of the last typed character and the ghost.
      const inlineRef = React.useRef(null);
      React.useLayoutEffect(() => {
        if (!inlineVisible) return;
        const el = inlineRef.current;
        if (!el) return;
        try {
          const card = typeof el.closest === 'function' ? el.closest('[data-composer-card]') : null;
          const editor = card ? card.querySelector('[data-composer-input]') : null;
          const parent = el.offsetParent;
          if (!editor || !parent) return;
          const br = parent.getBoundingClientRect();
          let caretRect = null;
          let refRect = null;
          let styleHost = null;
          const selection = window.getSelection ? window.getSelection() : null;
          if (selection && selection.rangeCount > 0) {
            const range = selection.getRangeAt(0);
            if (range.collapsed && editor.contains(range.startContainer)) {
              const rr = range.getBoundingClientRect();
              if (rr && (rr.left !== 0 || rr.top !== 0 || rr.height !== 0 || rr.width !== 0)) {
                caretRect = rr;
                const node = range.startContainer;
                const offset = range.startOffset;
                if (node && node.nodeType === 3) {
                  if (node.parentElement) styleHost = node.parentElement;
                  if (offset > 0) {
                    try {
                      const r2 = document.createRange();
                      r2.setStart(node, offset - 1);
                      r2.setEnd(node, offset);
                      const rr2 = r2.getBoundingClientRect();
                      if (rr2 && rr2.height > 0) refRect = rr2;
                    } catch {
                      // no reference glyph
                    }
                  }
                } else if (node && node.nodeType === 1) {
                  styleHost = node;
                }
              }
            }
          }
          if (!caretRect) {
            const range = document.createRange();
            range.selectNodeContents(editor);
            range.collapse(false);
            const rr = range.getBoundingClientRect();
            if (rr && (rr.left !== 0 || rr.top !== 0 || rr.height !== 0)) caretRect = rr;
          }
          if (!caretRect) return;
          if (!styleHost || !editor.contains(styleHost)) styleHost = editor.querySelector('p') || editor;
          const cs = window.getComputedStyle(styleHost);
          for (const prop of ['fontFamily', 'fontSize', 'lineHeight', 'fontWeight', 'letterSpacing']) {
            if (cs[prop]) el.style[prop] = cs[prop];
          }
          el.style.left = `${Math.round(caretRect.left - br.left)}px`;
          let top = Math.round(caretRect.top - br.top);
          el.style.top = `${top}px`;
          // Single-line only: if the full completion would not fit on the rest of the
          // current line (it would have to wrap onto the next line), do not show it.
          const measure = el.querySelector('.dsh-gn-measure');
          // Use the nearest block element inside the editor (not an inline token
          // span) as the line-width reference, bounded by the editor itself.
          let block = styleHost;
          try {
            const p = styleHost.closest ? styleHost.closest('p, [data-composer-input]') : null;
            if (p && editor.contains(p)) block = p;
          } catch {
            // keep styleHost
          }
          const hostRect = block.getBoundingClientRect();
          const blockCs = window.getComputedStyle(block);
          const editorCs = window.getComputedStyle(editor);
          const editorRect = editor.getBoundingClientRect();
          const rightEdge = Math.min(
            hostRect.right - (parseFloat(blockCs.paddingRight) || 0) - (parseFloat(blockCs.borderRightWidth) || 0),
            editorRect.right - (parseFloat(editorCs.paddingRight) || 0),
          );
          const available = rightEdge - caretRect.left;
          const ghostWidth = measure ? Math.max(measure.getBoundingClientRect().width, measure.scrollWidth || 0) : 0;
          if (!(ghostWidth > 0) || !(available > 0) || ghostWidth > available + 0.5) {
            el.style.visibility = 'hidden';
            return;
          }
          // Measure the ghost's glyph box and align its bottom with the last typed
          // character's glyph box. This absorbs line-height / baseline differences.
          const span = el.querySelector('.dsh-gn-text');
          if (span && span.firstChild) {
            try {
              const gr = document.createRange();
              gr.selectNodeContents(span);
              const gRect = gr.getBoundingClientRect();
              // Only correct against a single-line glyph box; a wrapped block would move the whole ghost a line up.
              if (gRect.height > 0 && gRect.height <= (caretRect.height || 30) * 1.8) {
                const ref = refRect && refRect.height > 0 ? refRect : caretRect;
                const delta = ref.bottom - gRect.bottom;
                if (Number.isFinite(delta) && Math.abs(delta) <= 24) {
                  top += Math.round(delta);
                  el.style.top = `${top}px`;
                }
              }
            } catch {
              // keep the caret-top placement
            }
          }
          el.style.visibility = 'visible';
        } catch {
          // leave hidden if geometry cannot be measured
        }
      }, [inlineVisible, suffix, draft, typedSuffix]);

      if (!placeholderVisible && !inlineVisible) return null;

      if (inlineVisible) {
        return h(
          'div',
          {
            ref: inlineRef,
            className: 'dsh-gn-ghost dsh-gn-inline',
            'data-ghost-next': 'inline',
            'aria-hidden': true,
          },
          h('style', { key: 'style', dangerouslySetInnerHTML: { __html: GHOST_CSS } }),
          h('span', {
            key: 'measure',
            className: 'dsh-gn-text dsh-gn-measure',
            'aria-hidden': true,
            style: { position: 'absolute', left: 0, top: 0, display: 'inline-block', visibility: 'hidden', pointerEvents: 'none', whiteSpace: 'pre', overflow: 'visible', maxHeight: 'none', maxWidth: 'none' },
          }, suffix),
          h('span', { key: 'text', className: 'dsh-gn-text', style: { display: 'inline', overflow: 'visible', maxHeight: 'none', whiteSpace: 'pre' } }, typedSuffix),
        );
      }

      const children = [
        h('style', { key: 'style', dangerouslySetInnerHTML: { __html: GHOST_CSS } }),
        h('span', { key: 'text', className: 'dsh-gn-text' }, typedChosen),
      ];
      if (ui.showKeyHint === true && !streamingNow && typingDone) {
        // Tab only cycles candidates (for a single one it just stays put); Enter fills.
        // Hints: one candidate → “Tab”; two+ → “Tab 1/2”, “Tab 1/3”, … always with ↵.
        children.push(h('span', { key: 'tab', className: 'dsh-gn-key' }, hintLabel(index, count)));
        children.push(h('span', { key: 'enter', className: 'dsh-gn-key' }, '↵'));
      }
      return h(
        'div',
        {
          ref: ghostRef,
          className: 'dsh-gn-ghost',
          'data-ghost-next': 'ghost',
          'data-ghost-next-session': sessionId,
          'data-ghost-next-index': String(index),
          'data-ghost-next-count': String(count),
          'data-ghost-next-streaming': streamingNow ? '1' : '0',
          'aria-hidden': true,
        },
        children,
      );
    }

    // ───────────────────────────── settings page ─────────────────────────────

    function Switch({ checked, onChange, label }) {
      return h(
        'button',
        {
          type: 'button',
          className: 'gn-switch',
          role: 'switch',
          'aria-checked': checked === true,
          'aria-label': label,
          'data-on': checked === true ? 'true' : 'false',
          onClick: () => onChange(!(checked === true)),
        },
        h('span', { className: 'gn-knob' }),
      );
    }

    function Row({ label, hint, control }) {
      return h('div', { className: 'gn-row' },
        h('div', { className: 'gn-row-text' }, h('p', { className: 'gn-row-label' }, label), h('p', { className: 'gn-row-hint' }, hint)),
        control,
      );
    }

    function StackRow({ label, hint, control }) {
      return h('div', { className: 'gn-row-stack' },
        h('div', { className: 'gn-stack-line' },
          h('p', { className: 'gn-row-label' }, label),
          h('div', { className: 'gn-stack-control' }, control),
        ),
        h('p', { className: 'gn-row-hint' }, hint),
      );
    }

    function SettingsPage() {
      const [settings, setSettings] = React.useState(null);
      const [error, setError] = React.useState('');
      const [busy, setBusy] = React.useState('');
      const speedTimer = React.useRef(null);
      React.useEffect(() => () => {
        if (speedTimer.current !== null) clearTimeout(speedTimer.current);
      }, []);

      React.useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const response = await fetch(`${API}/settings`, { cache: 'no-store', credentials: 'same-origin' });
            const data = await response.json();
            if (!alive) return;
            if (data && data.ok) setSettings(data.settings);
            else setError(String(data?.error || '读取设置失败'));
          } catch (e) {
            if (alive) setError('读取设置失败：无法连接到插件接口');
          }
        })();
        return () => { alive = false; };
      }, []);

      const save = async (patch) => {
        setError('');
        setBusy(Object.keys(patch).join(','));
        const previous = settings;
        setSettings((cur) => ({ ...(cur || {}), ...patch }));
        try {
          const response = await fetch(`${API}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(patch),
          });
          const data = await response.json();
          if (!data || data.ok !== true) throw new Error(String(data?.error || '保存失败'));
          setSettings(data.settings);
        } catch (e) {
          setSettings(previous);
          setError('保存失败：' + String(e?.message || e));
        } finally {
          setBusy('');
        }
      };

      if (settings === null) {
        return h('div', { className: 'gn-page' }, h('style', { dangerouslySetInnerHTML: { __html: PAGE_CSS } }),
          h('div', { className: 'gn-loading' }, error || '正在读取设置…'));
      }

      const on = (key) => settings[key] === true;
      const toggle = (key) => save({ [key]: !on(key) });
      const speedNow = Number.isFinite(settings.typewriterMs) ? Math.max(0, Math.min(200, Math.round(settings.typewriterMs))) : 20;
      const changeSpeed = (value) => {
        const v = Math.max(0, Math.min(200, Math.round(Number(value) || 0)));
        setSettings((cur) => ({ ...(cur || {}), typewriterMs: v }));
        if (speedTimer.current !== null) clearTimeout(speedTimer.current);
        speedTimer.current = setTimeout(() => {
          speedTimer.current = null;
          void save({ typewriterMs: v });
        }, 350);
      };
      return h(
        'div',
        { className: 'gn-page' },
        h('style', { dangerouslySetInnerHTML: { __html: PAGE_CSS } }),
        h('div', { className: 'gn-head' },
          h('h1', { className: 'gn-title' }, '下一句预测', h('span', { className: 'gn-badge' }, 'Ghost Next')),
          h('p', { className: 'gn-sub' }, '在输入框里预测你的下一句话；所有开关即时生效。'),
        ),
        error ? h('div', { className: 'gn-error' }, error) : null,

        h('div', { className: 'gn-groups' },
        h('div', { className: 'gn-group' },
          h('div', { className: 'gn-group-title' }, '预测与显示'),
          h('div', { className: 'gn-card' },
            h(Row, {
              label: '预测启用',
              hint: '每轮回答后预测下一句；关闭即不再请求模型。',
              control: h(Switch, { checked: on('enabled'), onChange: () => toggle('enabled'), label: '预测启用' }),
            }),
            h(Row, {
              label: '流式逐字',
              hint: '灰字逐字浮现；关闭则整句一次显示。',
              control: h(Switch, { checked: on('streaming'), onChange: () => toggle('streaming'), label: '流式逐字' }),
            }),
            h(StackRow, {
              label: '逐字速度',
              hint: '每个字的间隔，越大越慢；0 = 直接整句显示。松手后生效。',
              control: [
                h('input', {
                  key: 'range',
                  type: 'range',
                  min: 0,
                  max: 100,
                  step: 1,
                  value: speedNow,
                  className: 'gn-range',
                  'aria-label': '逐字速度',
                  onChange: (e) => changeSpeed(e.target.value),
                }),
                h('span', { key: 'val', className: 'gn-range-val' }, speedNow === 0 ? '立即整句' : `${speedNow} ms/字`),
              ],
            }),
            h(Row, {
              label: '显示按键提示',
              hint: '灰字末尾显示 Tab / ↵ 键帽。',
              control: h(Switch, { checked: on('showKeyHint'), onChange: () => toggle('showKeyHint'), label: '显示按键提示' }),
            }),
            h(Row, {
              label: '候选条数',
              hint: '每条预测最多 48 字；多条时用 Tab / Shift+Tab 切换。',
              control: h('div', { className: 'gn-seg' },
                ...[1, 2, 3].map((n) =>
                  h('button', {
                    key: n,
                    type: 'button',
                    className: 'gn-seg-btn',
                    'data-on': settings.candidates === n ? 'true' : 'false',
                    onClick: () => save({ candidates: n }),
                  }, String(n)),
                ),
              ),
            }),
          ),
        ),

        h('div', { className: 'gn-group' },
          h('div', { className: 'gn-group-title' }, '草稿与历史'),
          h('div', { className: 'gn-card' },
            h(Row, {
              label: '草稿续写',
              hint: '停顿约 0.5 秒后补全半句话，Tab 接受；会额外调用一次模型。',
              control: h(Switch, { checked: on('draftContinuation'), onChange: () => toggle('draftContinuation'), label: '草稿续写' }),
            }),
            h(Row, {
              label: '历史前缀补全',
              hint: '命中本会话发过的内容时即时补全，不调用模型。',
              control: h(Switch, { checked: on('historyPrefix'), onChange: () => toggle('historyPrefix'), label: '历史前缀补全' }),
            }),
          ),
        ),
        ),

        h('div', { className: 'gn-notes' },
          h('p', { className: 'gn-foot' }, '空输入框：Tab / Shift+Tab 切候选 · Enter 填入草稿（再按 Enter 发送）· Esc 忽略；灰字续写时 Tab 接受。'),
          h('p', { className: 'gn-foot' }, busy ? '正在保存…' : '更多参数（超时、候选字数上限等）可在 cordis.patch.yml 的 ghost-next 行中调整。'),
        ),
      );
    }

    // ───────────────────────────── plugin entry ─────────────────────────────

    return {
      inject: ['slots', 'remote'],
      __test: { clipSuffix, historySuffix, cycleIndex, hintLabel, remoteSettings },
      apply(ctx) {
        const readSettings = () => remoteSettings(ctx);
        ctx.slots.inject('conversation.input.overlay', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.overlay',
              id: 'ghost-next',
              order: 90,
              label: 'Ghost Next',
            },
            (props) => h(GhostNext, { ...props, readSettings }),
          ),
        );
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'ghost-next', order: 30, label: '下一句预测' },
            () => h(SettingsPage),
          ),
        );
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            { name: 'plugins.bundle.config', key: 'dsh-ghost-next' },
            () => h(SettingsPage),
          ),
        );
      },
    };
  },
});
