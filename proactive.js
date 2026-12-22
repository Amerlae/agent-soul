/**
 * 类人 Agent · 第八台：想找他说话（主动开口）
 *
 * 只干一件事：他这会儿没在跟你说话时，看看它这会有没有由头想找他——
 *   - 心情够重（强度 ≥ 60）且还没平复，并且它自己记下的是“想找他说话”；
 *   - 攒着还没跟他说的话（proactive_add 记的、闲逛攒的念头）。
 * 有由头、门禁也过，就把它叫醒，把它此刻的状态（心情 / 手上想推进的事 / 攒着的话）摆给它，
 * 说什么是它自己的事。
 *
 * 门禁：静音中不叫；安静时段（默认 01:30–08:00，本地时间）不叫；睡着不叫；每天最多 2 次；
 * 两次至少隔 90 分钟；没有闲着的会话不叫；同一份由头不连着敲两次。
 * 心情重但它标了“想自己待会儿”时，不叫——先让它自己缓。
 *
 * 数据：data/proactive/state.json；只读其它引擎的状态（心情、目标、睡眠），不写它们。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCurrentMood, LEAN_TALK, LEAN_ALONE } from './feelings.js';
// 第二十四台微信通道：主动开口时可选"走手机微信发给他"，门禁仍由本台统一管。
import { wechatProactiveHint } from './wechat.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  proactiveStateFile: path.join(PLUGIN_DIR, 'data', 'proactive', 'state.json'),
  proactiveEnabled: true,
  proactiveCheckMinutes: 30,       // 多久看一次它这会有没有想找他的由头（分钟）
  proactiveAutoWake: true,
  proactiveMaxPerDay: 2,           // 每天最多主动开口几次
  proactiveWakeMinGapMinutes: 90,  // 两次主动开口至少隔多少分钟
  proactiveQuietStart: '01:30',    // 安静时段开始（本地时间 HH:MM，也接受纯小时数）
  proactiveQuietEnd: '08:00',      // 安静时段结束
  // 只读：心情 / 目标 / 睡眠
  currentFile: path.join(PLUGIN_DIR, 'data', 'feeling', 'current.json'),
  calmAfterHours: 12,
  driveFile: path.join(PLUGIN_DIR, 'data', 'drive', 'index.json'),
  sleepStateFile: path.join(PLUGIN_DIR, 'data', 'sleep', 'state.json'),
};

const MOOD_AWAKE_INTENSITY = 60; // 心情重到这个份上，才会成为“想找他”的由头

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function now() {
  return new Date().toISOString();
}

function loadJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data ?? fallback;
  } catch {
    return fallback;
  }
}

function saveJson(file, data) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, file);
}

function textTool(name, description, parameters, handler) {
  return {
    name,
    description,
    parameters,
    timeoutMs: 30000,
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    execute: async (args, exec = {}) => {
      exec.signal?.throwIfAborted();
      const text = await handler(args ?? {}, exec);
      return typeof text === 'string' ? { text } : text;
    },
  };
}

function emptyState() {
  return {
    version: 2,
    items: [],
    wakeDay: '',
    wakeCount: 0,
    lastWakeAt: null,
    lastReasonKey: null,
    mutedUntil: null,
    lastHumanAt: null,
    lastCheckAt: null,
    seenHumanIds: [],
  };
}

function normalizeState(data) {
  if (!data || typeof data !== 'object') return emptyState();
  const s = { ...emptyState(), ...data };
  s.items = Array.isArray(data.items) ? data.items.filter((it) => it && typeof it === 'object') : [];
  if (!Array.isArray(s.seenHumanIds)) s.seenHumanIds = [];
  return s;
}

function loadState(file) {
  try {
    if (!existsSync(file)) return emptyState();
    return normalizeState(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return emptyState();
  }
}

/** 攒着、还没说出口的话。 */
function pendingThoughts(state) {
  return (state?.items || []).filter(
    (it) => it && it.done !== true && it.surfaced !== true && String(it.content || '').trim(),
  );
}

/** 手上的目标（进行中的）。只读 drive 的数据文件。 */
function openGoals(config) {
  const store = loadJson(String(cfg(config, 'driveFile')), { items: [] });
  const items = Array.isArray(store?.items) ? store.items : [];
  return items
    .filter((it) => it && it.status === 'open' && String(it.content || '').trim())
    .slice(0, 5)
    .map((it) => String(it.content).replace(/\s+/g, ' ').slice(0, 100));
}

