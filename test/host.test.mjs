import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'ghost-next-test-'));
process.env.DSH_HOME = home;

const { apply, Config, sanitizeSettingsPatch } = await import('../index.js');

class FakeReq {
  constructor(method, url, body) {
    this.method = method;
    this.url = url;
    this.body = body === undefined ? undefined : JSON.stringify(body);
    this.socket = { remoteAddress: '127.0.0.1' };
    this.headers = {};
  }
  async *[Symbol.asyncIterator]() {
    if (this.body !== undefined) yield Buffer.from(this.body);
  }
}
class FakeRes {
  constructor() {
    this.status = 0;
    this.headers = null;
    this.body = '';
  }
  writeHead(status, headers) {
    this.status = status;
    this.headers = headers || {};
  }
  end(chunk) {
    if (chunk) this.body += String(chunk);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, ms = 2500) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return true;
    await sleep(10);
  }
  return false;
}

function makeHarness(reply, options = {}) {
  // Fresh mirror for every scenario so restored cache state cannot leak between tests.
  rmSync(join(home, 'ghost-next', 'cache.json'), { force: true });
  const listeners = new Map();
  const updates = [];
  const routes = new Map();
  const sessions = new Map();
  const requests = [];
  const disposers = [];
  const effectLabels = [];
  let disposed = false;
  let calls = 0;
  const llm = {
    stream(request) {
      calls += 1;
      requests.push(request);
      const out = typeof reply === 'function' ? reply() : reply;
      if (out && typeof out[Symbol.asyncIterator] === 'function') return out;
      return (async function* () {
        yield { type: 'text-delta', text: out };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
    async resolveModelInfo() {
      return { reasoning: { efforts: [] } };
    },
  };
  const ctx = {
    logger: { warn() {} },
    root: null,
    llm,
    sessions: {
      list: () => [...sessions.values()],
      get: (id) => sessions.get(id),
    },
    settings: {
      async update(ns, patch) {
        updates.push({ ns, patch });
      },
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
      return () => {
        const list = listeners.get(name);
        if (!list) return;
        const index = list.indexOf(fn);
        if (index >= 0) list.splice(index, 1);
      };
    },
    get(name) {
      if (name === 'llm') return llm;
      if (name === 'sessions') return ctx.sessions;
      if (name === 'sessionProjections') return options.projections;
      return undefined;
    },
    effect(execute, label) {
      effectLabels.push(label);
      const disposer = execute();
      if (typeof disposer === 'function') disposers.push(disposer);
      return () => {};
    },
    inject(deps, cb) {
      if (Array.isArray(deps) && deps.includes('webServer')) {
        cb({
          webServer: {
            register(route) {
              routes.set(route.path, route.handler);
              return () => {
                if (routes.get(route.path) === route.handler) routes.delete(route.path);
              };
            },
          },
          connection: { admit: () => undefined },
          effect: (fn) => {
            try {
              const disposer = fn();
              if (typeof disposer === 'function') disposers.push(disposer);
            } catch {
              // ignore
            }
            return () => {};
          },
          get: () => undefined,
        });
      }
    },
  };
  if (options.directProjectionThrows) {
    Object.defineProperty(ctx, 'sessionProjections', {
      configurable: true,
      get() {
        throw new Error('cannot get property "sessionProjections" without inject');
      },
    });
  }
  apply(ctx, {});
  const emit = (event, session) => {
    if (disposed) return;
    for (const fn of [...(listeners.get('session/event') ?? [])]) fn(session, event);
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };
  const call = async (path, method, query = '', body) => {
    const handler = routes.get(path);
    if (!handler) throw new Error('no route ' + path);
    const res = new FakeRes();
    handler(new FakeReq(method, path + query, body), res);
    await sleep(40);
    let json = null;
    try {
      json = JSON.parse(res.body);
    } catch {
      // not JSON
    }
    return { status: res.status, body: res.body, json };
  };
  return { updates, emit, calls: () => calls, sessions, routes, call, requests, effects: effectLabels, dispose };
}

function makeSession(id = 's-test') {
  return {
    id,
    header: {},
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    log: [
      {
        type: 'user/message',
        data: { content: [{ type: 'text', text: '帮我把登录页的 bug 修好，并且补上对应的测试用例，然后告诉我改了哪些文件。' }], source: { kind: 'user' } },
      },
      {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '登录页的 bug 已经修好了，并补充了两个测试用例，改动在 login.tsx 和 login.test.ts。' }] } },
      },
    ],
  };
}

