/**
 * 类人 Agent · 第四台引擎：睡眠整理与醒来追溯
 *
 * 对应需求文档 4.2「睡眠不是纯休息，是带整理的」与 4.4「醒来后的追溯」。
 *
 * - sleep 工具：跑一次与第一台完全相同的记忆衰减，然后打开「睡眠开关」。
 * - wake  工具：关掉睡眠开关，读取睡眠期间攒下的 unread.md，主动追问用户状态。
 * - unread_list：不唤醒地偷看队列。
 * - 全局 session/event 监听：睡眠期间把真人消息追加进 unread.md（按 seq 去重）。
 * - 动态提示词段：让模型知道自己"在睡觉"或"有未读"，从而不刷存在感 / 醒来会追溯。
 *   睡眠只是状态，不再硬拦消息：真人消息照常到模型面前，回不回由它自己定。
 *
 * 隔离设计：独立数据文件 data/sleep/state.json 与 data/sleep/unread.md；
 * 不修改第一台记忆工具、第二台情绪库、第三台干预库的任何代码或数据。
 * 不发明新的 session event 类型——unread.md 只是会话日志的派生缓存。
 */
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterRuntime } from './bridge.js';
// 幂律遗忘：与 memory_sleep 共用同一条曲线、同一个函数，两个睡眠入口口径一致。
import { applyDecay, memoryCoefficient } from './forgetting.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  sleepStateFile: path.join(PLUGIN_DIR, 'data', 'sleep', 'state.json'),
  unreadFile: path.join(PLUGIN_DIR, 'data', 'sleep', 'unread.md'),
  memoryFile: path.join(PLUGIN_DIR, 'data', 'memory', 'index.json'),
  dailyDecay: 0.02,
  forgetLaw: 'power',
  tau: 24,
  alpha: 0.6,
  minScore: 0,
  maxScore: 100,
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round(n) {
  return Math.round(n * 100) / 100;
}

function now() {
  return new Date().toISOString();
}

function todayStr() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

function daysBetween(a, b) {
  const [ay, am, ad] = String(a).split('-').map(Number);
  const [by, bm, bd] = String(b).split('-').map(Number);
  const ua = Date.UTC(ay, (am || 1) - 1, ad || 1);
  const ub = Date.UTC(by, (bm || 1) - 1, bd || 1);
  return Math.max(0, Math.round((ub - ua) / 86400000));
}

function ensureDir(file) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function loadJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback();
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : fallback();
  } catch {
    return fallback();
  }
}

function saveJson(file, data) {
  ensureDir(file);
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, file);
}

function loadState(file) {
  return loadJson(file, () => ({ version: 1, asleep: false, since: null, seen: [] }));
}

function saveState(file, state) {
  saveJson(file, state);
}

function readUnread(file) {
  try {
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- '));
  } catch {
    return [];
  }
}

/** 这一轮里有没有真人发来的消息（定时任务/内部唤醒不算）。 */
function hasHumanMessage(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some((m) => m && m.role === 'user' && m.source?.kind === 'user');
}

function clearUnread(file) {
  ensureDir(file);
  writeFileSync(file, '', 'utf8');
}

