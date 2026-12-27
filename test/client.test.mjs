import test from 'node:test';
import assert from 'node:assert/strict';

let registered = null;
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      registered = definition;
    },
  },
};
await import('../client.js');
const client = registered.factory(() => ({}));
const { clipSuffix, historySuffix, cycleIndex, hintLabel, remoteSettings } = client.__test;

test('client module registers with the package id and exports a factory', () => {
  assert.equal(registered.id, 'dsh-ghost-next');
  assert.equal(typeof client.apply, 'function');
  // Only base services common to DSH 0.3 and 0.4 are hard dependencies; the
  // version-specific settings namespace key is resolved lazily.
  assert.deepEqual(client.inject, ['slots', 'remote']);
});

test('client.apply registers the composer overlay, settings page and bundle config panel', () => {
  const injected = [];
  const registers = [];
  const ctx = {
    get: (name) => (name === 'remote' ? { settings: { describe: async () => ({ namespaces: [] }) } } : undefined),
    slots: {
      inject(name, cb) {
        injected.push(name);
        cb();
      },
      register(options, render) {
        registers.push({ options, render: typeof render });
        return () => {};
      },
    },
  };
  client.apply(ctx);
  assert.deepEqual(injected, ['conversation.input.overlay', 'settings.section', 'plugins.bundle.config']);
  const overlay = registers.find((r) => r.options.name === 'conversation.input.overlay');
  assert.equal(overlay.options.id, 'ghost-next');
  assert.equal(overlay.render, 'function');
  const section = registers.find((r) => r.options.name === 'settings.section');
  assert.equal(section.options.id, 'ghost-next');
  assert.equal(section.options.label, '下一句预测');
  const bundle = registers.find((r) => r.options.name === 'plugins.bundle.config');
  assert.equal(bundle.options.key, 'dsh-ghost-next');
});

test('prediction hint label and cycling semantics', () => {
  assert.equal(hintLabel(0, 1), 'Tab');
  assert.equal(hintLabel(0, 2), 'Tab 1/2');
  assert.equal(hintLabel(1, 2), 'Tab 2/2');
  assert.equal(hintLabel(2, 3), 'Tab 3/3');
  // Tab only cycles; a single candidate stays put (it is never an accept action here).
  assert.equal(cycleIndex(0, 1, 1), 0);
  assert.equal(cycleIndex(0, 1, -1), 0);
  assert.equal(cycleIndex(0, 2, 1), 1);
  assert.equal(cycleIndex(1, 2, 1), 0);
  assert.equal(cycleIndex(0, 3, -1), 2);
  assert.equal(cycleIndex(2, 3, 1), 0);
});

test('inline completions are clipped to the shorter inline budget and single-line', () => {
  const suffix = clipSuffix('看一下dsh-meme的设置页和你的，解释的字可以精简然后字号小点，界面做好看一点。', 24);
  assert.ok([...suffix].length <= 24);
  // Ends on a word (的), never on a dangling comma.
  assert.equal(suffix, '看一下dsh-meme的设置页和你的');
  assert.ok(!/[，,、；;：:]$/.test(suffix));
  const errorSuffix = clipSuffix('个是什么错误，sandboxie-plus，它不是沙盘本身的错', 24);
  assert.equal(errorSuffix, '个是什么错误，sandboxie-plus');
  assert.ok(!/[，,、；;：:]$/.test(errorSuffix));
  const plain = clipSuffix('很长'.repeat(60), 24);
  assert.equal([...plain].length, 24);
  assert.ok(plain.endsWith('…'));
  assert.equal(clipSuffix('短句', 24), '短句');
});

test('history prefix helper matches newest strict prefix', () => {
  const history = ['帮我把登录页的 bug 修好，并补测试', '帮我看看这个报错', '别的'];
  assert.equal(historySuffix(history, '帮我'), '把登录页的 bug 修好，并补测试');
  assert.equal(historySuffix(history, '帮我看看'), '这个报错');
  assert.equal(historySuffix(history, '帮我看看这个报错'), null);
  assert.equal(historySuffix(history, ''), null);
});

test('remote settings resolve across DSH 0.3 legacy and DSH 0.4 colon service keys', () => {
  const svc = { describe: async () => ({ ok: true, value: { namespaces: [] } }) };
  // DSH 0.4: the supported colon key works without injecting it.
  assert.equal(remoteSettings({ get: (key) => (key === 'remote:settings' ? svc : undefined) }), svc);
  // DSH 0.3: legacy dotted key.
  assert.equal(remoteSettings({ get: (key) => (key === 'remote.settings' ? svc : undefined) }), svc);
  // Old remote object shape (and the unit-test mock).
  assert.equal(remoteSettings({ get: (key) => (key === 'remote' ? { settings: svc } : undefined) }), svc);
  // DSH 0.4 throws if remote.settings is read as a property without the
  // namespace inject; lazy resolution must try ctx.get first and never throw.
  const strict04 = {
    get(key) {
      if (key === 'remote') {
        return {
          get settings() {
            throw new Error('cannot get property "remote:settings" without inject');
          },
        };
      }
      if (key === 'remote:settings') return svc;
      return undefined;
    },
  };
  assert.equal(remoteSettings(strict04), svc);
  assert.equal(remoteSettings({ get: () => undefined }), undefined);
});
