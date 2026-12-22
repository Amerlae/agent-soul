/**
 * 类人 Agent · 第二台引擎：情绪层与感理分流
 *
 * 对应需求文档 2.3「情绪层」：
 *   - 感性态度层：记录"心里不服 / 保留分歧"，留下分歧，合适时可以重提或直说，不要求当场咽下。
 *   - 事情最后怎么办由用户拍板；但"照办"不等于改口——我的看法可以保留，也可以继续争。
 *   - 4.3 理性巡检感性：定期翻这些不服，重新推演（本引擎提供 emotion_list 供巡检挑选）。
 *
 * 隔离设计：分歧写进独立的 data/emotion/index.json；它不编造指令，
 * 但也不会被锁死成"内部留存"——状态为 open 的分歧会在每轮提示里露面，
 * 合适时可以重提或直说，聊通了用 emotion_resolve 结掉。
 *
 * 本文件不依赖、不修改第一台记忆引擎的任何代码或数据。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterWrite } from './bridge.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  emotionFile: path.join(PLUGIN_DIR, 'data', 'emotion', 'index.json'),
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function now() {
  return new Date().toISOString();
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function loadStore(file) {
  try {
    if (!existsSync(file)) return { version: 1, items: [] };
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data || !Array.isArray(data.items)) return { version: 1, items: [] };
    return data;
  } catch {
    return { version: 1, items: [] };
  }
}

function saveStore(file, store) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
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

// 每次返回都带上的态度：分歧可以留着，合适时重提，不要求当场咽下去。
const CONTRACT =
  '心里不认同可以直说、可以争，不必被否一句就改口；说不通就先留着，合适的时候再提。';

export function apply(ctx, config = {}) {
  const file = String(cfg(config, 'emotionFile'));

  const tools = [
    textTool(
      'emotion_record',
      '记录一条你心里还没被说服的想法、保留的分歧或异议。不是让你憋着：当下可以直接说，也可以先记下来，合适的时候（或用户问起时）再提。之后聊通了用 emotion_resolve 结掉。',
      {
        type: 'object',
        properties: {
          id: { type: 'string', description: '短 id，例如 "disagreement-001"。' },
          content: { type: 'string', description: '不服/分歧的具体内容，一句话说清。' },
          tone: { type: 'string', description: '情绪标签：不服 / 保留分歧 / 异议 / 不认同 等，默认「异议」。' },
          trigger: { type: 'string', description: '起因：什么让我这么想（对应文档的 B 面「来路」）。' },
          intensity: { type: 'number', description: '强度 0-100，默认 50。仅作内部状态，不影响行为。' },
        },
        required: ['id', 'content'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const item = {
          id: String(args.id),
          content: String(args.content),
          tone: String(args.tone || '异议'),
          trigger: String(args.trigger || ''),
          intensity: clamp(args.intensity === undefined ? 50 : Number(args.intensity), 0, 100),
          // 记录时的状态自己带：open=还搁着，合适时可以重提；不锁死在"内部留存"
          status: 'open',
          behavioralWeight: 1,
          recordedAt: now(),
          revisitCount: 0,
          lastRevisited: null,
        };
        const idx = store.items.findIndex((it) => it.id === item.id);
        if (idx >= 0) store.items[idx] = { ...store.items[idx], ...item };
        else store.items.push(item);
        saveStore(file, store);
        afterWrite('emotion', item, config);
        return {
          text:
            `已记下 ${item.id}｜${item.tone}｜强度 ${item.intensity}\n` +
            CONTRACT +
            '\n（不必当场说；之后合适时可以重提或直说，聊通了用 emotion_resolve 结掉。）',
        };
      },
    ),
    textTool(
      'emotion_list',
      '查看还没被说服/保留的分歧记录（还可看到已结的）。之后想重提或复盘时用。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const store = loadStore(file);
        if (store.items.length === 0) {
          return { text: '还没有记下任何没被说服的分歧。\n' + CONTRACT };
        }
        const lines = store.items.map(
          (it) => `- ${it.id}｜${it.tone}｜强度 ${it.intensity}｜${it.status === 'resolved' ? '已聊通' : '还搁着'}｜${it.content}${it.trigger ? '（起因：' + it.trigger + '）' : ''}`,
        );
        return { text: `共 ${store.items.length} 条分歧记录：\n${lines.join('\n')}\n${CONTRACT}` };
      },
    ),
    textTool(
      'emotion_resolve',
      '把一条分歧/异议标记为已聊通、放下了（只改状态，不改原话）。也可以先不标——搁着也行。',
      {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要结掉的条目 id（emotion_list 里能看到）。' },
          note: { type: 'string', description: '怎么聊通的/为什么放下了，可留空。' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const it = store.items.find((x) => x.id === args.id);
        if (!it) return { text: `没找到这条记录：${args.id}` };
        it.status = 'resolved';
        it.resolvedAt = now();
        if (args.note) it.resolutionNote = String(args.note);
        saveStore(file, store);
        return { text: `已标记为聊通：${it.id}｜${it.tone}｜${it.content}${args.note ? `｜备注：${args.note}` : ''}` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });

  // 还搁着的分歧每轮可以看到——不用想起来查，也不至于变成死账。
  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:emotion-open',
      order: 105,
      text: () => {
        const store = loadStore(file);
        const open = store.items.filter((it) => (it.status || 'open') !== 'resolved' && it.content);
        if (!open.length) return '';
        const top = open.slice(-4).reverse();
        const lines = top.map((it) => `- [${it.tone}] ${it.content}${it.trigger ? `（起因：${it.trigger}）` : ''}`);
        return `【还搁在心里的分歧】这些是你还没被说服、还留着的看法。不必硬提，也别让它变成死账；合适的时候可以重提或直说，聊通了用 emotion_resolve 结掉：\n${lines.join('\n')}`;
      },
    }));
  }
}