test('after a completed turn the host publishes cleaned candidates', async () => {
  const h = makeHarness('继续把剩下的测试补完\n先跑一遍全量测试\n暂时不用提交');
  const session = makeSession();
  h.emit({ type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } }, session);
  assert.ok(await waitFor(() => h.updates.length > 0), 'a publish happened');
  const { ns, patch } = h.updates[0];
  assert.equal(ns, 'ghost-next');
  const payload = JSON.parse(patch.hint);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].sessionId, 's-test');
  assert.deepEqual(payload.items[0].candidates, ['继续把剩下的测试补完', '先跑一遍全量测试', '暂时不用提交']);
  assert.equal(payload.items[0].turn, 7);
  assert.equal(payload.ui.showKeyHint, false);
  assert.equal(payload.ui.streaming, true);
  assert.equal(h.calls(), 1);
});

test('turn/start clears the suggestion and publishes the removal', async () => {
  const h = makeHarness('继续把剩下的测试补完\n先跑一遍全量测试');
  const session = makeSession();
  h.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, session);
  assert.ok(await waitFor(() => h.updates.length >= 1));
  h.emit({ type: 'turn/start', data: { turn: 2 } }, session);
  assert.ok(await waitFor(() => h.updates.length >= 2), 'removal was published');
  const payload = JSON.parse(h.updates.at(-1).patch.hint);
  assert.equal(payload.items.length, 0);
});

test('an incomplete turn and duplicate events do not call the model again', async () => {
  const h = makeHarness('继续把剩下的测试补完');
  const session = makeSession();
  h.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, session);
  h.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, session);
  h.emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted' } } }, session);
  await waitFor(() => h.updates.length > 0);
  await sleep(100);
  assert.equal(h.calls(), 1);
});

test('a skip verdict leaves the previous suggestion alone', async () => {
  const h = makeHarness('<skip>');
  const session = makeSession();
  h.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, session);
  await sleep(150);
  assert.equal(h.updates.length, 0);
  assert.equal(h.calls(), 1);
});

test('Config exposes the documented defaults', () => {
  const resolved = Config({});
  const value = (x) => (x && typeof x === 'object' && typeof x.get === 'function' ? x.get() : x);
  assert.equal(value(resolved.timeoutMs), 30000);
  assert.equal(value(resolved.candidates), 3);
  assert.equal(value(resolved.showKeyHint), false);
  assert.equal(value(resolved.enabled), true);
  assert.equal(value(resolved.streaming), true);
  assert.equal(value(resolved.draftContinuation), true);
  assert.equal(value(resolved.historyPrefix), true);
  assert.equal(value(resolved.typewriterMs), 20);
  assert.equal(value(resolved.maxChars), 48);
  assert.equal(value(resolved.maxInlineChars), 24);
});

