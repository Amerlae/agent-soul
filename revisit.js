/**
 * 类人 Agent · 第二十二台：翻旧物（隔一阵自己翻一条旧记忆）
 *
 * 不单独设闹钟：搭在闲逛、写日记的时候顺手带一句「要不要翻条旧事想想」。
 * 翻法是随机抽一条旧卡片（不是按关键词查、不是任务），一天最多翻一次（工具里硬卡）。
 * 翻到的只给她自己看：心里过一下就行；真冒出想跟他说的，放进 thought 进待开口队列，
 * 由第八台 proactive 照常守门禁，合适的时候自然提起。
 * 只读记忆卡片盒，不碰分数 / lastSeen / useCount（翻旧物不算「用过」，不给人续命）。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueIntention } from './proactive.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  revisitEnabled: true,
  revisitStateFile: path.join(PLUGIN_DIR, 'data', 'revisit', 'state.json'),
  memoryFile: path.join(PLUGIN_DIR, 'data', 'memory', 'index.json'),
  revisitMinAgeDays: 2, // 至少隔了几天没想起的才算「旧」
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function loadJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8')) ?? fallback;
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

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function daysBetween(fromDate, toDate) {
  const a = Date.parse(String(fromDate || ''));
  const b = Date.parse(String(toDate || ''));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.round((b - a) / 86400000));
}

/** 纯函数：从记忆卡里挑一条旧的可翻。挑不到返回 null。 */
export function pickOldMemory(items, today, { minAgeDays = 2, rand = Math.random } = {}) {
  const list = Array.isArray(items) ? items : [];
  const usable = list.filter((it) => it && it.id && String(it.content || '').trim() && !it.identity);
  if (!usable.length) return null;
  const ageOf = (it) => daysBetween(it.lastSeen, today);
  let pool = usable.filter((it) => {
    const age = ageOf(it);
    return age !== null && age >= minAgeDays;
  });
  if (!pool.length) pool = usable; // 都还新：放宽，至少有一条能翻
  const idx = Math.min(pool.length - 1, Math.floor(rand() * pool.length));
  return pool[idx];
}

export function revisitToolDescription() {
  return '翻旧物：闲着或写日记的时候，从旧记忆里随机翻一条以前的事（不是按关键词查，也不是任务）。一天只翻一次，今天翻过了就明天再说。翻到了心里过一下就行；真冒出想跟他说的，把话原样放进 thought（自己的口气，一句就够），会进待开口队列等合适的时候自然提起；没有就空着，别硬编。翻到啥就是啥，记不清的地方别添细节。';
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
  const enabled = cfg(config, 'revisitEnabled') !== false;
  if (!enabled) return;
  const stateFile = String(cfg(config, 'revisitStateFile'));
  const memoryFile = String(cfg(config, 'memoryFile'));
  const minAgeDays = Math.max(0, Number(cfg(config, 'revisitMinAgeDays')) || 0);

  const tools = [
    textTool(
      'memory_revisit',
      revisitToolDescription(),
      {
        type: 'object',
        properties: {
          thought: { type: 'string', description: '可选，翻到这条后想跟他说的话（自己的口气，一句就够），会进待开口队列。没有就空着。' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const d = new Date();
        const today = todayStr(d);
        const state = loadJson(stateFile, { version: 1, lastDate: null, lastId: null, lastAt: null });
        if (state.lastDate === today) {
          return { text: '今天已经翻过一条了（一天就翻一条）。翻到的那个先搁心里，改天再翻。' };
        }
        const store = loadJson(memoryFile, { items: [] });
        const picked = pickOldMemory(store?.items, today, { minAgeDays, rand: Math.random });
        if (!picked) return { text: '卡片盒里还没什么旧事可翻。' };

        saveJson(stateFile, { version: 1, lastDate: today, lastId: picked.id, lastAt: d.toISOString() });

        const age = daysBetween(picked.lastSeen, today);
        const when = picked.lastSeen ? `${picked.lastSeen} 前后记的${age !== null ? `，约 ${age} 天前` : ''}` : '早先记的';
        const lines = [
          `翻到一条旧事（${when}）：`,
          `「${String(picked.content || '').trim()}」`,
          '（翻到了就翻到了，不是任务：心里过一下就行。想跟他提，把话放进 thought；不想提就算了。别给它添细节。）',
        ];
        const thought = String(args.thought || '').trim();
        if (thought) {
          const { item } = enqueueIntention(config, { content: thought, from: 'revisit:' + picked.id });
          lines.push(`念头「${thought}」已进待开口队列（id ${item.id}），合适的时候自然会提起。`);
        }
        return { text: lines.join('\n') };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });
}
