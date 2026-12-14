import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'ghost-next-test-'));
process.env.DSH_HOME = home;

const { apply, Config } = await import('../index.js');

function makeHarness(reply) {
  // Fresh mirror for every scenario so restored cache state cannot leak between tests.
  rmSync(join(home, 'ghost-next', 'cache.json'), { force: true });
  const listeners = new Map();
  const updates = [];
  let calls = 0;
  const llm = {
    stream() {
      calls += 1;
      return (async function* () {
        const text = typeof reply === 'function' ? reply() : reply;
        yield { type: 'text-delta', text };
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
    sessions: { list: () => [] },
    settings: {
      async update(ns, patch) {
        updates.push({ ns, patch });
      },
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
      return () => {};
    },
    get(name) {
      if (name === 'llm') return llm;
      if (name === 'sessions') return ctx.sessions;
      return undefined;
    },
    inject() {},
  };
  apply(ctx, {});
  const emit = (event, session) => {
    for (const fn of listeners.get('session/event') ?? []) fn(session, event);
  };
  return { updates, emit, calls: () => calls };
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, ms = 2500) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return true;
    await sleep(10);
  }
  return false;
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
});
