/**
 * 类人 Agent · 第十二台引擎：内在驱动力 / 目标（需求 5 · 从没做完的事、旧分歧、闲逛痕迹里长出目标）
 *
 * 边界（这条最重要，别越）：
 *   - 目标只作为【背景驱动力】出现在系统提示词里，写死"做什么听当前理性判断"。
 *   - 不自动触发任何动作。一个"我自己长出来的目标"要是越权指挥该做什么，
 *     那就是假自主——正是要防的"演"。这跟感理分流一脉相承：背景可以影响，不能命令行为。
 *
 * 目标 vs 念头（不混）：
 *   - 念头（proactive）= 想【说】的话，挑时机说，说完 ack 清掉。
 *   - 目标（本引擎）= 想【做/追】的事，能长能灭，持续追踪直到完成/放弃。
 *
 * 从哪长（drive_suggest，保守路子，跟 belief_recheck 一样）：
 *   扫三本账生成候选——没做完的事(proactive)、旧分歧(emotion)、闲逛用上的痕迹(wander)，
 *   只【提议候选】、不自动建目标，由我或用户挑。三本账文件可能不存在，容错跳过。
 *
 * 怎么算划掉：drive_complete 显式 完成/放弃，写原因、留 closedAt，不静默消失。
 *
 * 数据：独立 data/drive/index.json。不读写其他引擎的数据文件（suggest 只读不写）、
 * 不投影星图（先做核心；要上星图再接 bridge）。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterWrite } from './bridge.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  driveFile: path.join(PLUGIN_DIR, 'data', 'drive', 'index.json'),
  proactiveStateFile: path.join(PLUGIN_DIR, 'data', 'proactive', 'state.json'),
  emotionFile: path.join(PLUGIN_DIR, 'data', 'emotion', 'index.json'),
  wanderFile: path.join(PLUGIN_DIR, 'data', 'wander', 'index.json'),
};

const ORIGINS = ['manual', 'proactive', 'emotion', 'wander', 'suggest'];

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}
function now() { return new Date().toISOString(); }
function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }

function loadJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8')) ?? fallback;
  } catch { return fallback; }
}
function saveJson(file, data) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, file);
}
function loadDrive(file) {
  const data = loadJson(file, { version: 1, items: [] });
  if (!data || !Array.isArray(data.items)) return { version: 1, items: [] };
  return data;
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

/**
 * 从三本账生成目标候选——纯函数，接受已加载的三份数据，方便单测。
 * 只读、只提议，绝不写入。每份数据形状不认识就跳过，不攻读。
 */
export function collectCandidates(proactiveData, emotionData, wanderData) {
  const out = [];
  // 攒着还没说出口的话：proactive 里还没说、没清掉的
  for (const it of (proactiveData?.items || [])) {
    if (it.done === true || it.surfaced === true) continue;
    out.push({ content: it.content, origin: 'proactive', why: '攒着还没说出口的话' });
  }
  // 旧分歧：emotion 里保留分歧/异议类、还没重新想透的（revisitCount 低）
  for (const it of (emotionData?.items || [])) {
    const isDispute = ['保留分歧', '异议', '不认同', '不服'].includes(it.tone);
    if (!isDispute) continue;
    if (Number(it.revisitCount || 0) > 0) continue;
    out.push({ content: it.content, origin: 'emotion', why: '还没想透的旧分歧' });
  }
  // 闲逛用上的痕迹：useCount>0 或攒过念头的
  for (const it of (wanderData?.items || [])) {
    if (Number(it.useCount || 0) > 0 || (it.thought && String(it.thought).trim())) {
      out.push({ content: it.content, origin: 'wander', why: '闲逛里意外用上/攒过念头的痕迹' });
    }
  }
  return out;
}

/**
 * 背景驱动提示：把 open 目标作为背景写进系统提示词。
 * 末尾写死边界——这是背景、不是命令，做什么听当前理性判断，不自动触发动作。
 */
export function buildDriveHint(store) {
  const open = (store?.items || []).filter((it) => it.status === 'open');
  if (!open.length) return '';
  const lines = open.map((it) => `- ${it.content}${it.origin && it.origin !== 'manual' ? `（从${it.origin}长出）` : ''}`);
  return `【你正想推进的事】这些是你自己在意的目标：\n${lines.join('\n')}\n它们会影响你关注什么、想聊什么、什么时候想主动提一句；真要替用户动手做什么，先问过他。`;
}

