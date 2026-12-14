/**
 * dsh-ghost-next — Client half.
 *
 * Renders the next-message suggestion in the composer's own placeholder seat:
 * same position, same font, same gray as the native placeholder; hides the
 * native placeholder while shown. No glow, no shadow, no fade.
 *
 * Keys (while the ghost is visible and the caret is in the composer):
 *   Tab / Shift+Tab  cycle candidates (fills the draft when there is only one)
 *   Enter            fill the draft; press Enter again to send
 *   Esc              dismiss until the composer is used or a new turn starts
 */
window.__ModuleLoader__.load({
  id: 'dsh-ghost-next',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NAMESPACE = 'ghost-next';
    const CHANNEL = 'hint';
    const POLL_MS = 1000;

    function unwrap(response) {
      let node = response;
      for (let depth = 0; depth < 4; depth += 1) {
        if (typeof node !== 'object' || node === null) return void 0;
        if (Array.isArray(node.namespaces)) return node;
        if (node.ok === true) { node = node.value; continue; }
        if ('result' in node) { node = node.result; continue; }
        if ('value' in node) { node = node.value; continue; }
        return void 0;
      }
      return void 0;
    }

    function readPayload(raw) {
      try {
        const parsed = JSON.parse(raw);
        return parsed && Array.isArray(parsed.items) ? parsed : null;
      } catch {
        return null;
      }
    }

    const CSS = [
      '.dsh-gn-ghost{position:absolute;top:12px;left:14px;right:12px;display:flex;align-items:baseline;gap:8px;font-family:var(--dsw-font-family);font-size:inherit;line-height:inherit;color:var(--dsw-alias-label-caption,var(--dsw-alias-label-secondary));pointer-events:none;user-select:none;z-index:1}',
      '.dsh-gn-text{flex:1 1 auto;min-width:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden;white-space:normal;word-break:break-word;overflow-wrap:anywhere;max-height:calc(2 * (24px + var(--dsh-content-font-delta,0px)))}',
      '.dsh-gn-key{flex:none;border:.5px solid var(--dsw-alias-border-l2);border-radius:4px;padding:0 5px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
      '[data-composer-card]:has([data-ghost-next]) [data-composer-placeholder]{visibility:hidden}',
      '[data-composer-card]:has([data-ghost-next]) [data-composer-input] p:last-child:after{visibility:hidden}',
    ].join('');

    function inComposer(target) {
      if (target === null || target === undefined || target.isContentEditable !== true) return false;
      if (typeof target.closest === 'function' && target.closest('[data-composer-card]') !== null) return true;
      return document.querySelector('[data-composer-card]') === null;
    }

    function GhostNext(props) {
      const { useInput, inputActions, sessionId, useSession, readSettings } = props;
      const input = typeof useInput === 'function' ? useInput((state) => state) : undefined;
      const running = typeof useSession === 'function' ? useSession((snapshot) => snapshot?.running === true) : false;
      const [remoteState, setRemoteState] = React.useState({ raw: '', enabled: undefined, showKeyHint: false });

      React.useEffect(() => {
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
              const hintRaw = row?.value?.[CHANNEL];
              const raw = typeof hintRaw === 'string' ? hintRaw : '';
              const enabled = row ? row.value?.enabled !== false : undefined;
              const showKeyHint = row?.value?.showKeyHint === true;
              if (alive) {
                setRemoteState((prev) =>
                  prev.raw === raw && prev.enabled === enabled && prev.showKeyHint === showKeyHint ? prev : { raw, enabled, showKeyHint },
                );
              }
            }
          } catch {
            // settings not ready yet
          }
          reading = false;
          if (alive) {
            const interval = document.visibilityState === 'hidden' ? POLL_MS * 5 : POLL_MS;
            timer = setTimeout(tick, interval);
          }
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
      }, []);

      const payload = React.useMemo(() => readPayload(remoteState.raw), [remoteState.raw]);
      const item = payload?.items?.find((entry) => entry?.sessionId === sessionId);
      const candidates = Array.isArray(item?.candidates)
        ? item.candidates.filter((c) => typeof c === 'string' && c.trim() !== '')
        : [];
      const key = `${sessionId}:${item?.rev ?? ''}:${item?.turn ?? ''}`;
      const [picked, setPicked] = React.useState({ key: '', index: 0 });
      const count = candidates.length;
      const index = picked.key === key && count > 0 ? ((picked.index % count) + count) % count : 0;
      const chosen = candidates[index] ?? '';
      const [dismissed, setDismissed] = React.useState({ key: '', on: false });
      const dismissedNow = dismissed.key === key && dismissed.on;

      const draft = typeof input?.draft === 'string' ? input.draft : '';
      const plain = input === undefined || input.phase === undefined || input.phase === 'plain';
      const empty = draft === '' && plain && (input?.attachmentIds?.length ?? 0) === 0;
      const enabled = remoteState.enabled !== false;
      // While the app is still waiting for the first settings response we stay hidden.
      const visible = enabled && remoteState.enabled !== undefined && count > 0 && chosen !== '' && !running && empty && !dismissedNow;

      // An ignored suggestion comes back once the composer is used again or a new turn starts.
      React.useEffect(() => {
        if (running || !empty) setDismissed((d) => (d.on ? { key: d.key, on: false } : d));
      }, [running, empty]);

      // Reset the picked candidate when the suggestion changes for this session.
      React.useEffect(() => {
        setPicked((p) => (p.key === key ? p : { key, index: 0 }));
      }, [key]);

      const claim = React.useRef(null);
      claim.current = visible
        ? {
            accept: () => {
              if (typeof inputActions?.setDraft === 'function') inputActions.setDraft(chosen);
            },
            cycle: (step) => {
              if (count <= 1) {
                if (typeof inputActions?.setDraft === 'function') inputActions.setDraft(chosen);
                return;
              }
              setPicked({ key, index: (((index + step) % count) + count) % count });
            },
            dismiss: () => setDismissed({ key, on: true }),
          }
        : null;

      React.useEffect(() => {
        const onKeyDown = (event) => {
          const active = claim.current;
          if (active === null || event.defaultPrevented || event.isComposing) return;
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          if (!inComposer(event.target)) return;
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

      // Align with wherever the host actually paints its native placeholder.
      // The static CSS above is the fallback for layouts where measuring fails.
      const ghostRef = React.useRef(null);
      React.useLayoutEffect(() => {
        if (!visible) return;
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
          el.style.top = `${pr.top - br.top}px`;
          el.style.left = `${pr.left - br.left}px`;
          el.style.right = 'auto';
          el.style.width = `${pr.width}px`;
          for (const prop of ['fontFamily', 'fontSize', 'lineHeight', 'fontWeight', 'letterSpacing', 'color']) {
            const value = window.getComputedStyle(placeholder)[prop];
            if (value) el.style[prop] = value;
          }
        } catch {
          // keep static fallback
        }
      }, [visible, chosen]);

      if (!visible) return null;
      const children = [
        h('style', { key: 'style', dangerouslySetInnerHTML: { __html: CSS } }),
        h('span', { key: 'text', className: 'dsh-gn-text' }, chosen),
      ];
      if (remoteState.showKeyHint) {
        if (count > 1) children.push(h('span', { key: 'tab', className: 'dsh-gn-key' }, `Tab ${index + 1}/${count}`));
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
          'aria-hidden': true,
        },
        children,
      );
    }

    return {
      inject: ['slots', 'remote', 'remote.settings'],
      apply(ctx) {
        const remote = ctx.get('remote');
        const readSettings = () => remote?.settings;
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
      },
    };
  },
});
