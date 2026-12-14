/**
 * dsh-ghost-next — Host half.
 *
 * After every normally completed turn, ask the session's own model (or an
 * explicitly configured provider/model) for up to three guesses at the user's
 * next message. The result is published through this plugin's settings row
 * (`hint`, a JSON string) which the web client polls and renders in the
 * composer's placeholder seat. Nothing is ever sent automatically.
 *
 * Design lineage (all MIT):
 *  - dsh-saynext: multi-candidate flow, quality guards, settings transport.
 *  - dsh-next-step-hint: native placeholder geometry/colour, session-bound
 *    suggestion, diagnostics log, cheap reasoning effort.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { normalizeLine, pickCandidates, systemPrompt } from './lib/predict.mjs';

export const name = 'dsh-ghost-next';
export const inject = ['llm', 'sessions', 'settings'];

export const Config = z.object({
  hint: z.string().default('').volatile().description('内部传输字段，由插件写入；请勿手动编辑。'),
  enabled: z.boolean().default(true).description('总开关：关闭后每轮结束不再产生任何预测请求。').volatile(),
  candidates: z.number().default(3).description('每次最多保留的候选条数（1–3）。').volatile(),
  timeoutMs: z.number().default(30000).description('单次预测请求的超时（毫秒）。').volatile(),
  cooldownMs: z.number().default(0).description('同一会话两次预测之间的最小间隔（毫秒）。').volatile(),
  minTranscriptChars: z.number().default(40).description('对话内容少于这么多字符时不预测。').volatile(),
  maxChars: z.number().default(160).description('每条候选的最大字符数，超长的行会被丢弃。').volatile(),
  maxOutputTokens: z.number().default(900).description('预测调用的输出令牌上限。').volatile(),
  provider: z.string().default('').description('可选：指定预测使用的 provider；与 model 同时填写才生效。留空则沿用当前会话的模型。').volatile(),
  model: z.string().default('').description('可选：指定预测使用的模型；与 provider 同时填写才生效。').volatile(),
  reasoningEffort: z.string().default('auto').description('思考档：auto=自动选最省的档；default=适配器默认；也可以直接填 low/medium/high 等。').volatile(),
  showKeyHint: z.boolean().default(false).description('是否在灰字末尾显示 Tab / ↵ 键位提示；默认关闭，保持和原生占位符一样的纯灰字。').volatile(),
});

const NAMESPACE = 'ghost-next';
const CHANNEL = 'hint';
const PROMPT_REVISION = 'gn-1';
const MAX_ITEMS = 12;
const MAX_OUTPUT_CHARS = 1600;
const MAX_EXCHANGE_CHARS = 3000;
const MAX_OLDER_REQUEST_CHARS = 600;
const MAX_RECENT_REQUESTS = 3;
const MAX_TOPIC_CHARS = 200;
const MAX_TASK_CHARS = 400;
const MAX_TASK_ITEMS = 16;
const LOG_MAX_BYTES = 512 * 1024;
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh');
const LOG_PATH = join(DSH_HOME, 'logs', 'ghost-next.log');
const CACHE_DIR = join(DSH_HOME, 'ghost-next');
const CACHE_PATH = join(CACHE_DIR, 'cache.json');
const CHEAP_EFFORTS = ['off', 'minimal', 'low'];

function trace(line) {
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    try {
      if (statSync(LOG_PATH).size > LOG_MAX_BYTES) renameSync(LOG_PATH, `${LOG_PATH}.1`);
    } catch {
      // no log yet
    }
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // diagnostics never affect the main flow
  }
}

function safe(read) {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * The root context, when this Cordis version exposes it to an unprivileged
 * plugin. Cordis 4.2 throws "cannot get property root without inject" while
 * computing `ctx.root` for some scoped plugins, so this must stay guarded.
 */
function getRoot(ctx) {
  try {
    const root = ctx.root;
    return root && root !== ctx ? root : undefined;
  } catch {
    return undefined;
  }
}

