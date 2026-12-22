/**
 * 类人 Agent · 第九台引擎：信念重构（belief revision）
 *
 * 对应需求：偏好变了之后，回头翻「当年因为不符合旧偏好而被压下去」的记忆，
 * 看有没有能重新启用的。这是文档 2.2「B 面来路」与「闲逛痕迹由浅变深」的
 * 升级版：不只是时间让痕迹变深，而是**我自己变了**，于是旧判断该重看一遍。
 *
 * 底线（继承此前定的折中：事实底稿只读、重构只在叙事/状态层）：
 *   - content 永不改写。本引擎只给记忆挂一个 belief 状态字段，不碰正文。
 *   - 不删除任何条目。压抑 = 降低激活资格，不是抹掉。
 *   - 不自动翻案。recheck 只列候选，必须显式 belief_reactivate 才恢复；
 *     每一次压抑、重看、启用都写进审计日志，可回溯。
 *   - 星图是画像：这里先改本尊的状态，再由 bridge 投影过去，不反过来被画像定义。
 *
 * 数据：字段直接挂在 data/memory/index.json 的条目上（可选字段，旧条目无感），
 * 审计日志单独存 data/belief/audit.json。不新增 session event 类型。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterWrite } from './bridge.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  dataFile: path.join(PLUGIN_DIR, 'data', 'memory', 'index.json'),
  beliefLogFile: path.join(PLUGIN_DIR, 'data', 'belief', 'audit.json'),
  // 重新启用时把分数恢复到基准分的这个比例（1 = 完全恢复）
  reactivateRatio: 1,
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function now() {
  return new Date().toISOString();
}

function todayStr() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round(n) {
  return Math.round(n * 100) / 100;
}

function loadJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8')) ?? fallback;
  } catch {
    return fallback;
  }
}

function saveJson(file, store) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  renameSync(tmp, file);
}

function loadMemory(file) {
  const data = loadJson(file, { version: 1, items: [] });
  if (!data || !Array.isArray(data.items)) return { version: 1, items: [] };
  return data;
}

function appendAudit(config, event) {
  const file = String(cfg(config, 'beliefLogFile'));
  const store = loadJson(file, { version: 1, items: [] });
  if (!store || !Array.isArray(store.items)) store.items = [];
  const item = {
    id: `belief-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: now(),
    ...event,
  };
  store.items.push(item);
  saveJson(file, store);
  afterWrite('belief', item, config);
  return item;
}

/**
 * 偏好匹配：把旧偏好和新偏好拆成词，任一词互相包含就算「这次变更可能翻到它」。
 * 故意做得保守——宁可多列几条候选让人看，也不悄悄替人决定。
 */
export function preferenceMatches(oldPreference, newPreference) {
  const a = String(oldPreference || '').toLowerCase();
  const b = String(newPreference || '').toLowerCase();
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const tokens = (s) => s.split(/[\s,，、。;；/|·:：\-—()（）\[\]]+/).filter((t) => t.length >= 2);
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.some((t) => tb.some((u) => t.includes(u) || u.includes(t)))) return true;
  // 中文没有空格：整句会被当成一个 token，上面的词级互包含抓不到
  // 「稳健保守」vs「我现在偏稳健」这种共同内核。再按 2 字滑窗做一次交集。
  const bigrams = (s) => {
    const clean = s.replace(/[\s,，、。;；/|·:：\-—()（）\[\]]+/g, '');
    const out = new Set();
    for (let i = 0; i < clean.length - 1; i++) out.add(clean.slice(i, i + 2));
    return out;
  };
  const ga = bigrams(a);
  const gb = bigrams(b);
  for (const g of ga) if (gb.has(g)) return true;
  return false;
}

