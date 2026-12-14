import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLine, pickCandidates, systemPrompt, partialCandidate, cleanContinuation, historySuffix } from '../lib/predict.mjs';

test('normalizeLine strips bullets, numbering, quotes and markdown', () => {
  assert.equal(normalizeLine('- **继续修复**这个问题'), '继续修复这个问题');
  assert.equal(normalizeLine('1. 跑一遍测试'), '跑一遍测试');
  assert.equal(normalizeLine('2、先别动这个文件'), '先别动这个文件');
  assert.equal(normalizeLine('「帮我把这个改一下」'), '帮我把这个改一下');
  assert.equal(normalizeLine('  `git status`  再看  '), 'git status 再看');
});

test('pickCandidates keeps order and respects the count', () => {
  const raw = '继续把剩下的测试补完\n先跑一遍全量测试\n暂时不用提交';
  assert.deepEqual(pickCandidates(raw, { maxCandidates: 3, maxChars: 160 }), [
    '继续把剩下的测试补完',
    '先跑一遍全量测试',
    '暂时不用提交',
  ]);
  assert.deepEqual(pickCandidates(raw, { maxCandidates: 1, maxChars: 160 }), ['继续把剩下的测试补完']);
});

test('pickCandidates returns nothing on a skip verdict', () => {
  assert.deepEqual(pickCandidates('<skip>', {}), []);
  assert.deepEqual(pickCandidates('先这样吧\n<skip>', {}), []);
  assert.deepEqual(pickCandidates('  <skip>  ', {}), []);
});

test('pickCandidates drops noise lines', () => {
  const raw = [
    '以下是三条候选：',
    '1. 帮我把这段改成 TypeScript',
    '再跑一次测试',
    '```',
  ].join('\n');
  assert.deepEqual(pickCandidates(raw, { maxCandidates: 3, maxChars: 160 }), [
    '帮我把这段改成 TypeScript',
    '再跑一次测试',
  ]);
});

test('pickCandidates clips over-long lines instead of dropping them', () => {
  const long = '这是一条很长的预测候选，里面有很多细节，还有很多补充说明一直写下去不停下来，直到超过限制';
  const capped = pickCandidates(long, { maxCandidates: 3, maxChars: 20 });
  assert.equal(capped.length, 1);
  assert.ok([...capped[0]].length <= 20);
  // A clause cut drops the separator so the ghost never looks unfinished.
  assert.equal(capped[0], '这是一条很长的预测候选，里面有很多细节');
  assert.ok(!/[，,、；;：:]$/.test(capped[0]));
  const plain = pickCandidates('一二三四五六七八九十十一十二十三', { maxCandidates: 3, maxChars: 10 });
  assert.equal(plain[0], '一二三四五六七八九…');
  const defaultCap = pickCandidates('很长'.repeat(100), { maxCandidates: 3 });
  assert.equal([...defaultCap[0]].length, 48);
});

test('pickCandidates dedupes punctuation and avoids the previous set', () => {
  const raw = '继续修复 bug。\n继续修复 bug\n换个思路试试\n换个思路试试！';
  assert.deepEqual(pickCandidates(raw, { maxCandidates: 3, maxChars: 160 }), ['继续修复 bug。', '换个思路试试']);
  assert.deepEqual(
    pickCandidates('继续修复 bug\n换个思路试试', { maxCandidates: 3, maxChars: 160, avoid: ['继续修复 bug。'] }),
    ['换个思路试试'],
  );
});

test('pickCandidates does not echo the assistant reply', () => {
  const raw = '我已经把三个测试全部通过并更新了文档\n再运行一次类型检查';
  const kept = pickCandidates(raw, { maxCandidates: 3, maxChars: 160, assistant: '我已经把三个测试全部通过并更新了文档。' });
  assert.deepEqual(kept, ['再运行一次类型检查']);
});

test('pickCandidates handles CRLF and blank lines', () => {
  const raw = '\r\n\r\n第一句\r\n\r\n第二句\r\n';
  assert.deepEqual(pickCandidates(raw, { maxCandidates: 3, maxChars: 160 }), ['第一句', '第二句']);
});

test('systemPrompt carries the candidate count and length cap', () => {
  const prompt = systemPrompt({ candidates: 2, maxChars: 80 });
  assert.ok(prompt.includes('2') && prompt.includes('80'));
  assert.ok(prompt.includes('<skip>'));
});

test('partialCandidate previews only the first line and hides markers', () => {
  assert.equal(partialCandidate('继续把剩下的'), '继续把剩下的');
  assert.equal(partialCandidate('继续把剩下的测试补完\n先跑一遍'), '继续把剩下的测试补完');
  assert.equal(partialCandidate(''), '');
  assert.equal(partialCandidate('<ski'), '');
  assert.equal(partialCandidate('<skip>'), '');
  assert.equal(partialCandidate('1. 先跑测试'), '先跑测试');
  assert.equal(partialCandidate('- 先跑测试'), '先跑测试');
  assert.equal(partialCandidate('1234567890', { maxChars: 4 }), '1234');
});

test('cleanContinuation trims restated draft, newlines and <empty>', () => {
  assert.equal(cleanContinuation('，顺便帮我跑一遍测试\n后续', '帮我把功能做完'), '，顺便帮我跑一遍测试');
  assert.equal(cleanContinuation('帮我把功能做完，顺便跑测试', '帮我把功能做完'), '，顺便跑测试');
  assert.equal(cleanContinuation(' world', 'Hello'), ' world');
  assert.equal(cleanContinuation('，接着写', '帮我续写'), '，接着写');
  assert.equal(cleanContinuation('<empty>', 'abc'), '');
  assert.equal(cleanContinuation('   ', 'abc'), '');
  assert.equal(cleanContinuation('abcdefghij', '', 4), 'abc…');
});

test('historySuffix matches the newest strict prefix only', () => {
  const history = ['帮我把登录页的 bug 修好，并补测试', '帮我看看这个报错', '别的'];
  assert.equal(historySuffix(history, '帮我'), '把登录页的 bug 修好，并补测试');
  assert.equal(historySuffix(history, '帮我看看'), '这个报错');
  assert.equal(historySuffix(history, '帮我看看这个报错'), null);
  assert.equal(historySuffix(history, '不存在'), null);
  assert.equal(historySuffix(history, ''), null);
  assert.equal(historySuffix(null, '帮我'), null);
});
