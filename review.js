/**
 * 类人 Agent · 第十五台引擎：做事档案 / 复盘卡（需求：把"一起做事"的闭环补上）
 *
 * 解决什么：有目标和攒着的话，但没有"这件事怎么推进、结果怎样"的记录，干完就散。
 * 一张卡记清一件事的五件事：
 *   title 事项 / decision 决定 / basis 依据 / dissent 反对或保留意见 /
 *   progress 推进到哪 / outcome 结果与复盘 / status 在推进(open) 或 已了结(done)。
 *
 * 边界：
 *   - 只做档案，不自动触发动作、不替模型决定做什么；提示词里只把"在推进的事"作背景带一带。
 *   - 与 drive（内在目标）不合并：目标是想追的事，卡片是已经拍板在办的事。
 *   - 数据独立 data/review/index.json，不读写其他引擎的数据文件，不投影星图。
 *   - 了结必须写 outcome：没写结果不让关，避免又变成"干完就散"。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  reviewFile: path.join(PLUGIN_DIR, 'data', 'review', 'index.json'),
};

const STATUSES = ['open', 'done'];
const STATUS_LABEL = { open: '在推进', done: '已了结' };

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

function loadStore(file) {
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

function clip(s, n) {
  const str = String(s ?? '').replace(/\s+/g, ' ').trim();
  return str.length > n ? str.slice(0, n) + '…' : str;
}

const TEXT_FIELDS = ['title', 'decision', 'basis', 'dissent', 'progress', 'outcome'];
const FIELD_LABEL = { decision: '决定', basis: '依据', dissent: '反对', progress: '推进', outcome: '结果' };

/**
 * 在推进的事作为背景提示：只带最近改动的几张，别把整本档案塞进每轮提示词。
 */
export function buildReviewHint(store) {
  const open = (store?.items || [])
    .filter((it) => it && it.status === 'open')
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, 3);
  if (!open.length) return '';
  const lines = open.map((it) => {
    const bits = [`- ${clip(it.title, 40) || '（未命名）'}`];
    if (it.decision) bits.push(`决定：${clip(it.decision, 60)}`);
    if (it.progress) bits.push(`进展：${clip(it.progress, 60)}`);
    return bits.join('｜');
  });
  return `【你手上在推进的事】这些是你和用户一起定过的事和进展，不是新任务：\n${lines.join('\n')}\n聊到相关的事可以自然接上、提醒他当时怎么定的；别硬提。有了结果记得用 review_save 补上 outcome、status 改成 done，别干完就散。`;
}

function formatCard(it) {
  const head = `- ${it.id}｜${STATUS_LABEL[it.status] || it.status}｜${it.title || '（未命名）'}`;
  const rows = [];
  for (const k of ['decision', 'basis', 'dissent', 'progress', 'outcome']) {
    if (it[k]) rows.push(`  ${FIELD_LABEL[k]}：${it[k]}`);
  }
  return [head, ...rows].join('\n');
}

