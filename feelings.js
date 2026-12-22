/**
 * 类人 Agent · 完整情绪引擎（心情谱系 / feeling）
 *
 * 这是第二台引擎的补全。第二台 emotion.js 管的是「心绪」——不服/保留分歧/异议，
 * 是内部态度，只记录不执行；本引擎管的是「心情」——真实发生的感受，会进星图的
 * 心境雷达与日历。两本账，不混：心绪不写 mood，心情写 mood。
 *
 * 词表是「开放的」：SUGGESTED_MOODS 只是常用词提醒（含兴奋、害怕），不是限制。
 * 它真冒出一个表外的感受，就照实记那个词——本尊定义情绪，画像（星图前端）来适配。
 * 星图前端对未知 mood 有兜底显示，所以鼓起勇气写新词也不会把网页搞崩。
 *
 * 感理分流：
 *   - 分歧/异议：记在 emotion.js 的独立账本里，状态 open；合适时可以重提或直说，聊通了用 emotion_resolve 结掉。
 *   - 心情：layer=expression、behavioralWeight=1 —— 会影响语气、主动性和想不想开口，
 *     但不改写事实、答应过的事和该办的正事（这些照旧）。
 *   也就是说：我可以因为开心而说话轻快点，但你要我查的东西照查、该汇报的照汇报。
 *
 * 情绪来源（source）：关系里 / 回忆里 / 闲逛里 / 任务里。闲逛引擎还没做，字段先留好。
 * 情绪产生：挂在真实发生的事件上，触发了才记一条（带强度），不凭空写、不演给用户看。
 *
 * 本文件不改动 emotion.js / intervention.js / 第一台记忆引擎的任何代码或数据。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterWrite } from './bridge.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  feelingFile: path.join(PLUGIN_DIR, 'data', 'feeling', 'index.json'),
  currentFile: path.join(PLUGIN_DIR, 'data', 'feeling', 'current.json'),
  calmAfterHours: 12, // 超过这么久没新心情，就认为平复了、倾向平静
};

// 常用词提醒——只是给用户/模型看的常见例子，不是封闭枚举。
// 它真实感受到什么就写什么词（包括兴奋、害怕，以及任何表外新词）。
export const SUGGESTED_MOODS = ['开心', '期待', '感动', '好奇', '平静', '难过', '愧疚', '生气', '不安', '兴奋', '害怕'];
export const SOURCES = ['关系里', '回忆里', '闲逛里', '任务里'];

// 这份心情把你往哪边推：记心情时由本尊按真实感受自己标，不看心情叫什么词。
export const LEANS = ['想找他说话', '想自己待会儿'];
export const LEAN_TALK = LEANS[0];
export const LEAN_ALONE = LEANS[1];

function normalizeLean(raw) {
  const s = String(raw ?? '').trim();
  return LEANS.includes(s) ? s : null;
}

// 兼容旧名字：MOODS 不再是"受控枚举"，只是常用词提醒的别名。
export const MOODS = SUGGESTED_MOODS;

// 心情词归一：trim + 限长，拒绝空串；开放接受任何真实词，不偷换成"平静"。
function normalizeMood(raw) {
  const s = String(raw ?? '').trim().slice(0, 12);
  return s || '平静';
}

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

/**
 * 当前心情的"平复"：读到的时候按距上次记录的时间做一次软衰减，
 * 不写文件（读时计算），超过 calmAfterHours 就倾向平静。
 */
function currentEffective(currentFile, calmAfterHours) {
  const cur = loadJson(currentFile, null);
  if (!cur || !cur.mood) return null;
  const hours = (Date.now() - new Date(cur.recordedAt || 0).getTime()) / 3600000;
  const settled = hours > calmAfterHours;
  return {
    mood: settled ? '平静' : normalizeMood(cur.mood),
    intensity: settled ? Math.round(clamp(Number(cur.intensity || 0) * 0.4, 0, 100)) : cur.intensity,
    rawMood: cur.mood,
    hours: Math.round(hours * 10) / 10,
    settled,
    lean: settled ? null : normalizeLean(cur.lean), // 平复了，这个标记也失效
    content: String(cur.content || ''),
    recordedAt: cur.recordedAt || null,
  };
}

// 不设词表、不猜语气：只留这一句许可，记不记由它自己按真实感受定。
const FEEL_PERMISSION = '刚才聊着要是真让你有点什么，顺手用 feeling_record 记一笔；没有就算了。';

function modulationHint(eff) {
  if (!eff) return `现在没有记录中的心情，用平常语气即可。${FEEL_PERMISSION}`;
  const note = eff.settled ? `（${eff.rawMood} 已过去约 ${eff.hours} 小时，多半平复了）` : '';
  const lean = eff.lean ? `，${eff.lean}` : '';
  return `【当前心情】${eff.mood}（强度 ${eff.intensity}${lean}）${note}。带着这个心情说话：语气、想不想主动开口、接不接话都可以受它影响；事实、答应过的事和该办的正事照旧。${FEEL_PERMISSION}`;
}

/**
 * 供记忆写入时读取"当下心情"用（2026-12-15 第 3 步）。
 * 与 feeling_current 工具、注入系统提示词的那段，读的是同一份状态、同一个平复规则，
 * 不另起一套算法。
 */