export function apply(ctx, config = {}) {
  const file = String(cfg(config, 'driveFile'));

  const tools = [
    textTool(
      'drive_add',
      '写一个你自己想追/想推进的目标（内在驱动力）。写下来持续追踪，直到完成或放弃。它会真的影响你关注什么、想聊什么、什么时候开口；要替用户动手办事前仍然先问过他。',
      {
        type: 'object',
        properties: {
          content: { type: 'string', description: '目标是什么，一句话说清。' },
          origin: { type: 'string', enum: ORIGINS, description: '从哪长出来的：manual（自己/用户直接定）/ proactive（没做完的事）/ emotion（旧分歧）/ wander（闲逛痕迹）/ suggest（候选采纳）。默认 manual。' },
        },
        required: ['content'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadDrive(file);
        const item = {
          id: `drive_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          content: String(args.content || ''),
          origin: ORIGINS.includes(args.origin) ? args.origin : 'manual',
          status: 'open',
          reason: '',
          createdAt: now(),
          closedAt: null,
        };
        store.items.push(item);
        saveJson(file, store);
        try { afterWrite('drive', item, config); } catch { /* 投影失败不影响目标本身 */ }
        return { text: `记下目标「${item.content}」｜来源 ${item.origin}｜状态：进行中。它会成为你自己想推进的事，影响你聊什么、什么时候开口；要替用户动手前先问他。` };
      },
    ),
    textTool(
      'drive_list',
      '看正在追的目标（默认看进行中的；可看全部含已完成/放弃）。目标和"念头"不同：念头是想说的话，目标是想做的事。',
      {
        type: 'object',
        properties: { all: { type: 'boolean', description: 'true 则连同已完成/放弃的一起列出。默认 false 只看进行中。' } },
        additionalProperties: false,
      },
      async (args) => {
        const store = loadDrive(file);
        let items = store.items;
        if (args.all !== true) items = items.filter((it) => it.status === 'open');
        if (!items.length) return { text: args.all === true ? '还没有任何目标。' : '现在没有进行中的目标。' };
        const lines = items.map((it) =>
          `- ${it.id}｜${it.status === 'open' ? '进行中' : it.status === 'done' ? '已完成' : '已放弃'}｜${it.content}${it.reason ? `（${it.reason}）` : ''}`,
        );
        return { text: `共 ${items.length} 个目标：\n${lines.join('\n')}` };
      },
    ),
    textTool(
      'drive_complete',
      '把一个目标划掉——显式完成或放弃，写清原因、留痕，不静默消失。',
      {
        type: 'object',
        properties: {
          id: { type: 'string', description: '目标 id（drive_list 里能看到）。' },
          action: { type: 'string', enum: ['done', 'dropped'], description: 'done=完成了；dropped=放弃了。' },
          reason: { type: 'string', description: '为什么完成/放弃，一句话。' },
        },
        required: ['id', 'action'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadDrive(file);
        const it = store.items.find((x) => x.id === args.id);
        if (!it) return { text: `没找到目标 ${args.id}。` };
        it.status = args.action === 'dropped' ? 'dropped' : 'done';
        it.reason = String(args.reason || '');
        it.closedAt = now();
        saveJson(file, store);
        try { afterWrite('drive', it, config); } catch { /* 投影失败不影响目标本身 */ }
        const label = it.status === 'done' ? '已完成' : '已放弃';
        return { text: `目标「${it.content}」${label}。${it.reason ? '原因：' + it.reason : ''}留了痕，不会静默消失。` };
      },
    ),
    textTool(
      'drive_suggest',
      '目标从哪长出来：扫三本账（没做完的事、没想透的旧分歧、闲逛用上的痕迹），列出候选目标。只提议、不自动建——挑中哪个再用 drive_add 写下来。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const proactive = loadJson(String(cfg(config, 'proactiveStateFile')), { items: [] });
        const emotion = loadJson(String(cfg(config, 'emotionFile')), { items: [] });
        const wander = loadJson(String(cfg(config, 'wanderFile')), { items: [] });
        const candidates = collectCandidates(proactive, emotion, wander);
        if (!candidates.length) return { text: '三本账里暂时没有能长成目标的东西。' };
        const lines = candidates.map((c, i) => `${i + 1}. [${c.why}] ${c.content}`);
        return { text: `从三本账里翻出 ${candidates.length} 个候选目标（只提议，不自动建；挑中了用 drive_add 写下来）：\n${lines.join('\n')}` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });

  // 自我驱动：把 open 目标作为提示放进系统提示词——它会影响关注点、聊什么和什么时候开口。
  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:drive',
      order: 70, // 紧跟心情(50)/生物钟(60)，都在人格底色(0)之后
      text: () => buildDriveHint(loadDrive(file)),
    }));
  }
}