export function apply(ctx, config = {}) {
  const file = String(cfg(config, 'reviewFile'));

  const tools = [
    textTool(
      'review_save',
      '记一张"做事档案/复盘卡"：一件事怎么定的（决定、依据、反对意见）、推进到哪、结果怎样。新建不传 id（必填 title）；更新传 id，只改传进来的字段。了结时 status=done 必须带 outcome（结果/复盘），不写结果不让关。正事有决定、有进展、做完了、或踩了坑时用。',
      {
        type: 'object',
        properties: {
          id: { type: 'string', description: '更新已有卡片时填（review_list 里能看到）；新建不填。' },
          title: { type: 'string', description: '事项是什么，一句话。新建必填。' },
          decision: { type: 'string', description: '决定：这件事选了哪条路/怎么办。' },
          basis: { type: 'string', description: '依据：为什么这么定。' },
          dissent: { type: 'string', description: '反对或保留意见：谁不服、分歧在哪；没有可不填。' },
          progress: { type: 'string', description: '推进到哪了：最近一步做成什么、卡在哪。' },
          outcome: { type: 'string', description: '结果/复盘：做成了什么样、没成也写清为什么、下次注意什么。了结(done)时必填。' },
          status: { type: 'string', enum: STATUSES, description: 'open=在推进（默认）；done=已了结（必须带 outcome）。' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const status = args.status === undefined ? undefined : String(args.status);
        if (status !== undefined && !STATUSES.includes(status)) {
          return { text: `status 只能是 open 或 done。` };
        }

        if (args.id !== undefined && args.id !== null && String(args.id).trim() !== '') {
          const id = String(args.id).trim();
          const it = store.items.find((x) => x && x.id === id);
          if (!it) return { text: `没找到卡片 ${id}，先用 review_list 看看 id。` };
          const nextStatus = status ?? it.status;
          const nextOutcome = args.outcome !== undefined ? String(args.outcome || '').trim() : String(it.outcome || '').trim();
          if (nextStatus === 'done' && !nextOutcome) {
            return { text: `要了结就得写结果/复盘（outcome）：做成了什么样，或没成为什么；不写结果不让关。` };
          }
          for (const k of TEXT_FIELDS) {
            if (args[k] !== undefined) it[k] = String(args[k] ?? '').trim();
          }
          if (status !== undefined) {
            it.status = status;
            it.closedAt = status === 'done' ? (it.closedAt || now()) : null;
          }
          it.updatedAt = now();
          saveJson(file, store);
          return { text: `已更新卡片「${it.title || id}」｜${STATUS_LABEL[it.status]}。` };
        }

        const title = String(args.title || '').trim();
        if (!title) return { text: '新建卡片要说清是什么事（title）。' };
        const nextStatus = status ?? 'open';
        const outcome = String(args.outcome || '').trim();
        if (nextStatus === 'done' && !outcome) {
          return { text: `要了结就得写结果/复盘（outcome）：做成了什么样，或没成为什么；不写结果不让关。` };
        }
        const item = {
          id: `review_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          title,
          decision: String(args.decision || '').trim(),
          basis: String(args.basis || '').trim(),
          dissent: String(args.dissent || '').trim(),
          progress: String(args.progress || '').trim(),
          outcome,
          status: nextStatus,
          createdAt: now(),
          updatedAt: now(),
          closedAt: nextStatus === 'done' ? now() : null,
        };
        store.items.push(item);
        saveJson(file, store);
        return { text: `记下卡片「${item.title}」｜${STATUS_LABEL[item.status]}｜id：${item.id}。后面有进展或结果用 review_save 传 id 补上。` };
      },
    ),
    textTool(
      'review_list',
      '看做事档案/复盘卡：默认只看在推进的，all=true 连已了结的一起看；可用 query 按关键词筛。',
      {
        type: 'object',
        properties: {
          all: { type: 'boolean', description: 'true 则连同已了结的一起列出。默认 false 只看在推进的。' },
          query: { type: 'string', description: '可选：关键词，匹配事项/决定/依据/进展/结果。' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        let items = store.items.filter((it) => it && typeof it === 'object');
        if (args.all !== true) items = items.filter((it) => it.status === 'open');
        const q = String(args.query || '').trim().toLowerCase();
        if (q) {
          items = items.filter((it) => TEXT_FIELDS.some((k) => String(it[k] || '').toLowerCase().includes(q)));
        }
        if (!items.length) {
          return { text: args.all === true ? '还没有任何卡片。' : '现在没有在推进的事。' };
        }
        items = items.slice().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
        const shown = items.slice(0, 20);
        const more = items.length > shown.length ? `\n（还有 ${items.length - shown.length} 张没显示，用 query 筛。）` : '';
        return { text: `共 ${items.length} 张卡片：\n${shown.map(formatCard).join('\n')}${more}` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });

  // 在推进的事作为背景提示（order 80，紧跟驱动力 70 之后）：只带最近几张，不塞整本档案。
  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:review',
      order: 80,
      text: () => buildReviewHint(loadStore(file)),
    }));
  }
}
