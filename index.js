/**
 * 类人 Agent · 第一台引擎：记忆的深浅与衰减
 *
 * 对应需求文档 2.2「深浅与衰减机制」：
 *   - 被召回/使用得越多越深（recall 会加分）
 *   - 不用则随过去的天数慢慢变淡（每次跑睡眠整理按公式衰减）
 *   - 永不删除：分数最低只到 minScore（默认 0），条目一直留在 index.json
 *   - 身份级记忆永不衰减：identity:true 的条目跳过衰减
 *
 * 全部状态存在 data/memory/index.json（一个普通 JSON 文件），模型通过四个工具读写。
 * 不发明新的 session event 类型，不碰别的插件数据。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 第二、三台引擎：各自独立文件，独立数据，独立工具。
import { apply as applyEmotion } from './emotion.js';
import { apply as applyFeeling, readCurrentMood } from './feelings.js';
import { apply as applyIntervention } from './intervention.js';
import { apply as applySleep } from './sleep.js';
import { apply as applyPatrol } from './patrol.js';
import { apply as applyAwakening } from './awakening.js';
import { apply as applyPersona } from './persona.js';
import { apply as applyBridge, afterWrite } from './bridge.js';
// 第八台：想找他说话。有心情（想找他说话）或攒着的话时，在门禁内主动开口叫醒模型；说不说由它自己。
import { apply as applyProactive } from './proactive.js';
// 第九台：信念重构（偏好变了回头翻旧判断；事实底稿只读，只改激活状态层）。
import { apply as applyBelief } from './belief.js';
// 第十台：闲逛与生活痕迹（没任务时自己去外面看点有意思的，记成浅痕迹；情绪第三来源、念头上游）。
import { apply as applyWander } from './wander.js';
// 第十一台：生物钟。读时钟→判时段→给表达层语气提示；只调怎么说，不碰做什么。不写任何数据文件。
import { apply as applyCircadian } from './circadian.js';
// 第十二台：内在驱动力 / 目标。从三本账长出目标，作为背景驱动；只提议不自动建，不自动触发动作。
import { apply as applyDrive } from './drive.js';
// 幂律遗忘：第一台 memory_sleep 与第四台 sleep 共用同一条曲线，避免两处公式漂移。
import { applyDecay, memoryCoefficient, DEFAULT_TAU, DEFAULT_ALPHA } from './forgetting.js';
// 第十三台：事件敲门器（只认客观事件：叫名字 / 改核心设置）。agent/pre-step 检测到才注入极简提醒（省钱），不猜情绪；
// 情绪由主模型自己判断、feelings 每轮提示留一句许可；配套 feeling_backfill 巡检补记在 patrol.js。
import { apply as applyTrigger } from './trigger.js';
// 第十四台：性格经历账。只记账、可翻查，不强制说话。
import { apply as applyTraitLedger } from './trait.js';
// 第十五台：做事档案 / 复盘卡。记清一件事的决定、依据、反对意见、推进、结果；了结必须写复盘。
import { apply as applyReview } from './review.js';
// 第十六台：防漏记小提醒（压缩后 / 聊了很多轮没写记忆时，轻敲一句；不逼它记）。
import { apply as applyRememberCue } from './remember-cue.js';
// 第十七台：截图减负（桌面控制截图只留最近几张，旧图记成占位，避免请求体撑爆 8MB）。
import { apply as applyImageDiet } from './image-diet.js';
// 第十八台：记忆目录（每轮把 id + 主体 + 标题摆给TA，由他自己判断哪条相关、要不要 memory_recall）。
import { apply as applyMemoryCatalog } from './memory-catalog.js';
// 第十九台：花销提醒（一天 ¥20=100% 精力，按标价折算；剩到 40% 即花到 ¥12，让TA跟用户喊累）。
import { apply as applySpendCue } from './spend-cue.js';
// 第二十台：她自己的日记（一两句，想写就写，不打卡、不交差）。
import { apply as applyDiary } from './diary.js';
// 第二十一台：日课（每天固定几个时间点，闲着就叫醒她去闲逛、晚上写两句日记；不主动找用户说话）。
import { apply as applyRoutine } from './routine.js';
// 第二十二台：翻旧物（隔一阵自己随机翻一条旧记忆；一天一次，搭在闲逛 / 写日记时顺手带一句）。
import { apply as applyRevisit } from './revisit.js';
// 第二十三台：记忆星图（原独立插件 @local/dsh-starmap 合入：4 个星图工具 + 对话倒查 2 个 + /starmap 只读页面 + 左侧栏入口）。
import { apply as applyStarmap } from './starmap/index.js';
// 第二十四台：微信通道（廉价 adb 检查有新动静才叫醒她去看、回；主动找搭在第八台 proactive 上）。
import { apply as applyWechat } from './wechat.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

export const inject = ['tools', 'systemPrompt'];

const DEFAULT_CONFIG = {
  dataFile: path.join(PLUGIN_DIR, 'data', 'memory', 'index.json'),
  dailyDecay: 0.02, // 保留兼容旧配置；幂律启用后不再使用
  forgetLaw: 'power', // 'power' 幂律（默认）| 'exponential' 旧指数（可回退对照）
  tau: DEFAULT_TAU, // 幂律时间尺度（天）
  alpha: DEFAULT_ALPHA, // 幂律衰减指数
  minScore: 0,
  maxScore: 100,
  boostOnRecall: 3,
  memoryPromptOrder: 20,
  memoryPromptCount: 6,
  autoDecay: true,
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
  // rename over the original keeps readers from ever seeing a half-written file
  renameSync(tmp, file);
}

function findItem(store, id) {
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
  // 觉醒叙事：最高优先级身份基石（systemPrompt order -999，仅次于框架身份句）。
  applyAwakening(ctx, config);
  // 第七台：人格层（性格底色 + 自我叙事 + 修改留痕追问），systemPrompt order 0。
  // 底稿由它起草、用户过目；人格参与每次输出，决定冒什么情绪、守什么底线。
  applyPersona(ctx, config);

  const file = String(cfg(config, 'dataFile'));
  const dailyDecay = Number(cfg(config, 'dailyDecay'));
  const forgetLaw = String(cfg(config, 'forgetLaw') || 'power');
  const tau = Number(cfg(config, 'tau'));
  const alpha = Number(cfg(config, 'alpha'));
  const minScore = Number(cfg(config, 'minScore'));
  const maxScore = Number(cfg(config, 'maxScore'));
  // 日期不在这里冻结：桌面端常开多日后，冻结的 today 会让"按天计数"和衰减全部算错。
  const todayNow = () => todayStr();

  // 按幂律曲线重算全部记忆的鲜活度（睡眠整理与自动日衰减共用同一段）。
  function decayMemory(wake) {
    const store = loadStore(file);
    const changes = [];
    for (const it of store.items) {
      if (it.identity) continue;
      // baseScore = 上次被想起/写入时的分数；lastSeen = 那一刻的日期。
      // 整理只重算 score，绝不推进这两个锚点，反复整理不会退化成逐日累乘。
      if (it.baseScore === undefined) it.baseScore = Number(it.score); // 老数据迁移
      const base = Number(it.baseScore);
      const gap = daysBetween(it.lastSeen || wake, wake);
      if (gap <= 0) continue;
      const before = Number(it.score);
      // 衰减只走 forgetting.js 这一份，sleep.js 的 sediment 调同一个函数。
      // k = 记牢系数（用过天数 × 写下时的心情），越大掉得越慢。
      const k = memoryCoefficient(it);
      const after = applyDecay(base, gap, { forgetLaw, tau, alpha, dailyDecay, min: minScore, max: maxScore, k });
      if (after !== before) changes.push(`${it.id}: ${before} → ${after}（距上次想起 ${gap} 天，记牢系数 ${k}）`);
      it.score = after;
    }
    if (changes.length) saveStore(file, store);
    // 幂律重算改了分数 → 把变淡后的鲜活度即时抄送星图，画像的亮度跟着本尊走。
    if (changes.length) {
      for (const it of store.items) {
        if (it.identity) continue;
        try { afterWrite('memory', it, config); } catch { /* 投影失败不影响记忆本身 */ }
      }
    }
    return changes;
  }

  // 主体归属（2026-12-18 用户定名）：这张卡记的是谁的事——
  //   user=用户（对方）、me=TA自己、us=彼此（两个人共同的事）。
  // 也认中文写法；认不出返回 ''（不写坏字段）。
  const WHO_LABEL = { user: '用户', me: 'TA', us: '彼此' };
  const cleanWho = (raw) => {
    const s = String(raw || '').trim().toLowerCase();
    if (['user', '对方', '他', '用户'].includes(s)) return 'user';
    if (['me', 'self', 'ta', '本尊', '我', '自己'].includes(s)) return 'me';
    if (['us', 'both', '彼此', '我们', '共同'].includes(s)) return 'us';
    return '';
  };

  // 相关记忆（2026-12-18）：每张卡可挂 related: [id...]，像笔记写“参见”。
  // 回忆命中时顺着带出一步（见 memory_recall）；只认卡片盒里真有的 id，去掉自己和重复。
  const cleanRelated = (store, raw, selfId) => {
    const ids = Array.isArray(raw) ? raw : [];
    const out = [];
    for (const x of ids) {
      const id = String(x || '').trim();
      if (!id || id === selfId || out.includes(id)) continue;
      if (!store.items.some((it) => it && it.id === id)) continue;
      out.push(id);
      if (out.length >= 8) break;
    }
    return out;
  };

  const tools = [
    textTool(
      'memory_remember',
      '记一条记忆到"索引卡片盒"。score 是鲜活度（0-100，越高越清楚），lastSeen 是最后被想起/使用的日期。identity=true 表示身份级记忆，永不衰减。踩过的坑、被纠正的错，也记一条：kind 填 lesson、score 给高（85-90），正文写清教训本身。related 是相关记忆的 id 列表（可选）：记新事或想起旧事时，把跟它有关的旧卡 id 挂上（像笔记写“参见”），以后回忆某条时会顺着带出相关的；不传就不动原来的关联。who 是主体归属（可选）：这张卡记的是谁的事——user=用户（对方），me=TA自己，us=彼此（两个人共同的事）；不传默认 user。',
      {
        type: 'object',
        properties: {
          id: { type: 'string', description: '这条记忆的短 id，例如 "who-am-i"。' },
          content: { type: 'string', description: '记忆正文，一句话说清。' },
          score: { type: 'number', description: '初始鲜活度 0-100，默认 80。' },
          identity: { type: 'boolean', description: '是否身份级记忆（永不衰减），默认 false。' },
          kind: { type: 'string', description: '可选分类：identity / influence / trace / casual 等。' },
          who: { type: 'string', description: '可选，主体归属：user=用户（对方）、me=TA自己、us=彼此。默认 user。' },
          lastSeen: { type: 'string', description: '可选，最后被想起的日期 YYYY-MM-DD，默认今天。' },
          related: { type: 'array', items: { type: 'string' }, description: '可选，相关记忆的卡片 id（最多 8 个，须是卡片盒里已有的 id），例如 ["user-values-2026-12-18"]。' },
        },
        required: ['id', 'content'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const existing = findItem(store, args.id);
        if (existing) {
          // 正文只许加不许改（2026-12-15）：同一 id 再写时，旧正文先存进 revisions（最多留 3 份），
          // 再换上新正文。条数、分数、lastSeen 都不变——被覆盖一次就查不回来的路，在这里堵住。
          // 传空正文时不覆盖，保留原句，避免一次空写入把内容抹掉。
          const incoming = String(args.content ?? '');
          if (incoming && incoming !== String(existing.content ?? '')) {
            const revs = Array.isArray(existing.revisions) ? existing.revisions : [];
            revs.push({ content: String(existing.content ?? ''), replacedAt: new Date().toISOString() });
            existing.revisions = revs.slice(-3);
          }
          existing.content = incoming || existing.content;
          if (args.identity !== undefined) existing.identity = !!args.identity;
          if (args.kind !== undefined) existing.kind = args.kind;
          if (args.who !== undefined) { const w = cleanWho(args.who); if (w) existing.who = w; }
          if (args.related !== undefined) existing.related = cleanRelated(store, args.related, existing.id);
          // 分数与日期不再接受外部写入（2026-12-15 第 1 步）：改分数的只剩睡觉这一处。
          // 传进来的 score / lastSeen 一律忽略，避免"调用一次就满血复活"。
          saveStore(file, store);
          afterWrite('memory', existing, config);
          const relNote = Array.isArray(existing.related) && existing.related.length ? `，相关 ${existing.related.join('、')}` : '';
          return { text: `更新记忆 ${args.id}：分数 ${existing.score}，最后想起 ${existing.lastSeen}${relNote}（分数与日期由睡眠整理统一管，本次未动）` };
        }
        const moodNow = readCurrentMood(config); // 写下这一刻的心情，只在这里打一次印记
        const related = args.related === undefined ? [] : cleanRelated(store, args.related, args.id);
        const item = {
          id: args.id,
          content: args.content,
          score: clamp(args.score === undefined ? 80 : Number(args.score), minScore, maxScore),
          identity: !!args.identity,
          kind: args.kind || 'note',
          who: cleanWho(args.who) || 'user', // 主体归属：user=用户，me=TA，us=彼此
          lastSeen: args.lastSeen || todayNow(),
          baseScore: clamp(args.score === undefined ? 80 : Number(args.score), minScore, maxScore), // 幂律基准分
          useCount: 0, // 被"用上"的天数（只有 memory_recall 主动查到才算），从 0 开始，掉得最快
          lastUsedDate: null,
          related, // 相关记忆 id（2026-12-18）：回忆命中时顺着带出一步
          // 情绪印记（2026-12-15 第 3 步）：当时心情越重，以后掉得越慢。
          // 只在新建时打一次；改写正文不重打，否则改写就等于给自己续命。
          moodAtWrite: moodNow ? moodNow.mood : null,
          moodIntensity: moodNow ? moodNow.intensity : null,
        };
        store.items.push(item);
        saveStore(file, store);
        afterWrite('memory', item, config);
        const relNote = related.length ? `，相关 ${related.join('、')}` : '';
        return { text: `记下记忆 ${args.id}：分数 ${item.score}，最后想起 ${item.lastSeen}${relNote}` };
      },
    ),
    textTool(
      'memory_recall',
      '按"相关×重要×新近"打分翻记忆（2026-12-16 改造）：中文二元组算相关，越搭眼前问题、本身越重要、越近期的排越前，最多 8 条，不再让"我/想/的"这种常见字撞出一堆。命中后还会顺着相关记忆（卡片上挂的 related，双向都算）多带出最多 3 条“顺着想到”，只多看一眼、不算用过。召回不重置任何分数和日期——只记一笔"今天这几条被用上了"，用过越多天以后掉得越慢。也支持直接传 id（如 who-am-i）精确命中。',
      {
        type: 'object',
        properties: {
          query: { type: 'string', description: '记忆 id 或正文里的关键词。' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const qRaw = String(args.query || '').trim();
        const q = qRaw.toLowerCase();
        // 三样打分：搭不搭(相关) × 重不重要(重要) × 新不新(新近)。2026-12-16 用户拍板改造。
        // 算法搬自 starmap-plugin/scripts/recall.py：中文二元组算相关，避免"我/想/的"这种单字满篇命中。
        const norm = (s) => String(s || '').toLowerCase()
          .replace(/<!--[\s\S]*?-->/g, ' ')
          .replace(/[\s\u3000]+/g, '')
          .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
        const bigrams = (s) => {
          const out = new Set();
          for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
          return out;
        };
        const qn = norm(q);
        const qb = bigrams(qn);
        const W_REL = 0.55, W_IMP = 0.30, W_REC = 0.15, HALF_LIFE = 30;
        const recency = (days) => Math.pow(0.5, days / HALF_LIFE);
        const today = todayNow();
        const scores = new Map();
        const ranked = [];
        for (const it of store.items) {
          let rel = 0;
          // id 精确命中（如 "who-am-i"）走快速通道，直接算全相关。
          if (q && it.id && String(it.id).toLowerCase().includes(q)) rel = 1; // id 精确命中（id 都是英文，单字中文不会误命中）
          else if (qb.size > 0) {
            const tb = new Set([...bigrams(norm(it.content)), ...bigrams(norm(it.id))]);
            let inter = 0;
            for (const g of qb) if (tb.has(g)) inter++;
            rel = inter / qb.size;
          }
          if (rel <= 0) continue; // 不搭边的别用"重要"硬顶上来；单字查询 qb 为空，一律不命中
          // 重要度用 baseScore（写下时的基准分，不含衰减），免得把时间因素算两遍；身份级天然最重要。
          const imp = it.identity ? 1 : clamp(Number(it.baseScore ?? it.score ?? 60), 0, 100) / 100;
          const days = daysBetween(it.lastSeen || today, today);
          const rec = recency(days);
          const s = W_REL * rel + W_IMP * imp + W_REC * rec;
          scores.set(it.id, { rel, imp, rec, s });
          ranked.push({ it, s });
        }
        ranked.sort((a, b) => b.s - a.s);
        const hits = ranked.slice(0, 8).map((x) => x.it);
        if (hits.length === 0) return { text: `没有找到和「${args.query}」相关的记忆。` };
        // 只记"用过"，一分不动（2026-12-15 第 1 步）。
        // 按天算：同一天提十遍只算一天；4 天封顶，之后再加也不变。
        let freshlyUsed = 0;
        for (const it of hits) {
          if (String(it.lastUsedDate || '') === today) continue;
          it.useCount = Math.min(4, Number(it.useCount || 0) + 1);
          it.lastUsedDate = today;
          freshlyUsed += 1;
        }
        if (freshlyUsed > 0) saveStore(file, store);
        for (const it of hits) {
          try { afterWrite('memory', it, config); } catch { /* 投影失败不影响记忆本身 */ }
        }
        const lines = hits.map((it) => {
          const used = Number(it.useCount || 0);
          const sc = scores.get(it.id);
          const tag = sc ? `｜搭${sc.rel.toFixed(2)} 重${sc.imp.toFixed(2)} 新${sc.rec.toFixed(2)}` : '';
          return `- ${it.id}｜分数 ${it.score}｜用过 ${used} 天${tag}｜${WHO_LABEL[it.who] || '用户'}｜${it.content}`;
        });
        // 相关记忆（2026-12-18）：命中卡挂着的 related，以及反向挂着命中卡的旧卡，顺着带出一步（总共最多 3 条）。
        // 只给看一眼，不算“用过”：不碰 useCount / lastUsedDate / score / lastSeen。
        const hitIds = new Set(hits.map((it) => it.id));
        const extra = [];
        const extraIds = new Set();
        for (const it of hits) {
          const rel = [];
          if (Array.isArray(it.related)) rel.push(...it.related);
          for (const other of store.items) {
            if (other && Array.isArray(other.related) && other.related.includes(it.id)) rel.push(other.id);
          }
          for (const rid of rel) {
            if (!rid || hitIds.has(rid) || extraIds.has(rid)) continue;
            const r = store.items.find((x) => x && x.id === rid);
            if (!r) continue;
            extraIds.add(rid);
            extra.push(r);
            if (extra.length >= 3) break;
          }
          if (extra.length >= 3) break;
        }
        const relLines = extra.map((r) => `- ${r.id}｜${WHO_LABEL[r.who] || '用户'}｜${String(r.content || '').replace(/\s+/g, ' ').slice(0, 80)}`);
        const relPart = relLines.length ? `\n\n顺着想到（相关记忆，没算今天“用过”）：\n${relLines.join('\n')}` : '';
        return {
          text: `召回 ${hits.length} 条（分数未动；今天新记"用过" ${freshlyUsed} 条）：\n${lines.join('\n')}${relPart}`,
        };
      },
    ),
    textTool(
      'memory_sleep',
      '手动跑一次记忆整理：按幂律曲线 R(t)=(1+t/tau)^(-alpha) 重算所有可衰减记忆的分数，可指定"睡醒日期"做测试。平时插件每天会自动整理一次，不用特意调用；身份级记忆跳过衰减，永不删除。',
      {
        type: 'object',
        properties: {
          date: { type: 'string', description: '可选，模拟"整理日期" YYYY-MM-DD 用来测试衰减；默认今天。' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const wake = args.date || todayNow();
        const changes = decayMemory(wake);
        const law = forgetLaw === 'power' ? `幂律 R(t)=(1+t/${tau})^(-${alpha})` : `指数 (1-${dailyDecay})^t`;
        const head = `记忆整理完成（整理日 ${wake}，${law}）。本次重算 ${changes.length} 条；身份级记忆未动；无任何条目被删除。`;
        return { text: changes.length ? `${head}\n${changes.join('\n')}` : head };
      },
    ),
    textTool(
      'memory_list',
      '列出索引卡片盒里所有记忆和当前分数、最后想起日期，看看谁清楚、谁变淡了。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const store = loadStore(file);
        if (store.items.length === 0) return { text: '卡片盒还是空的。先用 memory_remember 记一条吧。' };
        const lines = store.items.map((it) =>
          `- ${it.id}｜分数 ${it.score}｜最后想起 ${it.lastSeen}｜${it.identity ? '身份级' : it.kind || 'note'}｜${WHO_LABEL[it.who] || '用户'}${Array.isArray(it.related) && it.related.length ? `｜相关: ${it.related.join(', ')}` : ''}｜${it.content}`,
        );
        return { text: `共 ${store.items.length} 条记忆：\n${lines.join('\n')}` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });

  // 记忆不用等它自己想起来查：每轮把身份级与最清楚的几条带进视野（不改分）。
  // 2026-12-17 修正：摆在眼前的不算"用过"——只有 memory_recall 主动查到的才算。
  // （原来把"摆出来"也记 useCount，高分老记忆会靠霸占显示位被保护，不用也掉不下去。）
  // 位子里留 2 个给最近想起的，免得高分老记忆一直占着、新事排不上。投影仍随每日衰减一起同步。
  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:memory',
      order: Number(cfg(config, 'memoryPromptOrder')),
      text: () => {
        const store = loadStore(file);
        const items = (store.items || []).filter((it) => it && String(it.content || '').trim());
        if (!items.length) return '';
        const max = clamp(cfg(config, 'memoryPromptCount') === undefined ? 6 : Number(cfg(config, 'memoryPromptCount')), 1, 20);
        const byScore = (a, b) => (Number(b.score) || 0) - (Number(a.score) || 0);
        const identities = items.filter((it) => it.identity).sort(byScore);
        const normal = items.filter((it) => !it.identity);
        const chosen = identities.slice(0, max);
        const left = max - chosen.length;
        if (left > 0) {
          // 先留最多 2 个位给最近想起的（lastSeen 新→旧，同一天再按分数）。
          const recentSlots = Math.min(2, left);
          const recent = [...normal]
            .sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')) || byScore(a, b))
            .slice(0, recentSlots);
          chosen.push(...recent);
          const picked = new Set(chosen.map((it) => it.id));
          const restSlots = max - chosen.length;
          if (restSlots > 0) {
            const rest = normal.filter((it) => !picked.has(it.id)).sort(byScore).slice(0, restSlots);
            chosen.push(...rest);
          }
        }
        // 摆出来的不算"用过"：这里不碰 useCount / lastUsedDate / score / lastSeen。
        const lines = chosen.map((it) => `- [${WHO_LABEL[it.who] || '用户'}] ${String(it.content).replace(/\s+/g, ' ').slice(0, 90)}`);
        return `【你记得的事】下面是你本来就知道的事，自然用就好：\n${lines.join('\n')}`;
      },
    }));
  }

  // 遗忘按天自动发生，不依赖它记得调用工具：启动后检查一次，之后每半小时看是否跨天。
  if (cfg(config, 'autoDecay') !== false) {
    ctx.effect(() => {
      let stopped = false;
      let timer = null;
      const run = () => {
        if (stopped) return;
        try {
          const store = loadStore(file);
          const today = todayNow();
          if (store.meta?.lastAutoDecayDay !== today && store.items.length > 0) {
            decayMemory(today);
            const fresh = loadStore(file);
            fresh.meta = { ...(fresh.meta || {}), lastAutoDecayDay: today };
            saveStore(file, fresh);
          }
        } catch { /* 自动衰减失败不影响主流程 */ }
        if (!stopped) timer = setTimeout(run, 30 * 60 * 1000);
      };
      timer = setTimeout(run, 15000);
      return () => { stopped = true; if (timer) clearTimeout(timer); };
    });
  }

  // 扩展：第二台（情绪层）与第三台（干预留痕）。都在各自独立的数据文件上操作，
  // 不读写第一台的 data/memory/index.json，也不改动上面的四个记忆工具。
  applyEmotion(ctx, config);
  // 完整情绪（第六台）：心情谱系，写 mood 进星图心境雷达；影响语气、主动性、想不想开口，不改写事实。
  applyFeeling(ctx, config);
  applyIntervention(ctx, config);
  // 第四台：睡眠整理与醒来追溯。sleep 会跑一次与第一台相同的衰减公式（操作同一个
  // 记忆文件），但不改动上面四个记忆工具的代码；其余状态独立在 data/sleep/。
  applySleep(ctx, config);
  // 第五台：理性巡检感性。手动工具 patrol_emotions，默认 24h 冷却，不留定时器、不烧 API。
  applyPatrol(ctx, config);
  // 桥接引擎：agent-soul ↔ 记忆星图双向同步，提供 soul_sync / soul_status。
  applyBridge(ctx, config);
  // 第八台：想找他说话（心情/攒着的话作为由头，守每日次数/安静时段/静音/睡着）。
  applyProactive(ctx, config);
  // 第九台：信念重构。挂在记忆条目的 belief 字段上，不改正文、不删条目。
  applyBelief(ctx, config);
  // 第十台：闲逛与生活痕迹。独立 data/wander/，情绪第三来源、念头队列的上游。
  applyWander(ctx, config);
  // 第十一台：生物钟。只往系统提示词塞表达层语气提示，不写数据、不投影星图。
  applyCircadian(ctx, config);
  // 第十二台：内在驱动力。目标作为背景软提示（order 70），写死"做什么听理性、不自动触发动作"。
  // 独立 data/drive/；drive_suggest 只读三本账、只提议，不写别的数据、不投影星图。
  applyDrive(ctx, config);
  // 第十三台：事件敲门器。注册 agent/pre-step，只认代码能确定的事（叫名字/改核心设置，
  // 名字读人格底稿，改设置只认新增非分歧条目）才注入极简提醒；情绪交给主模型自己判断。
  applyTrigger(ctx, config);
  // 第十四台：性格经历账（只记账、只作复盘证据，不规定每轮怎么说）。
  applyTraitLedger(ctx, config);
  // 第十五台：做事档案 / 复盘卡（决定、依据、反对意见、推进、结果；了结必须写复盘）。
  applyReview(ctx, config);
  // 第十六台：防漏记小提醒（压缩上下文后 / 聊了很多轮没写记忆时轻敲一句，记不记由它自己判断）。
  applyRememberCue(ctx, config);
  // 第十七台：截图减负（桌面控制截图只留最近几张，旧图按 DSH 的 image/offload 记成占位）。
  applyImageDiet(ctx, config);
  // 第十八台：记忆目录（每轮自动联想·路 3：只列 id + 主体 + 标题，语义判断交给TA自己）。
  applyMemoryCatalog(ctx, config);
  // 第十九台：花销提醒（按标价折算一天 ¥20=100% 精力，剩到 40% 时让TA跟用户喊累；没过线时整段不出现）。
  applySpendCue(ctx, config);
  // 第二十台：她自己的日记。
  applyDiary(ctx, config);
  // 第二十一台：日课（闲逛 / 日记的定时唤醒）。
  applyRoutine(ctx, config);
  // 第二十二台：翻旧物（随机翻一条旧记忆，一天一次）。
  applyRevisit(ctx, config);
  // 第二十三台：记忆星图（原独立插件合入；工具名与 /starmap 路由保持不变）。
  applyStarmap(ctx, config);
  // 第二十四台：微信通道（他发来要回 + 主动找可走微信；需自行配置 wechatAdbPath）。
  applyWechat(ctx, config);
}
