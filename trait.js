/**
 * 性格经历账（只记账，不指挥说话）
 *
 * 设计边界：
 *   - 性格底色写在人格底稿（data/persona/index.json）里，名字由底稿自己定；这里不再写死任何底色名单；
 *   - 这个文件只是经历账：碰到跟某条性格有关的真事，记下时间、谁、什么事、我当时怎么反应、结果；
 *   - 账本跨轮保存、可翻查、可审计；复盘时某条底色累计够多次，可以想想是否要修订底稿（走 persona_revise）。
 *
 * 独立数据文件 data/trait/index.json，不碰别的引擎的数据。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  traitFile: path.join(PLUGIN_DIR, 'data', 'trait', 'index.json'),
  traitPromptOrder: 65,
  traitPromptRecent: 5,
  traitReviewThreshold: 3,
};


function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function now() {
  return new Date().toISOString();
}

function loadStore(file) {
  try {
    if (!existsSync(file)) return { version: 1, items: [] };
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object') return { version: 1, items: [] };
    if (!Array.isArray(data.items)) data.items = [];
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

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, Number(n) || 0));
}

function normalizeTrait(raw) {
  const t = String(raw || '').trim();
  if (!t) return '';
  const alias = {};
  return alias[t] || t;
}

function fmtAt(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '').slice(0, 16);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function countsOf(items) {
  const counts = {};
  for (const it of items) {
    const t = it.trait || '其他';
    if (!counts[t]) counts[t] = { total: 0, open: 0 };
    counts[t].total++;
    if ((it.status || 'open') === 'open') counts[t].open++;
  }
  return counts;
}

function countsLine(items) {
  const c = countsOf(items);
  const parts = Object.keys(c).map((t) => `${t} ${c[t].total}${c[t].open ? `（未结 ${c[t].open}）` : ''}`);
  return parts.length ? parts.join('、') : '（空）';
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
  const file = String(cfg(config, 'traitFile'));
  const threshold = clamp(cfg(config, 'traitReviewThreshold'), 1, 100);
  const recentN = clamp(cfg(config, 'traitPromptRecent'), 1, 20);

  const tools = [
    textTool(
      'trait_record',
      '记一笔真实发生的「性格经历」：碰到跟某条性格底色有关的真事，写下谁、什么事、我当时怎么反应、结果。只记真的发生过的事，不编、不为凑数。账本用于以后复盘看某条底色是不是真的立住了。',
      {
        type: 'object',
        properties: {
          trait: { type: 'string', description: '属于哪条性格底色：按人格底稿里现有的底色名填；还没定底色时，写你这次实际守住的那条（如"护短"）。' },
          who: { type: 'string', description: '涉及的人：用户/我自己/某个具体的人或一群人。' },
          event: { type: 'string', description: '发生了什么，一句话说清。' },
          reaction: { type: 'string', description: '我当时实际的反应（说了什么/做了什么/心里怎么转的）。' },
          outcome: { type: 'string', description: '结果或后来怎样，可留空。' },
          status: { type: 'string', enum: ['open', 'resolved'], description: '这笔账是否未结，默认 open。' },
        },
        required: ['trait', 'who', 'event', 'reaction'],
        additionalProperties: false,
      },
      async (args) => {
        const trait = normalizeTrait(args.trait);
        if (!trait) return { text: '没写是哪一条性格，没记。' };
        const store = loadStore(file);
        const item = {
          id: `trait_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          at: now(),
          trait,
          who: String(args.who || ''),
          event: String(args.event || ''),
          reaction: String(args.reaction || ''),
          outcome: String(args.outcome || ''),
          status: args.status === 'resolved' ? 'resolved' : 'open',
          source: 'trait_record',
        };
        store.items.push(item);
        saveStore(file, store);
        const c = countsOf(store.items)[trait] || { total: 0, open: 0 };
        const hint = c.total >= threshold
          ? `\n「${trait}」已累计 ${c.total} 笔，复盘时可考虑是否修订人格底稿（走 persona_revise 并写明理由）；改不改由复盘时判断，不自动改。`
          : '';
        return { text: `已记入经历账｜${item.id}｜[${trait}] ${fmtAt(item.at)}｜${item.who}｜${item.event}｜我的反应：${item.reaction}${item.outcome ? `｜结果：${item.outcome}` : ''}${hint}` };
      },
    ),
    textTool(
      'trait_recall',
      '翻经历账：按性格条目或关键词看真实发生过的记录与次数统计。用于复盘（某条反复出现才考虑修订人格底稿），或想想起某笔旧账时。只读，不改变任何东西。',
      {
        type: 'object',
        properties: {
          trait: { type: 'string', description: '只看某一条底色（填底色名），可留空看全部。' },
          query: { type: 'string', description: '关键词过滤（搜谁/事件/反应/结果），可留空。' },
          includeResolved: { type: 'boolean', description: '是否连已结的账一起列，默认 true。' },
          limit: { type: 'number', description: '最多列几条，默认 20。' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        if (store.items.length === 0) return { text: '经历账还是空的。碰到真事时用 trait_record 记一笔。' };
        const wantTrait = normalizeTrait(args.trait);
        const query = String(args.query || '').trim();
        const includeResolved = args.includeResolved !== false;
        const limit = clamp(args.limit === undefined ? 20 : args.limit, 1, 100);
        let list = store.items;
        if (wantTrait) list = list.filter((it) => it.trait === wantTrait);
        if (!includeResolved) list = list.filter((it) => (it.status || 'open') === 'open');
        if (query) {
          const q = query.toLowerCase();
          list = list.filter((it) => [it.who, it.event, it.reaction, it.outcome].some((v) => String(v || '').toLowerCase().includes(q)));
        }
        const shown = list.slice(-limit).reverse();
        const lines = shown.map((it) =>
          `- ${it.id}｜[${it.trait}] ${fmtAt(it.at)}｜${it.status === 'resolved' ? '已结' : '未结'}｜${it.who}｜${it.event}｜我的反应：${it.reaction}${it.outcome ? `｜结果：${it.outcome}` : ''}`,
        );
        return {
          text: `经历账共 ${store.items.length} 条；统计：${countsLine(store.items)}。\n按条件筛出 ${list.length} 条，列最近 ${shown.length} 条：\n${lines.length ? lines.join('\n') : '（没有符合条件的）'}\n（某条累计 ≥${threshold} 笔时，复盘可以想想它是不是已经立住了；要改底稿走 persona_revise。）`,
        };
      },
    ),
    textTool(
      'trait_resolve',
      '把经历账里的一笔账标记为已结（比如那件不高兴的事后来过了、说开了、放下了）。只改状态，不改原记录文字。',
      {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要结的那笔账的 id（trait_recall 里能看到）。' },
          note: { type: 'string', description: '怎么回事、为什么现在算结了，可留空。' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const it = store.items.find((x) => x.id === args.id);
        if (!it) return { text: `没找到这笔账：${args.id}` };
        it.status = 'resolved';
        it.resolvedAt = now();
        if (args.note) it.resolutionNote = String(args.note);
        saveStore(file, store);
        return { text: `已标记为已结：${it.id}｜[${it.trait}] ${it.event}${args.note ? `｜备注：${args.note}` : ''}` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });

  // 经历账软提示：只把账本摘要放进上下文当证据，绝不规定行为。
  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:trait-ledger',
      order: Number(cfg(config, 'traitPromptOrder')),
      text: () => {
        const store = loadStore(file);
        const parts = [];
        if (store.items.length > 0) {
          const recent = store.items.slice(-recentN).reverse().map((it) =>
            `- [${it.trait}] ${fmtAt(it.at)}｜${it.status === 'resolved' ? '已结' : '未结'}｜${it.who}：${it.event}（我当时：${it.reaction}）`,
          );
          parts.push(
            `【性格经历账】共 ${store.items.length} 条；${countsLine(store.items)}。\n` +
            `最近：\n${recent.join('\n')}\n` +
            `碰到跟某条底色有关的真事可以用 trait_record 记一笔；翻旧账用 trait_recall。某条累计 ≥${threshold} 次只是提醒可以复盘，要不要改底稿由你自己判断（走 persona_revise）。`,
          );
        }
        return parts.join('\n\n');
      },
    }));
  }
}