function findMemory(store, id) {
  return store.items.find((it) => it.id === id);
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
  const memoryFile = String(cfg(config, 'dataFile'));
  const maxScore = Number(cfg(config, 'maxScore') ?? 100);
  const minScore = Number(cfg(config, 'minScore') ?? 0);
  const ratio = Number(cfg(config, 'reactivateRatio') ?? 1);

  const tools = [
    textTool(
      'belief_suppress',
      '给一条记忆挂上「当初为什么被压下」的来路（B 面）：比如"不符合旧偏好 X"。事实正文不改、条目不删，只降低激活资格。以后我变了、偏好改了，能用 belief_recheck 把它翻出来重看。',
      {
        type: 'object',
        properties: {
          memoryId: { type: 'string', description: '被压下的记忆 id（用 memory_list 找）。' },
          reason: { type: 'string', description: '当初为什么压下它，一句话说清。' },
          oldPreference: { type: 'string', description: '当时的旧偏好是什么——这是日后重看的关键线索。' },
        },
        required: ['memoryId', 'reason', 'oldPreference'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadMemory(memoryFile);
        const item = findMemory(store, String(args.memoryId || ''));
        if (!item) return { text: `找不到记忆 ${args.memoryId}。先用 memory_list 看有哪些 id。` };
        if (item.identity) return { text: `${item.id} 是身份级记忆，永不压抑。` };
        item.belief = {
          status: 'suppressed',
          reason: String(args.reason || ''),
          oldPreference: String(args.oldPreference || ''),
          suppressedAt: todayStr(),
          rechecked: 0,
        };
        saveJson(memoryFile, store);
        afterWrite('memory', item, config);
        appendAudit(config, {
          action: 'suppress',
          memoryId: item.id,
          detail: `压下「${String(item.content || '').slice(0, 30)}」：${args.reason}`,
          oldPreference: String(args.oldPreference || ''),
        });
        return {
          text: `已压下 ${item.id}（分数 ${item.score} 没动、正文没改、没删除）。来路记下了：${args.reason}｜旧偏好：${args.oldPreference}。以后偏好变了，belief_recheck 会把它翻出来重看。`,
        };
      },
    ),
    textTool(
      'belief_recheck',
      '偏好变了，回头翻所有"当年因不符合旧偏好被压下"的记忆，列出可能能重新启用的候选。只列清单、不自动翻案——要启用得再调 belief_reactivate 并写理由。',
      {
        type: 'object',
        properties: {
          newPreference: { type: 'string', description: '现在新的偏好/立场，用来和当年的旧偏好比对。' },
        },
        required: ['newPreference'],
        additionalProperties: false,
      },
      async (args) => {
        const next = String(args.newPreference || '');
        const store = loadMemory(memoryFile);
        const suppressed = store.items.filter((it) => it.belief?.status === 'suppressed');
        const candidates = suppressed.filter(
          (it) => preferenceMatches(it.belief.oldPreference, next) || preferenceMatches(it.belief.reason, next),
        );
        for (const it of suppressed) {
          it.belief.rechecked = Number(it.belief.rechecked || 0) + 1;
          it.belief.lastRechecked = todayStr();
        }
        // 重看次数是元数据变化，也顺手让画像同步一次。
        saveJson(memoryFile, store);
        for (const it of candidates) afterWrite('memory', it, config);
        appendAudit(config, {
          action: 'recheck',
          memoryId: '',
          detail: `新偏好「${next}」→ 重看 ${suppressed.length} 条被压记忆，命中 ${candidates.length} 条候选`,
          newPreference: next,
        });
        if (candidates.length === 0) {
          return {
            text: `重看了 ${suppressed.length} 条被压下的记忆，没有和「${next}」对得上的。没有翻案——事实底稿不动。`,
          };
        }
        const lines = candidates.map(
          (it) => `- ${it.id}｜${it.score} 分｜旧偏好：${it.belief.oldPreference}｜压下原因：${it.belief.reason}｜${String(it.content || '').slice(0, 40)}`,
        );
        return {
          text: `偏好变成「${next}」后，有 ${candidates.length} 条旧判断值得重看：\n${lines.join('\n')}\n\n这只是候选，没自动启用。要翻案就调 belief_reactivate，写清楚为什么现在能用了。`,
        };
      },
    ),
    textTool(
      'belief_reactivate',
      '确认重新启用一条被压下的记忆：只恢复激活状态与分数，正文永不变；必须写理由，全程留审计。',
      {
        type: 'object',
        properties: {
          memoryId: { type: 'string', description: '要启用的记忆 id。' },
          reason: { type: 'string', description: '为什么现在能用了——写进审计，日后可回溯。' },
        },
        required: ['memoryId', 'reason'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadMemory(memoryFile);
        const item = findMemory(store, String(args.memoryId || ''));
        if (!item) return { text: `找不到记忆 ${args.memoryId}。` };
        if (item.belief?.status !== 'suppressed') return { text: `${item.id} 当前不是被压抑状态，无需启用。` };
        // 只改启用状态，分数与锚点一动不动（2026-12-15 第 1 步）：
        // 分数只由睡眠整理写。以前这里会把 baseScore/lastSeen 重置成今天，
        // 等于"翻案一次就满血复活"，和 recall 的 +3 是同一个病。
        item.belief.status = 'active';
        item.belief.reactivatedAt = todayStr();
        item.belief.reactivateReason = String(args.reason || '');
        saveJson(memoryFile, store);
        afterWrite('memory', item, config);
        appendAudit(config, {
          action: 'reactivate',
          memoryId: item.id,
          detail: `重新启用「${String(item.content || '').slice(0, 30)}」：${args.reason}`,
          oldPreference: item.belief.oldPreference,
        });
        return {
          text: `已重新启用 ${item.id}：只改启用状态，分数 ${item.score} 与日期 ${item.lastSeen} 均未动，正文一字未改，来路与启用理由都留了痕。`,
        };
      },
    ),
    textTool(
      'belief_list',
      '查看所有被压下的记忆、压下的原因和重看次数，以及最近的重构审计。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const store = loadMemory(memoryFile);
        const suppressed = store.items.filter((it) => it.belief?.status === 'suppressed');
        if (suppressed.length === 0) return { text: '目前没有被压下的记忆。' };
        const lines = suppressed.map(
          (it) => `- ${it.id}｜${it.score} 分｜旧偏好：${it.belief.oldPreference}｜原因：${it.belief.reason}｜重看 ${it.belief.rechecked || 0} 次`,
        );
        return { text: `共 ${suppressed.length} 条被压下（都没删、正文都没改）：\n${lines.join('\n')}` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });
}