function truncate(text, max) {
  if (text.length <= max) return text;
  const head = Math.ceil(max * 0.6);
  return `${text.slice(0, head)}\n…[middle omitted]…\n${text.slice(-(max - head))}`;
}

function messageText(message) {
  if (message === null || typeof message !== 'object') return null;
  const content = message.content;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
  return text === '' ? null : text;
}

/** Whether one logged `user/message` is the human's own text (not injected notices). */
function isHumanRequest(message) {
  const kind = message?.source?.kind;
  return kind === undefined || kind === 'user';
}

/** The human's most recent requests (oldest first) and the reply that just finished. */
function lastExchange(session) {
  const log = session?.log;
  if (!Array.isArray(log)) return null;
  const requests = [];
  let assistant = null;
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const event = log[index];
    if (event === undefined) continue;
    if (assistant === null && event.type === 'assistant/message') {
      assistant = messageText(event.data?.message);
      continue;
    }
    if (event.type !== 'user/message' || !isHumanRequest(event.data)) continue;
    const text = messageText(event.data);
    if (text === null) continue;
    requests.push(text);
    if (requests.length >= MAX_RECENT_REQUESTS) break;
  }
  if (assistant === null || requests.length === 0) return null;
  requests.reverse();
  return {
    requests: requests.map((text, index) =>
      index === requests.length - 1 ? truncate(text, MAX_EXCHANGE_CHARS) : truncate(text, MAX_OLDER_REQUEST_CHARS),
    ),
    assistant: truncate(assistant, MAX_EXCHANGE_CHARS),
  };
}

let createUserMessageFactory;
async function userMessage(text) {
  if (createUserMessageFactory === undefined) {
    try {
      const mod = await import('@deepseek-ai/dsh-llm');
      createUserMessageFactory = typeof mod.createUserMessage === 'function' ? mod.createUserMessage : null;
    } catch {
      createUserMessageFactory = null;
    }
  }
  const content = [{ type: 'text', text }];
  if (createUserMessageFactory !== null) return createUserMessageFactory({ content, source: { kind: 'user' } });
  return { role: 'user', content, source: { kind: 'user' } };
}

function describeError(error) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Read one config field. Volatile fields in Cordis are live references read
 * with `.get()`; a plain test object is accepted too.
 */
function readField(config, key, fallback) {
  let raw;
  try {
    raw = config?.[key];
  } catch {
    return fallback;
  }
  if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') {
    try {
      const value = raw.get();
      return value === undefined ? fallback : value;
    } catch {
      return fallback;
    }
  }
  return raw === undefined ? fallback : raw;
}

