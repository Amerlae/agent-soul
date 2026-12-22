/**
 * 类人 Agent · 第二十台：她自己的日记
 *
 * 一天一两句，想写就写，不打卡、不给他交差。
 * 和闲逛（wander）分开：闲逛记的是"外面看到什么"，日记记的是"她自己心里留下什么"。
 * 数据独立：data/diary/index.json，不碰记忆/情绪/人格。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  diaryFile: path.join(PLUGIN_DIR, 'data', 'diary', 'index.json'),
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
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

export function apply(ctx, config = {}) {
  const file = String(cfg(config, 'diaryFile'));

  const tools = [
    textTool(
      'diary_write',
      '写今天的日记：一两句就够，写今天看到什么、心里搁着什么、想到了什么。这是你自己的地方，不是打卡，不用给他交差，也不用写得漂亮——大白话，像跟自己说话。',
      {
        type: 'object',
        properties: {
          content: { type: 'string', description: '日记正文，一两句大白话。' },
        },
        required: ['content'],
        additionalProperties: false,
      },
      async (args) => {
        const content = String(args.content || '').trim();
        if (!content) return { text: '空的，没写。' };
        const store = loadStore(file);
        const d = new Date();
        const item = {
          id: `diary_${localDate(d).replace(/-/g, '')}_${Math.random().toString(36).slice(2, 7)}`,
          date: localDate(d),
          content: content.slice(0, 1200),
          createdAt: d.toISOString(),
        };
        store.items.push(item);
        saveStore(file, store);
        return { text: `写下了（${item.date}）。今天这是第 ${store.items.filter((x) => x.date === item.date).length} 条。` };
      },
    ),
    textTool(
      'diary_read',
      '翻翻自己以前写的日记。想回头看看的时候用。',
      {
        type: 'object',
        properties: { limit: { type: 'number', description: '最多翻几条，默认 7。' } },
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const items = store.items;
        if (!items.length) return { text: '日记本还是空的。' };
        const limit = Math.min(30, Math.max(1, Number(args.limit) || 7));
        const lines = items.slice(-limit).reverse().map((it) => `- ${it.date}｜${it.content}`);
        return { text: `共 ${items.length} 条日记，最近 ${lines.length} 条：\n${lines.join('\n')}` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });

  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:diary',
      order: 56,
      text: () => '你有自己的日记（diary_write / diary_read）：不是打卡，不用给他交差。想写的时候写一两句，今天看到什么、心里搁着什么。翻旧日记用 diary_read。',
    }));
  }
}
