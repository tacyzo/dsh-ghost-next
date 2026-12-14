/**
 * Pure text helpers for dsh-ghost-next: system prompt, model-answer parsing
 * and candidate cleaning. No DSH or Node dependencies, so it is unit-testable.
 */

/** Collapse whitespace and strip markdown leftovers from one candidate line. */
export function normalizeLine(line) {
  let one = String(line ?? '').trim();
  one = one.replace(/```[a-zA-Z]*/g, '').replace(/\*\*/g, '').replace(/`/g, '');
  one = one.replace(/^[-*\u2022\u00b7]\s+/, '').replace(/^\d+[.\u3001)\uff09]\s*/, '');
  one = one.replace(/^[\u300c\u300e"'\u201c\u201d\u2018\u2019]+/, '').replace(/[\u300d\u300f"'\u201c\u201d\u2018\u2019]+$/, '');
  one = one.replace(/\s+/g, ' ').trim();
  return one;
}

/** Case- and punctuation-insensitive comparison key. */
function comparisonKey(text) {
  return normalizeLine(text)
    .toLowerCase()
    .replace(/[\s.,!?;:\u3002\uff0c\uff01\uff1f\uff1b\uff1a\u2026~'"\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f\u300a\u300b()\uff08\uff09]/g, '');
}

/** Whether a line is a preamble/heading rather than a candidate sentence. */
function looksLikeNoise(line) {
  if (/^[-*_=]{3,}$/u.test(line)) return true;
  if (/^(\u4f8b|\u8bf4\u660e|\u6ce8\u610f|\u5907\u6ce8|candidates?|suggestions?)\s*[\uff1a:]/iu.test(line)) return true;
  if (/^(\u8fd9\u51e0\u6761|\u4ee5\u4e0b|\u4e0b\u9762|\u8fd9\u91cc|\u5019\u9009|\u9884\u6d4b|\u5efa\u8bae)/u.test(line) && /[\uff1a:]\s*$/u.test(line)) return true;
  // "Here are three candidates:" style English preamble.
  if (/^(here are|the following|below are|next message)\b/iu.test(line) && /:\s*$/u.test(line)) return true;
  return false;
}

/**
 * Enforce a character budget on one candidate line. Prefer cutting at a natural
 * sentence/clause boundary in the latter half; otherwise ellipsize.
 */
export function clipCandidate(line, maxChars) {
  const chars = [...String(line ?? '')];
  if (chars.length <= maxChars) return chars.join('');
  const head = chars.slice(0, maxChars);
  const minCut = Math.floor(maxChars * 0.5);
  // A complete sentence terminator may stay at the end.
  for (let i = head.length - 1; i >= minCut; i -= 1) {
    if ('。！？!?…'.includes(head[i])) return head.slice(0, i + 1).join('').trim();
  }
  // A clause separator is a cut point, but the separator itself is dropped:
  // a completion must never look unfinished by ending with a dangling comma,
  // 顿号, semicolon or colon. Cut just before it so the text ends on a word.
  for (let i = head.length - 1; i >= minCut; i -= 1) {
    if ('，,、；;：:'.includes(head[i])) {
      const before = head.slice(0, i).join('').trim();
      if (before !== '') return before;
    }
  }
  // Hard cut: end on a word character plus an ellipsis, which reads as intentional.
  let cut = chars.slice(0, Math.max(1, maxChars - 1));
  while (cut.length > 0 && '，,、；;：:。！？!?…'.includes(cut[cut.length - 1])) cut.pop();
  if (cut.length === 0) cut = chars.slice(0, Math.max(1, maxChars - 1));
  return cut.join('') + '…';
}

/**
 * Turn the model's raw answer into candidate strings.
 * One candidate per line, most likely first; `<skip>` stops the list.
 *
 * @param {string} raw model output
 * @param {{maxCandidates?:number, maxChars?:number, avoid?:string[], assistant?:string}} options
 * @returns {string[]}
 */
export function pickCandidates(raw, options = {}) {
  const maxCandidates = Math.max(1, Math.min(3, Number.isFinite(options.maxCandidates) ? options.maxCandidates : 3));
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? options.maxChars : 48;
  const avoid = new Set((options.avoid ?? []).map(comparisonKey).filter(Boolean));
  const asst = comparisonKey(options.assistant ?? '');
  const out = [];
  const seen = new Set();
  const source = String(raw ?? '');
  // The model declining is a verdict on the whole answer, not just on the lines after it.
  if (/^\s*<skip>\s*$/imu.test(source)) return [];
  for (const rawLine of source.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '') continue;
    if (trimmed.startsWith('```')) continue;
    if (/^\s*<skip>\s*$/iu.test(trimmed)) break;
    let line = normalizeLine(trimmed);
    if (line === '' || looksLikeNoise(line)) continue;
    line = clipCandidate(line, maxChars);
    const key = comparisonKey(line);
    if (key === '' || seen.has(key) || avoid.has(key)) continue;
    // Do not echo the assistant's own reply back as the user's next message.
    if (asst !== '' && (asst === key || (key.length >= 24 && asst.includes(key)))) continue;
    seen.add(key);
    out.push(line);
    if (out.length >= maxCandidates) break;
  }
  return out;
}

/** Build the system prompt for the prediction call. */
export function systemPrompt({ candidates = 3, maxChars = 48 } = {}) {
  return [
    '\u4f60\u662f\u300c\u4e0b\u4e00\u53e5\u9884\u6d4b\u5668\u300d\u3002\u7528\u6237\u521a\u521a\u8bfb\u5b8c\u52a9\u624b\u7684\u6700\u65b0\u7b54\u590d\uff0c\u8fd8\u6ca1\u6709\u5f00\u59cb\u6253\u5b57\u3002\u4f60\u8981\u9884\u6d4b\u7528\u6237\u63a5\u4e0b\u6765\u6700\u53ef\u80fd\u4eb2\u624b\u53d1\u7ed9\u52a9\u624b\u7684\u4e00\u6761\u6d88\u606f\u3002',
    '',
    '\u51c6\u5219\uff1a',
    '1. \u7ad9\u5728\u7528\u6237\u7684\u4f4d\u7f6e\u8bf4\u8bdd\uff1a\u8f93\u51fa\u7684\u662f\u7528\u6237\u4f1a\u5bf9\u52a9\u624b\u8bf4\u7684\u8bdd\uff0c\u4e0d\u662f\u52a9\u624b\u7684\u4e0b\u4e00\u6b65\u8ba1\u5212\u3001\u81ea\u8ff0\u6216\u81ea\u8a00\u81ea\u8bed\u3002',
    '2. \u4e0a\u4e0b\u6587\u4f18\u5148\uff1a\u4ee5\u7528\u6237\u6700\u8fd1\u660e\u786e\u63d0\u51fa\u7684\u76ee\u6807\u3001\u9650\u5236\u548c\u4efb\u52a1\u4e3a\u51c6\uff1b\u66f4\u65e9\u7684\u8bf7\u6c42\u53ea\u7528\u4e8e\u7406\u89e3\u4ecd\u7136\u6709\u6548\u7684\u6307\u4ee3\u548c\u80cc\u666f\u3002',
    '3. \u5173\u6ce8\u6700\u65b0\u7b54\u590d\u5e26\u6765\u7684\u53d8\u5316\uff1a\u54ea\u6761\u65b0\u4fe1\u606f\u5f71\u54cd\u7528\u6237\u539f\u6765\u7684\u76ee\u6807\u6216\u51b3\u5b9a\uff1f\u8fd8\u6709\u54ea\u4e9b\u8981\u6c42\u6ca1\u6709\u5b8c\u6210\uff1f\u5982\u679c\u4efb\u52a1\u5df2\u6536\u5c3e\uff0c\u7528\u6237\u53ef\u80fd\u8981\u6c42\u9a8c\u8bc1\u3001\u603b\u7ed3\u6216\u7ed3\u675f\u3002',
    '4. \u4e0d\u8981\u5199\u7a7a\u6d1e\u7684\u9644\u548c\uff08\u201c\u597d\u7684\u201d\u201c\u53ef\u4ee5\u201d\u201c\u884c\u201d\uff0b\u590d\u8ff0\uff09\uff1b\u7528\u6237\u66f4\u53ef\u80fd\u8865\u5145\u7ea6\u675f\u3001\u6307\u51fa\u95ee\u9898\u3001\u8981\u6c42\u7ee7\u7eed\u6216\u76f4\u63a5\u63d0\u51fa\u4e0b\u4e00\u4e2a\u5177\u4f53\u6b65\u9aa4\u3002',
    '5. \u4e0d\u8981\u66ff\u7528\u6237\u6388\u6743\u6216\u540c\u610f\u5c1a\u672a\u786e\u5b9a\u7684\u4e8b\u9879\uff1b\u4e0d\u786e\u5b9a\u7528\u6237\u4f1a\u9009\u54ea\u79cd\u65b9\u6848\u65f6\uff0c\u5b81\u53ef\u7ed9\u51fa\u4e00\u4e2a\u4e2d\u6027\u7684\u8ffd\u95ee\u3002',
    '6. \u4e0d\u8981\u628a\u52a9\u624b\u521a\u8bf4\u8fc7\u7684\u8bdd\u539f\u6837\u62c4\u56de\u6765\u5f53\u4f5c\u7528\u6237\u7684\u4e0b\u4e00\u53e5\u3002',
    `7. \u4e00\u6b21\u6700\u591a\u8f93\u51fa ${candidates} \u6761\u5019\u9009\uff0c\u6bcf\u884c\u4e00\u6761\uff0c\u6309\u53ef\u80fd\u6027\u4ece\u9ad8\u5230\u4f4e\u3002\u591a\u6761\u5019\u9009\u5e94\u4ee3\u8868\u6700\u53ef\u80fd\u7684\u51e0\u79cd\u610f\u56fe\u6216\u540c\u4e00\u610f\u56fe\u7684\u4e0d\u540c\u8bf4\u6cd5\uff0c\u4e0d\u8981\u51d1\u6570\u3002`,
    `8. \u6bcf\u6761\u4f7f\u7528\u7528\u6237\u5f53\u524d\u5bf9\u8bdd\u7684\u8bed\u8a00\uff0c\u5177\u4f53\u3001\u5e73\u5b9e\u3001\u53ef\u76f4\u63a5\u53d1\u9001\uff0c\u4e0d\u8d85\u8fc7 ${maxChars} \u4e2a\u5b57\u7b26\u3002\u4e0d\u8981\u7f16\u53f7\u3001\u4e0d\u8981\u5f15\u53f7\u3001\u4e0d\u8981\u89e3\u91ca\u3001\u4e0d\u8981 Markdown \u6807\u8bb0\u3002`,
    '9. \u5982\u679c\u786e\u5b9e\u6ca1\u6709\u503c\u5f97\u8bf4\u7684\u4e0b\u4e00\u53e5\uff0c\u53ea\u8f93\u51fa <skip>\u3002',
    '',
    '\u53ea\u8f93\u51fa\u5019\u9009\u672c\u8eab\uff0c\u4e00\u884c\u4e00\u6761\u3002',
  ].join('\n');
}

/**
 * The first (possibly unfinished) candidate line for streaming previews.
 * Only the first line is shown while the model is still writing, so the ghost
 * grows like typed text; the full candidate list arrives when generation ends.
 *
 * @param {string} raw text received so far
 * @param {{maxChars?:number}} options
 * @returns {string} preview text, or '' when nothing should be shown yet
 */
export function partialCandidate(raw, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? options.maxChars : 48;
  const source = String(raw ?? '');
  const nl = source.search(/\r?\n/);
  const first = (nl >= 0 ? source.slice(0, nl) : source).trim();
  if (first === '') return '';
  // Could be the start of <skip> or another marker: wait until it is resolved.
  if (/^[<\uff1c]/.test(first)) return '';
  if (first.startsWith('```')) return '';
  const line = normalizeLine(first);
  if (line === '' || looksLikeNoise(line)) return '';
  const chars = [...line];
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : line;
}

/** The system prompt for "finish what the user is typing". */
export const INLINE_SYSTEM = [
  '你在帮用户补全他正在聊天输入框里打的话。',
  '用户已经写了下面的草稿（还没有发送），请只输出紧接着草稿末尾的续写内容。',
  '',
  '要求：',
  '- 不要重复草稿已有的部分，不要加引号、解释、编号或 Markdown；',
  '- 保持草稿的语言、语气和思路，像用户自己会接着打出来的字；',
  '- 非常简短：只写一小句，只写一行、不要换行；严格不超过下方给出的字数上限；',
  '- 如果草稿已经完整、或者无法合理续写，只输出 <empty>。',
].join('\n');

/**
 * Keep only the continuation part of a model answer for a draft.
 *
 * @param {string} raw streamed answer so far
 * @param {string} draft what the user has typed
 * @param {number} maxLen longest continuation to show
 * @returns {string} the continuation text ('' when nothing usable)
 */
export function cleanContinuation(raw, draft = '', maxLen = 24) {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n');
  text = text.replace(/^```[a-zA-Z]*\n?/, '');
  const nl = text.indexOf('\n');
  if (nl >= 0) text = text.slice(0, nl);
  if (/^\s*<empty>\s*$/i.test(text)) return '';
  // The model sometimes restates the draft before continuing.
  if (draft !== '' && text.startsWith(draft)) {
    text = text.slice(draft.length);
  } else if (draft.trimEnd() !== '' && text.startsWith(draft.trimEnd())) {
    text = text.slice(draft.trimEnd().length);
  }
  // Keep one separating space for Latin words, drop other leading whitespace.
  const keepSpace = draft !== '' && !/\s$/u.test(draft) && /^ +/.test(text) && !/[\u3000-\u9fff\uff00-\uffef]$/u.test(draft);
  text = keepSpace ? ' ' + text.replace(/^\s+/u, '') : text.replace(/^\s+/u, '');
  text = text.replace(/\s+$/u, '');
  if (/^\s*<empty>\s*$/i.test(text) || text.trim() === '') return '';
  const chars = [...text];
  if (chars.length <= maxLen) return text;
  return clipCandidate(text, maxLen);
}

/**
 * If `draft` is a strict prefix of one of `history` (newest first), return the
 * remaining suffix of the first matching entry; otherwise null. History prefix
 * completion is purely local: no model call.
 */
export function historySuffix(history, draft) {
  if (typeof draft !== 'string' || draft === '') return null;
  if (!Array.isArray(history)) return null;
  for (const entry of history) {
    if (typeof entry !== 'string' || entry.length <= draft.length) continue;
    if (entry.startsWith(draft)) return entry.slice(draft.length);
  }
  return null;
}