export function apply(ctx, config) {
  /** Current options, read live so settings changes take effect without a restart. */
  function currentOptions() {
    const num = (key, fallback) => {
      const value = Number(readField(config, key, fallback));
      return Number.isFinite(value) ? value : fallback;
    };
    const text = (key, fallback) => {
      const value = readField(config, key, fallback);
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
    };
    return {
      enabled: readField(config, 'enabled', true) !== false,
      candidates: Math.max(1, Math.min(3, Math.round(num('candidates', 3)))),
      timeoutMs: Math.max(1000, num('timeoutMs', 30000)),
      cooldownMs: Math.max(0, num('cooldownMs', 0)),
      minTranscriptChars: Math.max(0, num('minTranscriptChars', 40)),
      maxChars: Math.max(10, num('maxChars', 160)),
      maxOutputTokens: Math.max(50, num('maxOutputTokens', 900)),
      provider: text('provider', ''),
      model: text('model', ''),
      reasoningEffort: text('reasoningEffort', 'auto'),
      showKeyHint: readField(config, 'showKeyHint', false) === true,
    };
  }
  const initial = currentOptions();
  trace(`started pid=${process.pid} enabled=${initial.enabled} candidates=${initial.candidates} timeoutMs=${initial.timeoutMs}`);

  const bank = new Map();
  const inFlight = new Map();
  const lastAskAt = new Map();
  const latestTurn = new Map();
  const lastCand = new Map();
  const routes = new Map();
  const effortCache = new Map();
  let rev = 0;
  let writtenRev = -1;
  let writeChain = Promise.resolve();
  let eventSeen = 0;

  // Restore the last published snapshot (survives reloads without new calls).
  try {
    const cached = JSON.parse(readFileSync(CACHE_PATH, 'utf8'));
    if (cached && Array.isArray(cached.items)) {
      for (const entry of cached.items.slice(-MAX_ITEMS)) {
        if (!entry || typeof entry.sessionId !== 'string' || !Array.isArray(entry.candidates)) continue;
        const candidates = entry.candidates.filter((c) => typeof c === 'string' && c.trim() !== '');
        if (candidates.length === 0) continue;
        bank.set(entry.sessionId, { ...entry, candidates });
        lastCand.set(entry.sessionId, candidates);
      }
      if (Number.isSafeInteger(cached.rev) && cached.rev >= 0) rev = cached.rev;
    }
  } catch {
    // no cache yet
  }

  function cancel(sessionId) {
    const record = inFlight.get(sessionId);
    if (record === undefined) return;
    inFlight.delete(sessionId);
    record.controller.abort();
  }

  function llmService() {
    for (const holder of [ctx, getRoot(ctx)]) {
      if (holder === undefined) continue;
      try {
        const service = holder?.get?.('llm');
        if (service && typeof service.stream === 'function') return service;
      } catch {
        // try next
      }
    }
    return ctx.llm;
  }

  function resolveRoute(session, sessionId) {
    const configured = currentOptions();
    if (configured.provider !== '' && configured.model !== '') return { provider: configured.provider, model: configured.model };
    const header = safe(() => session.requestHeader?.()?.config);
    if (isText(header?.provider) && isText(header?.model)) return { provider: header.provider, model: header.model };
    const remembered = routes.get(sessionId);
    if (remembered) return remembered;
    const provider = safe(() => session.provider);
    const model = safe(() => session.model);
    if (isText(provider) && isText(model)) return { provider, model };
    return null;
  }

  async function effortFor(provider, model, signal) {
    const policy = currentOptions().reasoningEffort;
    if (policy === 'default' || policy === '') return undefined;
    if (policy !== 'auto') {
      // Only pass an effort the model advertises, so it cannot be rejected up front.
      try {
        const info = await llmService().resolveModelInfo?.(provider, model, signal);
        const list = info?.reasoning?.efforts ?? [];
        if (Array.isArray(list) && list.length > 0 && !list.some((e) => e?.id === policy)) return undefined;
      } catch {
        // cannot verify: skip rather than risk a rejection
      }
      return policy;
    }
    const key = `${provider}/${model}`;
    if (effortCache.has(key)) return effortCache.get(key);
    let chosen;
    try {
      const info = await llmService().resolveModelInfo?.(provider, model, signal);
      const list = info?.reasoning?.efforts ?? [];
      chosen = CHEAP_EFFORTS.find((id) => Array.isArray(list) && list.some((effort) => effort?.id === id));
    } catch {
      chosen = undefined;
    }
    effortCache.set(key, chosen);
    return chosen;
  }

  /** Stream one prediction answer. Returns { text, complete }. */
  async function complete(provider, model, promptText, sessionId, controller) {
    let raw = '';
    let normalStop = false;
    let deadline;
    const collect = (async () => {
      try {
        const effort = await effortFor(provider, model, controller.signal);
        const messages = [await userMessage(promptText)];
        const request = {
          provider,
          model,
          messages,
          system: systemPrompt(currentOptions()),
          maxTokens: currentOptions().maxOutputTokens,
          sessionId,
          signal: controller.signal,
        };
        if (effort !== undefined) request.reasoningEffort = effort;
        const stream = llmService().stream(request);
        for await (const chunk of stream) {
          if (controller.signal.aborted) break;
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
            raw += chunk.text;
            if (raw.length >= MAX_OUTPUT_CHARS) {
              raw = raw.slice(0, MAX_OUTPUT_CHARS);
              controller.abort();
              break;
            }
          } else if (chunk?.type === 'finish') {
            normalStop = chunk?.reason?.kind === 'stop';
            break;
          } else if (chunk?.type === 'error') {
            trace(`stream error ${describeError(chunk?.reason ?? chunk)}`);
            break;
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) trace(`stream failed ${describeError(error)}`);
      }
    })();
    const limitMs = currentOptions().timeoutMs;
    const timer = setTimeout(() => controller.abort(), limitMs);
    const outcome = await Promise.race([
      collect.then(() => 'settled'),
      new Promise((resolve) => {
        deadline = setTimeout(() => resolve('timeout'), limitMs);
      }),
    ]);
    if (outcome === 'timeout') {
      controller.abort();
      trace(`timeout after ${limitMs}ms session=${sessionId} kept=${raw.length}`);
    }
    clearTimeout(timer);
    clearTimeout(deadline);
    return { text: raw, complete: normalStop && !controller.signal.aborted };
  }

  function anchors(session) {
    const lines = [];
    try {
      const projections = ctx.sessionProjections ?? ctx.get?.('sessionProjections');
      if (projections === undefined || typeof projections.stateOf !== 'function') return lines;
      const goal = projections.stateOf(session, 'goal')?.current?.goal;
      if (goal && typeof goal.objective === 'string' && goal.objective.trim() !== '') {
        lines.push(`Main goal: ${truncate(goal.objective.trim(), MAX_TASK_CHARS)}`);
      }
      const title = projections.stateOf(session, 'title');
      if (typeof title === 'string' && title.trim() !== '') lines.push(`Session topic: ${truncate(title.trim(), MAX_TOPIC_CHARS)}`);
      const todos = projections.stateOf(session, 'todos');
      if (Array.isArray(todos)) {
        const items = todos
          .filter((todo) => todo && typeof todo.content === 'string' && todo.content.trim() !== '')
          .slice(0, MAX_TASK_ITEMS);
        if (items.length > 0) {
          lines.push('Task list:\n' + items.map((todo) => `- [${String(todo.status ?? 'unknown')}] ${truncate(todo.content.trim(), MAX_TASK_CHARS)}`).join('\n'));
        }
      }
    } catch {
      // projections are optional context
    }
    return lines;
  }

  function userPrompt(session, exchange) {
    const sections = [];
    const anchorLines = anchors(session);
    if (anchorLines.length > 0) sections.push(anchorLines.join('\n'));
    if (exchange.requests.length === 1) sections.push(`The user's last request:\n${exchange.requests[0]}`);
    else sections.push(`The user's recent requests, oldest first:\n${exchange.requests.map((text, i) => `${i + 1}. ${text}`).join('\n\n')}`);
    sections.push(`The reply that just finished:\n${exchange.assistant}`);
    sections.push('Predict the next message this user is most likely to send now, following the system rules. Output only the candidate line(s).');
    return sections.join('\n\n');
  }

  async function writeHint(payload) {
    let lastError;
    for (const delayMs of [0, 600, 1800]) {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        await ctx.settings.update(NAMESPACE, { [CHANNEL]: payload });
        return;
      } catch (error) {
        lastError = error;
        if (!String(error?.message ?? error).includes('HMR')) throw error;
      }
    }
    throw lastError;
  }

  function publish() {
    const snapshotRev = rev;
    const payload = JSON.stringify({
      rev: snapshotRev,
      items: [...bank.values()].map((entry) => ({
        sessionId: entry.sessionId,
        candidates: entry.candidates,
        turn: entry.turn,
        rev: entry.rev,
        at: entry.at,
        latencyMs: entry.latencyMs,
      })),
      ui: { showKeyHint: currentOptions().showKeyHint },
    });
    if (snapshotRev <= writtenRev) return writeChain;
    writeChain = writeChain
      .then(async () => {
        if (snapshotRev <= writtenRev) return;
        await writeHint(payload);
        writtenRev = snapshotRev;
        try {
          mkdirSync(CACHE_DIR, { recursive: true });
          writeFileSync(CACHE_PATH, payload, 'utf8');
        } catch {
          // mirror is best-effort
        }
        trace(`published rev=${snapshotRev} items=${bank.size} bytes=${payload.length}`);
      })
      .catch((error) => trace(`publish failed ${describeError(error)}`));
    return writeChain;
  }

  function dropSession(sessionId) {
    if (!bank.has(sessionId)) return false;
    bank.delete(sessionId);
    lastCand.delete(sessionId);
    return true;
  }

  async function ask(session, sessionId, turn) {
    const exchange = lastExchange(session);
    if (exchange === null) {
      trace(`skip session=${sessionId} turn=${turn} reason=no-exchange`);
      return;
    }
    const chars = exchange.requests.join('').length + exchange.assistant.length;
    const limits = currentOptions();
    if (chars < limits.minTranscriptChars) {
      trace(`skip session=${sessionId} turn=${turn} reason=too-short chars=${chars}`);
      return;
    }
    const route = resolveRoute(session, sessionId);
    if (route === null) {
      trace(`skip session=${sessionId} turn=${turn} reason=no-route`);
      return;
    }
    const controller = new AbortController();
    const record = { controller };
    inFlight.set(sessionId, record);
    const startedAt = Date.now();
    try {
      const result = await complete(route.provider, route.model, userPrompt(session, exchange), sessionId, controller);
      if (latestTurn.get(sessionId) !== turn) {
        trace(`discard stale session=${sessionId} turn=${turn}`);
        return;
      }
      const candidates = pickCandidates(result.text, {
        maxCandidates: limits.candidates,
        maxChars: limits.maxChars,
        avoid: lastCand.get(sessionId) ?? [],
        assistant: exchange.assistant,
      });
      if (candidates.length === 0) {
        trace(`no candidates session=${sessionId} turn=${turn} raw=${JSON.stringify(result.text.slice(0, 120))}`);
        return;
      }
      lastCand.set(sessionId, candidates);
      const entry = {
        sessionId,
        candidates,
        turn,
        rev: ++rev,
        at: Date.now(),
        latencyMs: Date.now() - startedAt,
      };
      bank.delete(sessionId);
      bank.set(sessionId, entry);
      while (bank.size > MAX_ITEMS) {
        const oldest = bank.keys().next();
        if (oldest.done) break;
        bank.delete(oldest.value);
        lastAskAt.delete(oldest.value);
        lastCand.delete(oldest.value);
      }
      trace(`ok session=${sessionId} turn=${turn} n=${candidates.length} latency=${entry.latencyMs}ms`);
      await publish();
    } finally {
      if (inFlight.get(sessionId) === record) inFlight.delete(sessionId);
    }
  }

  function onTurnEnd(session, event, via) {
    const sessionId = String(session?.id ?? '');
    if (sessionId === '') return;
    if (safe(() => session.header?.origin) === 'subagent') return;
    const rawTurn = Number(event?.data?.turn);
    const turn = Number.isFinite(rawTurn) ? rawTurn : (latestTurn.get(sessionId) ?? -1) + 1;
    if (latestTurn.get(sessionId) === turn) {
      trace(`skip duplicate session=${sessionId} turn=${turn} via=${via}`);
      return;
    }
    latestTurn.set(sessionId, turn);
    const settingsNow = currentOptions();
    if (!settingsNow.enabled) {
      trace(`skip disabled session=${sessionId}`);
      return;
    }
    if (inFlight.has(sessionId)) {
      trace(`skip busy session=${sessionId}`);
      return;
    }
    const last = lastAskAt.get(sessionId) ?? 0;
    if (settingsNow.cooldownMs > 0 && Date.now() - last < settingsNow.cooldownMs) {
      trace(`skip cooldown session=${sessionId}`);
      return;
    }
    lastAskAt.set(sessionId, Date.now());
    void ask(session, sessionId, turn).catch((error) => trace(`ask failed ${describeError(error)}`));
  }

  function handleEvent(a, b, label) {
    const event = b && typeof b.type === 'string' ? b : a && typeof a.type === 'string' ? a : null;
    const session = b && typeof b.id === 'string' ? b : a && typeof a.id === 'string' ? a : null;
    if (event === null || session === null) return;
    eventSeen += 1;
    const sessionId = String(session.id);
    if (event.type === 'request/header') {
      const config2 = event.data?.header?.config;
      if (config2 && isText(config2.provider) && isText(config2.model)) {
        routes.set(sessionId, { provider: config2.provider, model: config2.model });
      }
      return;
    }
    if (event.type === 'turn/start') {
      cancel(sessionId);
      if (dropSession(sessionId)) {
        rev += 1;
        void publish();
      }
      return;
    }
    if (event.type !== 'turn/end') return;
    if (event?.data?.reason?.kind !== 'completed') return;
    onTurnEnd(session, event, `event:${label}`);
  }

  const buses = new WeakSet();
  const busOffs = [];
  let attached = 0;
  function attachBus(target, label) {
    if (target === null || target === undefined || typeof target.on !== 'function' || buses.has(target)) return false;
    buses.add(target);
    attached += 1;
    const off = target.on('session/event', (a, b) => handleEvent(a, b, label));
    if (typeof off === 'function') busOffs.push(off);
    trace(`bus attached ${label}`);
    return true;
  }
  attachBus(ctx, 'ctx');
  const rootCtx = getRoot(ctx);
  if (rootCtx !== undefined) attachBus(rootCtx, 'root');

  // Some versions do not deliver session/event through this context: look at the
  // session logs every few seconds and pick up turn/end records we have not seen.
  const scanned = new Map();
  function sessionSources() {
    const out = new Map();
    for (const holder of [ctx, getRoot(ctx)]) {
      if (holder === undefined) continue;
      try {
        const store = holder?.sessions ?? holder?.get?.('sessions');
        const list = store?.list?.();
        if (Array.isArray(list)) for (const session of list) if (session?.id) out.set(session.id, session);
      } catch {
        // skip holder
      }
    }
    return [...out.values()];
  }
  const poll = setInterval(() => {
    let list = [];
    try {
      list = sessionSources();
    } catch {
      return;
    }
    for (const session of list) {
      const log = session?.log;
      if (!Array.isArray(log)) continue;
      const sessionId = String(session.id);
      if (!scanned.has(sessionId)) {
        scanned.set(sessionId, log.length);
        continue;
      }
      const from = scanned.get(sessionId);
      scanned.set(sessionId, log.length);
      for (let i = from; i < log.length; i += 1) {
        const e = log[i];
        if (e?.type === 'turn/end' && e?.data?.reason?.kind === 'completed') onTurnEnd(session, e, 'poll');
      }
    }
  }, 3000);
  poll.unref?.();

  const watchdog = setTimeout(() => {
    if (eventSeen > 0) return;
    trace(`bus silent 8s attached=${attached}; retry on root and sessions`);
    const rootRetry = getRoot(ctx);
    if (rootRetry !== undefined) attachBus(rootRetry, 'root-retry');
    attachBus(ctx.sessions, 'store');
  }, 8000);
  watchdog.unref?.();

  ctx.on('dispose', () => {
    clearTimeout(watchdog);
    clearInterval(poll);
    for (const off of busOffs) {
      try {
        off();
      } catch {
        // already removed with its context
      }
    }
    busOffs.length = 0;
    for (const record of inFlight.values()) record.controller.abort();
    inFlight.clear();
    trace('disposed');
  });
}