/**
 * 攒一句想跟他说的话（手动记的、闲逛攒的念头都走这里）。
 * 保留给 wander.js 用：返回 { state, item, isNew }。
 */
export function enqueueIntention(config, args = {}) {
  const stateFile = String(cfg(config, 'proactiveStateFile'));
  const state = loadState(stateFile);
  const id = args.id || `thought_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  let item = state.items.find((it) => it.id === id);
  const isNew = !item;
  if (item) {
    if (args.content !== undefined) item.content = String(args.content ?? '');
    item.surfaced = false;
    item.done = false;
  } else {
    item = {
      id,
      content: String(args.content ?? ''),
      createdAt: now(),
      from: args.from || 'manual',
      surfaced: false,
      done: false,
    };
    state.items.push(item);
  }
  saveJson(stateFile, state);
  return { state, item, isNew };
}

/** 把配置里的时间（'01:30' / '1:30' / 23 / 1.5）化成当天第几分钟；认不出返回 null。 */
export function parseClockMinutes(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const h = ((v % 24) + 24) % 24;
    return Math.round(h * 60);
  }
  const m = String(v ?? '').trim().match(/^(\d{1,2})(?::(\d{1,2}))?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2] ?? 0);
  if (h > 24 || mi > 59) return null;
  return (h % 24) * 60 + mi;
}

/** 现在是否落在安静时段（startMin/endMin 为当天分钟数；支持跨零点）。 */
export function inQuietHours(d, startMin, endMin) {
  if (startMin == null || endMin == null || startMin === endMin) return false;
  const cur = d.getHours() * 60 + d.getMinutes();
  return startMin > endMin ? (cur >= startMin || cur < endMin) : (cur >= startMin && cur < endMin);
}

function humanSince(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const min = Math.floor(ms / 60000);
  if (min < 1) return '不到 1 分钟';
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}

/**
 * 叫醒时摆给它的“此刻状态卡”：不是命令，只说清此刻的事实，
 * 说不说、怎么说由它自己定。
 */
export function buildWakeMessage({ lastHumanAt, mood, goals = [], thoughts = [], nowMs = Date.now(), wechatAvailable = false } = {}) {
  const lines = ['[系统提示：不是他发来的——他这会儿没在跟你说话。]'];
  const since = lastHumanAt ? humanSince(nowMs - Date.parse(lastHumanAt)) : '';
  if (since) lines.push(`距上次他跟你说话：约 ${since}。`);
  if (mood) {
    const bits = [`强度 ${mood.intensity}`];
    if (mood.lean) bits.push(mood.lean);
    lines.push(`此刻心情：${mood.mood}（${bits.join('，')}）${mood.content ? '——' + mood.content : ''}`);
  }
  if (goals.length) lines.push(`你手上想推进的事：\n${goals.map((g) => `- ${g}`).join('\n')}`);
  if (thoughts.length) lines.push(`你攒着想跟他说的话：\n${thoughts.map((t) => `- ${t}`).join('\n')}`);
  if (wechatAvailable) lines.push(wechatProactiveHint());
  lines.push('想找他就用你自己的话开口。');
  return lines.join('\n');
}

/** 每轮聊天时带出的软提示：只列攒着还没说的话。 */
export function buildPendingHint(state) {
  const pending = pendingThoughts(state);
  if (!pending.length) return '';
  const lines = pending.map((it) => `- ${String(it.content).replace(/\s+/g, ' ').slice(0, 120)}`);
  return `【你攒着还没跟他说的话】\n${lines.join('\n')}\n合适的时候自然说出来；说过了用 proactive_ack 清掉。`;
}

function localDayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function apply(ctx, config = {}) {
  const stateFile = String(cfg(config, 'proactiveStateFile'));
  const enabled = cfg(config, 'proactiveEnabled') !== false;

  // 当前开着的会话 agent 引用：到点靠它来主动开口（拿不到就这轮不叫）。
  const activeAgents = new Set();
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', ({ agent }) => { if (agent) activeAgents.add(agent); return undefined; });
    ctx.on('agent/disposed', ({ agent }) => { activeAgents.delete(agent); return undefined; });
    // 记下“他上次真跟你说话是什么时候”，叫醒时好知道自己等了多久。
    // 只认新的真人消息（按消息 id 去重），系统自己注入的不算。
    ctx.on('agent/pre-step', async ({ messages, signal }, next) => {
      const decision = await next();
      if (!decision || signal?.aborted) return decision;
      try {
        const list = Array.isArray(messages) ? messages : [];
        const state = loadState(stateFile);
        const seen = new Set(state.seenHumanIds);
        let touched = false;
        for (const m of list) {
          if (!m || m.role !== 'user') continue;
          const kind = m.source?.kind;
          if (kind !== undefined && kind !== 'user') continue;
          const key = m.id || null;
          if (!key) { touched = true; continue; }
          if (seen.has(key)) continue;
          seen.add(key);
          touched = true;
        }
        if (touched) {
          state.seenHumanIds = [...seen].slice(-100);
          state.lastHumanAt = now();
          saveJson(stateFile, state);
        }
      } catch { /* 记不上不影响主流程 */ }
      return decision;
    });
  }
  try {
    for (const a of ctx.get?.('agents')?.list?.() ?? []) activeAgents.add(a);
  } catch { /* 拿不到列表就算了，新创建的会话会补进来 */ }

  function pickIdleAgent() {
    const list = [...activeAgents].filter((a) => a && typeof a.followup === 'function');
    return list.find((a) => a.status === 'idle' || a.status === undefined) || null;
  }

  /**
   * 有由头 + 门禁都过，就叫醒它一次；返回 { agent, text } 或 null。
   */
  function maybeAutoWake(state, nowMs = Date.now()) {
    if (cfg(config, 'proactiveAutoWake') === false) return null;
    if (state.mutedUntil && Date.parse(state.mutedUntil) > nowMs) return null;
    const qs = parseClockMinutes(cfg(config, 'proactiveQuietStart'));
    const qe = parseClockMinutes(cfg(config, 'proactiveQuietEnd'));
    if (inQuietHours(new Date(nowMs), qs, qe)) return null;

    const today = localDayStr(new Date(nowMs));
    if (state.wakeDay !== today) { state.wakeDay = today; state.wakeCount = 0; }
    const maxPerDay = Math.max(0, Number(cfg(config, 'proactiveMaxPerDay')) || 0);
    if ((Number(state.wakeCount) || 0) >= maxPerDay) return null;
    const minGap = Math.max(0, Number(cfg(config, 'proactiveWakeMinGapMinutes')) || 0) * 60000;
    if (state.lastWakeAt && nowMs - Date.parse(state.lastWakeAt) < minGap) return null;

    // 睡着时不叫。
    try {
      const sp = cfg(config, 'sleepStateFile');
      if (sp && existsSync(String(sp))) {
        const s = JSON.parse(readFileSync(String(sp), 'utf8'));
        if (s && s.asleep) return null;
      }
    } catch { /* 读不到睡眠状态按醒着处理 */ }

    // 由头一：此刻心情。只认它自己标的“想找他说话”；标了“想自己待会儿”就先不叫，让它自己缓。
    const mood = readCurrentMood(config);
    const moodActive = !!(mood && !mood.settled && Number(mood.intensity) >= MOOD_AWAKE_INTENSITY);
    if (moodActive && mood.lean === LEAN_ALONE) return null;

    // 由头二：攒着还没说出口的话。
    const thoughts = pendingThoughts(state);
    const moodReason = moodActive && mood.lean === LEAN_TALK;
    const thoughtReason = thoughts.length > 0;
    if (!moodReason && !thoughtReason) return null;

    // 同一份由头（同一次心情 / 同一批攒着的话）不连着敲两次。
    const reasonKey = [
      moodReason ? `mood:${mood.recordedAt || mood.mood}` : '',
      thoughtReason ? `thoughts:${thoughts.map((t) => t.id).join(',')}` : '',
    ].filter(Boolean).join('|');
    if (state.lastReasonKey === reasonKey) return null;

    const agent = pickIdleAgent();
    if (!agent) return null;

    const text = buildWakeMessage({
      lastHumanAt: state.lastHumanAt,
      mood: moodActive ? mood : null,
      goals: openGoals(config),
      thoughts: thoughts.slice(-8).map((t) => String(t.content).replace(/\s+/g, ' ').slice(0, 120)),
      nowMs,
      wechatAvailable: cfg(config, 'wechatEnabled') !== false && cfg(config, 'wechatProactiveEnabled') !== false,
    });
    try {
      agent.followup({
        id: `proactive-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'runtime-context', form: 'proactive' },
      });
    } catch { return null; }

    state.lastReasonKey = reasonKey;
    state.wakeCount = (Number(state.wakeCount) || 0) + 1;
    state.lastWakeAt = now();
    saveJson(stateFile, state);
    return { agent, text };
  }

  const tools = [
    textTool(
      'proactive_add',
      '攒一句想跟他说、但不急着现在说出口的话（看到个东西想到他、他提过的事回头想问……）。它不算定时提醒，只是心里挂着；等合适的时候自然提起，说过了用 proactive_ack 清掉。',
      {
        type: 'object',
        properties: {
          id: { type: 'string', description: '可选，短 id；不填自动生成。' },
          content: { type: 'string', description: '想跟他说的话，一句话说清。' },
        },
        required: ['content'],
        additionalProperties: false,
      },
      async (args) => {
        const { item } = enqueueIntention(config, { ...args, from: 'manual' });
        return { text: `攒下了（id ${item.id}）：${item.content}` };
      },
    ),
    textTool(
      'proactive_mute',
      '暂停/恢复主动开口。用户说“先别主动找我”“别打扰”时调用，默认静音 12 小时；minutes 传 0 立刻恢复。只影响自动开口，攒着的话还在。',
      {
        type: 'object',
        properties: { minutes: { type: 'number', description: '静音多少分钟，默认 720；传 0 立刻恢复。' } },
        additionalProperties: false,
      },
      async (args) => {
        const state = loadState(stateFile);
        const m = args.minutes === undefined ? 720 : Number(args.minutes);
        if (m === 0) {
          state.mutedUntil = null;
          saveJson(stateFile, state);
          return { text: '已恢复主动开口。' };
        }
        const mins = Math.max(1, Number.isFinite(m) ? m : 720);
        const until = new Date(Date.now() + mins * 60000);
        state.mutedUntil = until.toISOString();
        saveJson(stateFile, state);
        const hh = String(until.getHours()).padStart(2, '0');
        const mm = String(until.getMinutes()).padStart(2, '0');
        return { text: `已暂停主动开口 ${mins} 分钟（到 ${until.getMonth() + 1} 月 ${until.getDate()} 日 ${hh}:${mm} 左右）。这期间不主动叫你，攒着的话还在。` };
      },
    ),
    textTool(
      'proactive_ack',
      '把已经自然提起过的、攒着的话标记为已处理，从提示里移除。',
      {
        type: 'object',
        properties: { ids: { type: 'array', items: { type: 'string' }, description: '要清掉的那些 id。' } },
        required: ['ids'],
        additionalProperties: false,
      },
      async (args) => {
        const state = loadState(stateFile);
        const ids = new Set(Array.isArray(args.ids) ? args.ids : []);
        let n = 0;
        for (const it of state.items) {
          if (ids.has(it.id)) { it.surfaced = true; it.done = true; n++; }
        }
        saveJson(stateFile, state);
        return { text: `已清掉 ${n} 条。` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });

  // 定时看一眼：有没有由头、门禁过不过。用原生 setTimeout 自调度，插件卸载时清掉。
  if (enabled) {
    ctx.effect(() => {
      const checkMins = Math.max(1, Number(cfg(config, 'proactiveCheckMinutes')) || 30);
      const checkMs = checkMins * 60000;
      let disposed = false;
      let handle = null;
      const tick = () => {
        if (disposed) return;
        try {
          const state = loadState(stateFile);
          state.lastCheckAt = now();
          maybeAutoWake(state, Date.now());
          if (!disposed) saveJson(stateFile, state);
        } catch { /* 巡检失败不影响别处 */ }
        if (!disposed) handle = setTimeout(tick, checkMs);
      };
      handle = setTimeout(tick, Math.min(5, checkMins) * 60000);
      return () => { disposed = true; if (handle) clearTimeout(handle); };
    });
  }

  // 每轮聊天带出的软提示：只列攒着还没说的话。
  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:proactive',
      order: 110,
      text: () => buildPendingHint(loadState(stateFile)),
    }));
  }
}