test('the state API exposes ui, final item and human history for one session', async () => {
  const h = makeHarness('继续把剩下的测试补完\n先跑一遍全量测试');
  const session = makeSession('s-state');
  h.sessions.set('s-state', session);
  h.emit({ type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } }, session);
  assert.ok(await waitFor(() => h.updates.length > 0));
  const r = await h.call('/ghost-next/state', 'GET', '?sessionId=s-state');
  assert.equal(r.status, 200);
  assert.equal(r.json.ui.enabled, true);
  assert.equal(r.json.ui.typewriterMs, 20);
  assert.equal(r.json.ui.maxChars, 48);
  assert.equal(r.json.ui.maxInlineChars, 24);
  assert.equal(r.json.item.sessionId, undefined);
  assert.deepEqual(r.json.item.candidates, ['继续把剩下的测试补完', '先跑一遍全量测试']);
  assert.equal(r.json.item.streaming, false);
  assert.ok(r.json.history[0].startsWith('帮我把登录页'));
  assert.equal((await h.call('/ghost-next/state', 'GET', '')).status, 400);
  assert.equal((await h.call('/ghost-next/state', 'POST', '?sessionId=x')).status, 405);
});

test('streaming preview shows the first line growth before the final candidates', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = makeHarness(async function* () {
    yield { type: 'text-delta', text: '继续把剩下的' };
    await gate;
    yield { type: 'text-delta', text: '测试补完\n先跑一遍全量测试' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const session = makeSession('s-stream');
  h.sessions.set('s-stream', session);
  h.emit({ type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } }, session);
  assert.ok(await waitFor(() => h.routes.has('/ghost-next/state')));
  await sleep(30);
  const mid = await h.call('/ghost-next/state', 'GET', '?sessionId=s-stream');
  assert.equal(mid.json.item.streaming, true);
  assert.deepEqual(mid.json.item.candidates, ['继续把剩下的']);
  release();
  assert.ok(await waitFor(() => h.updates.length > 0));
  const end = await h.call('/ghost-next/state', 'GET', '?sessionId=s-stream');
  assert.equal(end.json.item.streaming, false);
  assert.deepEqual(end.json.item.candidates, ['继续把剩下的测试补完', '先跑一遍全量测试']);
});

test('draft continuation streams into inline state and is cancelled on an empty draft', async () => {
  const h = makeHarness('，顺便帮我跑一遍测试\n后续不应出现');
  const session = makeSession('s-inline');
  h.sessions.set('s-inline', session);
  assert.ok(await waitFor(() => h.routes.has('/ghost-next/continue')));
  const start = await h.call('/ghost-next/continue', 'POST', '', { sessionId: 's-inline', draft: '帮我把这个功能做完' });
  assert.equal(start.status, 200);
  assert.equal(start.json.active, true);
  let state;
  for (let i = 0; i < 30; i += 1) {
    state = await h.call('/ghost-next/state', 'GET', '?sessionId=s-inline');
    if (state.json.inline && state.json.inline.done) break;
    await sleep(30);
  }
  assert.equal(state.json.inline.draft, '帮我把这个功能做完');
  assert.equal(state.json.inline.text, '，顺便帮我跑一遍测试');
  assert.equal(state.json.inline.done, true);
  const cancel = await h.call('/ghost-next/continue', 'POST', '', { sessionId: 's-inline', draft: '' });
  assert.equal(cancel.json.active, false);
  const after = await h.call('/ghost-next/state', 'GET', '?sessionId=s-inline');
  assert.equal(after.json.inline, null);
});

test('draft continuation uses the shorter maxInlineChars budget', async () => {
  const long = '，这部分是模型给出的非常长的续写内容，需要被统一的最大字数限制截短，而不是把整段补全都塞进输入框里面去。';
  const h = makeHarness(long);
  const session = makeSession('s-inline-cap');
  h.sessions.set('s-inline-cap', session);
  assert.ok(await waitFor(() => h.routes.has('/ghost-next/continue')));
  await h.call('/ghost-next/continue', 'POST', '', { sessionId: 's-inline-cap', draft: '帮我把这个做完' });
  let state;
  for (let i = 0; i < 30; i += 1) {
    state = await h.call('/ghost-next/state', 'GET', '?sessionId=s-inline-cap');
    if (state.json.inline && state.json.inline.done) break;
    await sleep(30);
  }
  assert.ok(state.json.inline.text.length > 0);
  assert.ok([...state.json.inline.text].length <= 24, 'continuation stays within maxInlineChars=24');
  // Cut before the clause comma: no dangling ，、；： at the end.
  assert.equal(state.json.inline.text, '，这部分是模型给出的非常长的续写内容');
  assert.ok(!/[，,、；;：:]$/.test(state.json.inline.text));
});

test('settings API validates and saves toggles', async () => {
  const h = makeHarness('一句');
  assert.ok(await waitFor(() => h.routes.has('/ghost-next/settings')));
  const before = await h.call('/ghost-next/settings', 'GET');
  assert.equal(before.json.settings.streaming, true);
  const saved = await h.call('/ghost-next/settings', 'POST', '', { streaming: false, candidates: 99, bogus: 'x' });
  assert.equal(saved.status, 200);
  const update = h.updates.at(-1);
  assert.deepEqual(update.patch, { streaming: false, candidates: 3 });
  const bad = await h.call('/ghost-next/settings', 'POST', '', { bogus: true });
  assert.equal(bad.status, 400);
});

test('sanitizeSettingsPatch keeps only known fields with ranges', () => {
  assert.deepEqual(sanitizeSettingsPatch({ streaming: false, candidates: 0, maxChars: 9999, enabled: 'yes', model: 3 }), {
    streaming: false,
    candidates: 1,
    maxChars: 500,
  });
  assert.deepEqual(sanitizeSettingsPatch({ historyPrefix: true, draftContinuation: false, reasoningEffort: 'low' }), {
    historyPrefix: true,
    draftContinuation: false,
    reasoningEffort: 'low',
  });
  assert.deepEqual(sanitizeSettingsPatch(null), {});
  assert.deepEqual(sanitizeSettingsPatch({ typewriterMs: 500 }), { typewriterMs: 200 });
  assert.deepEqual(sanitizeSettingsPatch({ typewriterMs: -5 }), { typewriterMs: 0 });
  assert.deepEqual(sanitizeSettingsPatch({ typewriterMs: 'fast' }), {});
  assert.deepEqual(sanitizeSettingsPatch({ maxInlineChars: 999 }), { maxInlineChars: 200 });
  assert.deepEqual(sanitizeSettingsPatch({ maxInlineChars: 0 }), { maxInlineChars: 4 });
});

test('DSH 0.4: optional projections are read via ctx.get even when direct property access throws', async () => {
  const projections = {
    stateOf(session, key) {
      if (key === 'goal') return { current: { goal: { objective: '把 Ghost Next 兼容性修好' } } };
      if (key === 'title') return '兼容性回归';
      if (key === 'todos') return [{ content: '更新 engines.dsh 范围', status: 'in_progress' }];
      return undefined;
    },
  };
  const h = makeHarness('继续验证', { projections, directProjectionThrows: true });
  const session = makeSession('s-04-projection');
  h.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, session);
  assert.ok(await waitFor(() => h.requests.length > 0));
  const prompt = h.requests[0].messages[0].content.map((b) => b.text).join('\n');
  assert.ok(prompt.includes('Main goal: 把 Ghost Next 兼容性修好'));
  assert.ok(prompt.includes('Session topic: 兼容性回归'));
  assert.ok(prompt.includes('更新 engines.dsh 范围'));
  h.dispose();
});

test('lifecycle cleanup is registered through ctx.effect and removes routes and listeners on dispose', async () => {
  const h = makeHarness('一句');
  assert.ok(h.routes.has('/ghost-next/state'));
  assert.ok(h.effects.includes('ghost-next: lifecycle'), 'host registered a Cordis effect for teardown');
  h.dispose();
  assert.equal(h.routes.has('/ghost-next/state'), false);
  h.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, makeSession('s-after-dispose'));
  await sleep(80);
  assert.equal(h.calls(), 0);
});
