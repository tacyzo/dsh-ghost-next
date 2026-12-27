import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function parse(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(version).trim());
  if (!m) throw new Error('not a semantic version: ' + version);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
}
function compare(a, b) {
  const x = parse(a);
  const y = parse(b);
  for (const key of ['major', 'minor', 'patch']) {
    if (x[key] !== y[key]) return x[key] > y[key] ? 1 : -1;
  }
  if (x.pre.length === 0 && y.pre.length === 0) return 0;
  if (x.pre.length === 0) return 1;
  if (y.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    if (x.pre[i] === undefined) return -1;
    if (y.pre[i] === undefined) return 1;
    const nx = /^\d+$/.test(x.pre[i]);
    const ny = /^\d+$/.test(y.pre[i]);
    if (nx && ny) {
      const d = Number(x.pre[i]) - Number(y.pre[i]);
      if (d !== 0) return d > 0 ? 1 : -1;
    } else if (nx !== ny) {
      return nx ? -1 : 1;
    } else if (x.pre[i] !== y.pre[i]) {
      return x.pre[i] > y.pre[i] ? 1 : -1;
    }
  }
  return 0;
}
/** Minimal comparator-set check for the two-comparator range this manifest uses. */
function satisfies(version, range) {
  return range.split(/\s+/).every((part) => {
    const m = /^(>=|<=|>|<)(.+)$/.exec(part);
    if (!m) throw new Error('unsupported comparator: ' + part);
    const d = compare(version, m[2]);
    if (m[1] === '>=') return d >= 0;
    if (m[1] === '<=') return d <= 0;
    if (m[1] === '>') return d > 0;
    return d < 0;
  });
}

test('engines.dsh covers both the DSH 0.3 and 0.4 lines, including prereleases', () => {
  const range = pkg.engines?.dsh;
  assert.equal(typeof range, 'string');
  for (const version of [
    '0.3.0-rc.2', '0.3.0-rc.4', '0.3.0', '0.3.7',
    '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1', '0.4.0', '0.4.1', '0.4.99',
  ]) {
    assert.equal(satisfies(version, range), true, version + ' should be accepted by ' + range);
  }
  for (const version of ['0.2.9', '0.3.0-rc.1', '0.5.0-0', '0.5.0-alpha.1', '0.5.0', '1.0.0']) {
    assert.equal(satisfies(version, range), false, version + ' should be rejected by ' + range);
  }
});

test('legacy dsh.engines mirror stays in sync with the standard engines.dsh gate', () => {
  assert.equal(pkg.dsh?.engines?.dsh, pkg.engines?.dsh);
});

test('client manifest still targets the Web conversation UI bundle', () => {
  assert.equal(pkg.dsh?.client?.platform, 'web');
  assert.ok(Array.isArray(pkg.dsh.client.inject));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'));
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
});