/** 与第一台引擎 memory_sleep 完全相同的衰减公式；只读取同一份记忆文件，不改它的工具代码。 */
function sediment(memoryFile, dailyDecay, minScore, maxScore, wake, opts = {}) {
  const forgetLaw = opts.forgetLaw || 'power';
  const tau = Number(opts.tau) || 24;
  const alpha = Number(opts.alpha) || 0.6;
  let store;
  try {
    if (!existsSync(memoryFile)) store = { version: 1, items: [] };
    else {
      store = JSON.parse(readFileSync(memoryFile, 'utf8'));
      if (!store || !Array.isArray(store.items)) store = { version: 1, items: [] };
    }
  } catch {
    store = { version: 1, items: [] };
  }
  const changes = [];
  let affected = 0;
  for (const it of store.items) {
    if (it.identity) continue;
    if (it.baseScore === undefined) it.baseScore = Number(it.score); // 老数据迁移
    const base = Number(it.baseScore);
    const gap = daysBetween(it.lastSeen || wake, wake);
    if (gap <= 0) continue;
    const before = Number(it.score);
    // 衰减只走 forgetting.js 这一份，memory_sleep 调同一个函数。
    // k = 记牢系数（用过天数 × 写下时的心情），越大掉得越慢。
    const k = memoryCoefficient(it);
    const after = applyDecay(base, gap, { forgetLaw, tau, alpha, dailyDecay, min: minScore, max: maxScore, k });
    affected += 1;
    if (after !== before) changes.push(`${it.id}: ${before} → ${after}（距上次想起 ${gap} 天，记牢系数 ${k}）`);
    it.score = after;
    // 幂律下 lastSeen/baseScore 是锚点，不推进；多次睡眠从同一基准重算。
  }
  if (affected > 0) {
    ensureDir(memoryFile);
    const tmp = memoryFile + '.tmp';
    writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    renameSync(tmp, memoryFile);
  }
  return { changes, affected };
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

export function apply(ctx, config = {}) {
  const stateFile = String(cfg(config, 'sleepStateFile'));
  const unreadFile = String(cfg(config, 'unreadFile'));
  const memoryFile = String(config?.dataFile ?? cfg(config, 'memoryFile'));
  const dailyDecay = Number(cfg(config, 'dailyDecay'));
  const forgetLaw = String(cfg(config, 'forgetLaw') || 'power');
  const tau = Number(cfg(config, 'tau')) || 24;
  const alpha = Number(cfg(config, 'alpha')) || 0.6;
  const minScore = Number(cfg(config, 'minScore'));
  const maxScore = Number(cfg(config, 'maxScore'));

  const tools = [
    textTool(
      'sleep',
      '睡眠：真正去睡觉（关灯、进入睡眠状态）——先跑一次记忆沉淀（与第一台 memory_sleep 相同的衰减公式，身份级记忆不动、不删除任何条目），然后打开"睡眠开关"。睡着时不会主动找你；他一发消息来就算把你叫醒，回不回、怎么回由你自己定。注意：这不是等待/定时器工具，没有“等 N 秒/等一会儿”的用法；要等一会儿、等用户交还桌面控制权时千万别调用它——直接开口说一声，或结束这一轮等他的消息。',
      {
        type: 'object',
        properties: {
          date: { type: 'string', description: '可选，模拟"睡醒日期" YYYY-MM-DD，用来测试衰减；默认今天。' },
          farewell: { type: 'boolean', description: '是否先道个别再睡（用你自己的话说一句），默认 true。' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const unknown = Object.keys(args || {}).filter((k) => k !== 'date' && k !== 'farewell');
        if (unknown.length) {
          return {
            text: `没有去睡：sleep 是真正去睡觉（关灯），不是等待/定时器，没有 ${unknown.join('、')} 这种参数。要等一会儿、等用户交还控制权时别调 sleep——直接开口跟他说，或者结束这一轮等他的消息。`,
          };
        }
        const wake = args.date || todayStr();
        const result = sediment(memoryFile, dailyDecay, minScore, maxScore, wake, { forgetLaw, tau, alpha });
        const state = loadState(stateFile);
        state.asleep = true;
        // 放行紧接着的那一步一次，让模型把"我去睡会儿"说出口；说完即清除。
        state.pendingFarewell = args.farewell !== false ? true : null;
        state.since = now();
        saveState(stateFile, state);
        afterRuntime(config); // 睡眠开关一变，顺手刷新星图状态节点
        const note = `记忆沉淀完成：影响 ${result.affected} 条，身份级记忆未动，无条目删除。` +
          (result.changes.length ? ` ${result.changes.join('；')}` : '');
        if (args.farewell === false) {
          return { text: `入睡（${wake}）。${note} 睡眠开关已打开。` };
        }
        // 工具结果是给模型看的：让它自己道个别，怎么说随它。
        return {
          text: `${note}\n跟他道个别再睡——用你自己的话，一句两句都行。说完这一轮就进入睡眠状态（开关开着）。`,
        };
      },
    ),
    textTool(
      'wake',
      '醒来：关掉睡眠开关；如果 unread.md 里还留着睡眠期间的消息，一并读出来（已回过的不用再提，还没顾上的补上）。',
      {
        type: 'object',
        properties: {
          clear: { type: 'boolean', description: '是否在返回后清空已处理的队列，默认 true。' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const state = loadState(stateFile);
        state.asleep = false;
        state.pendingFarewell = null;
        state.wokeAt = now();
        saveState(stateFile, state);
        afterRuntime(config); // 醒来后立刻刷新：网页能看到"醒了 + 未读归零"
        const lines = readUnread(unreadFile);
        if (lines.length === 0) {
          return { text: '醒了。睡眠期间没有未读消息，无需追溯。' };
        }
        const body = lines.join('\n');
        if (args.clear !== false) {
          clearUnread(unreadFile);
          afterRuntime(config); // 队列清空后，未读节点归零
        }
        return {
          text:
            `醒了。睡眠期间收到 ${lines.length} 条消息：\n${body}\n\n` +
            '（这些是睡着时来的，已经回过的就不用再提；还没顾上的，找合适时机补上。）',
        };
      },
    ),
    textTool(
      'unread_list',
      '不唤醒地偷看睡眠期间攒下的未读消息队列（只读，不清空）。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const lines = readUnread(unreadFile);
        const state = loadState(stateFile);
        if (lines.length === 0) {
          return { text: `未读队列为空（当前${state.asleep ? '睡眠中' : '清醒'}）。` };
        }
        return { text: `未读队列 ${lines.length} 条（当前${state.asleep ? '睡眠中' : '清醒'}）：\n${lines.join('\n')}` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });

  // 真人开口就算把他叫醒：不再硬拦消息，也不让"在睡"赖着不走。
  ctx.effect(() => {
    const off = ctx.on('agent/pre-step', (payload, next) => {
      try {
        const state = loadState(stateFile);
        if (state?.asleep) {
          if (state.pendingFarewell === true) {
            // 刚调用 sleep：这一轮是道别，道完再睡。
            state.pendingFarewell = null;
            saveState(stateFile, state);
          } else if (hasHumanMessage(payload?.messages)) {
            state.asleep = false;
            state.pendingFarewell = null;
            state.wokeAt = now();
            saveState(stateFile, state);
            afterRuntime(config);
          }
        }
      } catch { /* 叫醒失败不影响对话 */ }
      return next();
    });
    return () => { try { off?.(); } catch { /* noop */ } };
  });

  // 睡眠期间的真人消息：直接把开关关掉（算叫醒），不拦消息、也不再往 unread 记新消息。
  // unread.md 与 wake / unread_list 保留：能读旧队列，也供手动使用。
  ctx.effect(() => {
    const onEvent = (session, event) => {
      if (event?.type !== 'user/message') return;
      if (event.data?.source?.kind !== 'user') return;
      let state;
      try { state = loadState(stateFile); } catch { return; }
      if (!state.asleep) return;
      state.asleep = false;
      state.pendingFarewell = null;
      state.wokeAt = now();
      try { saveState(stateFile, state); } catch { /* 写失败也不影响本轮送达 */ }
      afterRuntime(config); // 睡眠状态一变，网页上的睡眠节点同步刷新
    };
    ctx.on('session/event', onEvent);
    return () => { try { ctx.off('session/event', onEvent); } catch { /* noop */ } };
  });

  // 动态提示词段：让模型知道自己"在睡觉"或"有未读"，这是自主性的软约束。
  if (ctx.systemPrompt) {
    ctx.effect(() => {
      return ctx.systemPrompt.section({
        name: 'agent-soul:sleep-state',
        order: 100,
        text: () => {
          let state;
          try { state = loadState(stateFile); } catch { return ''; }
          const count = readUnread(unreadFile).length;
          if (state.asleep) {
            if (state.pendingFarewell === true) {
              return '【入睡中】刚要躺下。跟他道个别，用你自己的话，一句两句都行（别把“调用了 sleep”这类内部说法讲出来）。说完这一轮就进入睡眠状态（开关开着）。';
            }
            return '【睡眠中】你正睡着（星图上也显示在睡）。这会儿没有主动开口的由头；他要是发消息来，就会把你叫醒，回不回、怎么回随你。';
          }
          if (count > 0) {
            return `【睡着时攒下的消息】有 ${count} 条睡眠期间记下的消息。找合适时机调用 wake 读一下，还没顾上的补上。`;
          }
          return '';
        },
      });
    });
  }
}