export function readCurrentMood(config = {}) {
  const eff = currentEffective(String(cfg(config, 'currentFile')), Number(cfg(config, 'calmAfterHours')));
  if (!eff) return null;
  return {
    mood: eff.mood,
    intensity: Math.round(clamp(Number(eff.intensity) || 0, 0, 100)),
    settled: !!eff.settled,
    rawMood: eff.rawMood,
    lean: eff.lean,
    content: eff.content,
    recordedAt: eff.recordedAt,
  };
}

export function apply(ctx, config = {}) {
  const feelingFile = String(cfg(config, 'feelingFile'));
  const currentFile = String(cfg(config, 'currentFile'));
  const calmAfterHours = Number(cfg(config, 'calmAfterHours'));

  const tools = [
    textTool(
      'feeling_record',
      '记一条真实心情，带来源、起因、强度，并顺手标一下这份心情把你往哪边推（想找他说话 / 想自己待会儿）——按你此刻真实的感觉选，不看心情叫什么词。常见词：开心/期待/感动/好奇/平静/难过/愧疚/生气/不安/兴奋/害怕；但词表是开放的——真冒出别的感受就照实写那个词，不要硬套。只有真发生了才记，不凭空写、不演。写入后更新"当前心情"，并投影到星图心境雷达（写 mood 字段；星图对未知词有兜底显示，不会崩）。心情会真的影响你此刻的语气、想不想主动开口（标了"想自己待会儿"且劲头重时，缓过来之前不会主动找你）；事实和答应过的事照旧。',
      {
        type: 'object',
        properties: {
          mood: { type: 'string', description: '感受名。常见：开心/期待/感动/好奇/平静/难过/愧疚/生气/不安/兴奋/害怕；开放词表，真实感受是什么就写什么（如"哭笑不得""松了口气"），不必套进固定几格。' },
          lean: { type: 'string', enum: LEANS, description: '这份心情把你往哪边推：想找他说话 / 想自己待会儿。按你此刻真实的感觉选，不看心情叫什么词。' },
          content: { type: 'string', description: '这份心情是因什么而起的一句话，例如"他当面夸了我一句"。' },
          source: { type: 'string', enum: SOURCES, description: '来源：关系里 / 回忆里 / 闲逛里 / 任务里，默认 关系里。' },
          trigger: { type: 'string', description: '具体起因、来路，可留空。' },
          intensity: { type: 'number', description: '强度 0-100，默认 50。' },
        },
        required: ['mood', 'content', 'lean'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadJson(feelingFile, { version: 1, items: [] });
        if (!Array.isArray(store.items)) store.items = [];
        const item = {
          id: `feel_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          mood: normalizeMood(args.mood),
          content: String(args.content || ''),
          source: SOURCES.includes(args.source) ? args.source : '关系里',
          trigger: String(args.trigger || ''),
          intensity: clamp(args.intensity === undefined ? 50 : Number(args.intensity), 0, 100),
          lean: normalizeLean(args.lean),
          // 心情能影响表达和主动性（是否开口、语气、接不接话），但不改写事实
          layer: 'expression',
          behavioralWeight: 1,
          recordedAt: now(),
        };
        store.items.push(item);
        saveJson(feelingFile, store);
        // 更新当前心情（本尊发生的事，画像跟着走）
        saveJson(currentFile, { mood: item.mood, intensity: item.intensity, source: item.source, lean: item.lean, content: item.content, recordedAt: item.recordedAt });
        afterWrite('feeling', item, config);
        return {
          text: `已记下心情「${item.mood}」｜强度 ${item.intensity}${item.lean ? '｜' + item.lean : ''}｜来源 ${item.source}。\n` +
            `这是你此刻的心情，会影响你接下来怎么说话、想不想开口；事实和该办的正事照旧。`,
        };
      },
    ),
    textTool(
      'feeling_current',
      '查看当前心情（含随时间平复的软衰减），返回此刻心情的提示——它会影响你说话的语气和想不想开口。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const eff = currentEffective(currentFile, calmAfterHours);
        return { text: modulationHint(eff) };
      },
    ),
    textTool(
      'feeling_list',
      '列出最近的心情记录（默认 10 条），看看这段日子情绪的分布和来路。',
      {
        type: 'object',
        properties: { limit: { type: 'number', description: '最多列几条，默认 10。' } },
        additionalProperties: false,
      },
      async (args) => {
        const store = loadJson(feelingFile, { version: 1, items: [] });
        const items = Array.isArray(store.items) ? store.items : [];
        if (items.length === 0) return { text: '还没有记过心情。' };
        const limit = clamp(args.limit === undefined ? 10 : Number(args.limit), 1, 100);
        const lines = items.slice(-limit).reverse().map(
          (it) => `- ${it.mood}｜强度 ${it.intensity}｜${it.source}｜${it.content}${it.trigger ? '（起因：' + it.trigger + '）' : ''}`,
        );
        return { text: `共 ${items.length} 条心情，最近 ${lines.length} 条：\n${lines.join('\n')}` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });

  // 每轮把当前心情作为一段提示放进系统提示词：它可以影响语气、主动性和想不想开口。
  // 人格底色当下是什么样，这段就跟着那个底色说话。
  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:feeling',
      order: 50,
      text: () => modulationHint(currentEffective(currentFile, calmAfterHours)),
    }));
  }
}
