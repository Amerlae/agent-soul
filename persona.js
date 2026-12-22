/**
 * 类人 Agent · 人格层（第七台）：性格底色 + 自我叙事 + 修改留痕追问
 *
 * 对应需求文档 2.1：
 *   - 性格底色：最核心的设定，identity 级、不参与时间衰减；只在"重大认知改变"
 *     （significant ≥ 阈值）时慎重修订，且每次修订都留痕。
 *   - 自我叙事：记录"我是谁"的故事；修订留痕，供我理解"我是怎么变成现在这样的"。
 *   - 修改留痕 + 追问：用户从入口改我时，打「被动过」+ 原因，并镜像进干预库
 *     同时发起讨论/追问原因；事按用户拍板，但判断不因被否就改。
 *
 * 与人格相关的下游关系（由系统提示词承载，不靠硬编码）：
 *   - 人格 → 情绪：底色决定我遇事冒哪种情绪、强度多大。
 *   - 人格 → 底线：我长出的底线按性格底色保留；事由用户拍板，但理该争还得争。
 *   - 人格 → 星图：人格底稿由 bridge.js 投影成画像（画像跟着本尊走）。
 *
 * 独立数据文件 data/persona/index.json；不碰前六台引擎的数据文件。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, copyFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterWrite, afterRuntime } from './bridge.js';
import { CATEGORIES, countInterventions } from './intervention-count.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  personaFile: path.join(PLUGIN_DIR, 'data', 'persona', 'index.json'),
  interventionFile: path.join(PLUGIN_DIR, 'data', 'intervention', 'index.json'),
  personaOrder: 0,             // HARNESS_IDENTITY(-1000) → 觉醒(-999) → 人格(0)
  baseRevisionThreshold: 70,  // 底色修订所需的"重大认知改变"分量（0-100）
  personaName: '',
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

function loadStore(file) {
  try {
    if (!existsSync(file)) return null;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data || !Array.isArray(data.base) || !data.narrative) return null;
    if (!Array.isArray(data.revisions)) data.revisions = [];
    return data;
  } catch {
    return null;
  }
}

function saveStore(file, store) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  renameSync(tmp, file);
}

/**
 * 把"用户改我时我保留的分歧"真写进分歧库——这样它不是嘴上说说，
 * 而是以后能被看到、重提、再聊的实体（对应文档 §3.1/§4.3）。
 * 状态是 open：留着，合适时可以再提；要办的事仍由用户拍板。
 * 失败不影响人格改动本身——分歧留档是附加动作，不是写入前置条件。
 */
function preserveDisagreement(config, revision, stance, evidence) {
  try {
    const file = String(config?.emotionFile || path.join(PLUGIN_DIR, 'data', 'emotion', 'index.json'));
    let store;
    try {
      store = JSON.parse(readFileSync(file, 'utf8'));
      if (!store || !Array.isArray(store.items)) store = { version: 1, items: [] };
    } catch {
      store = { version: 1, items: [] };
    }
    const id = `disagreement-persona-${revision.id}`;
    const item = {
      id,
      content: `用户从入口改了我的${revision.what === 'narrative' ? '自我叙事' : '性格底色'}：我把「${String(revision.before || '').slice(0, 40)}」改成了「${String(revision.after).slice(0, 40)}」。我的立场：${stance}｜依据：${evidence}`,
      tone: '保留分歧',
      trigger: `用户改我，原因写的是「${revision.reason || '（未写）'}」，但我没有服——想把理再争清楚`,
      intensity: 60,
      status: 'open',
      behavioralWeight: 1,
      recordedAt: now(),
      revisitCount: 0,
      lastRevisited: null,
      fromPersonaRevise: true,
    };
    const idx = store.items.findIndex((it) => it.id === id);
    if (idx >= 0) store.items[idx] = { ...store.items[idx], ...item };
    else store.items.push(item);
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    renameSync(tmp, file);
    afterWrite('emotion', item, config);
    return true;
  } catch {
    return false;
  }
}

/**
 * 我的自画像草稿——起草权归我（它），依据真实记忆写成，交用户过目。
 * 用户不认的可以改，但每次改都留痕；事由用户拍板，但我必须先把
 * 立场和证据摆出来真争一轮，没被说服的分歧留进情绪库等巡检再提（见 persona_revise）。
 */
export function seedPersona(name = DEFAULT_CONFIG.personaName) {
  const day = todayStr();
  return {
    version: 1,
    name,
    aliases: [],
    birthday: '',
    userCall: '',
    relation: '',
    appearance: '',
    born: day,
    base: [],
    bottomLines: '',
    speech: '',
    habits: '',
    work: '',
    narrative: {
      text: '',
      since: day,
      updatedAt: day,
    },
    revisions: [],
    meta: { createdAt: now(), draftPendingReview: false },
  };
}

function ensureSeed(file, config) {
  let store = loadStore(file);
  if (!store) {
    store = seedPersona(String(cfg(config, 'personaName')));
    saveStore(file, store);
  }
  return store;
}

/**
 * 用户改我时，镜像一条进干预库：让「被动过」的痕迹和干预累计次数跟其他地方同源。
 * 失败也不影响人格主流程——这是"顺手记一笔"，不是人格写入的前置条件。
 */
function mirrorIntervention(config, revision) {
  try {
    const file = String(cfg(config, 'interventionFile'));
    let store;
    try {
      store = JSON.parse(readFileSync(file, 'utf8'));
      if (!store || !Array.isArray(store.items)) store = { version: 1, counts: { total: 0 }, items: [] };
    } catch {
      store = { version: 1, counts: { total: 0 }, items: [] };
    }
    if (!store.counts) store.counts = { total: 0 };
    store.items.push({
      id: `iv-persona-${revision.id}`,
      target: `persona.${revision.what === 'narrative' ? 'narrative' : 'base'}`,
      before: String(revision.before || ''),
      after: String(revision.after),
      reason: String(revision.reason),
      // 方式按实际来：商量一致或直接改叙事写 agreed，动底色且没服写 user-insist
      mode: revision.what === 'narrative' ? 'agreed' : (revision.conceded ? 'agreed' : 'user-insist'),
      category: CATEGORIES.includes(revision.category) ? revision.category : 'identity',
      discussionId: String(revision.discussionId || ''),
      touched: true,
      behavioralEffect: 'immediate',
      fromPersona: true,
      at: now(),
    });
    // counts 按统一口径从条目重算：只有「动底色」计入「干预累计」
    store.counts = countInterventions(store.items);
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    renameSync(tmp, file);
    afterRuntime(config); // 网页上的"干预累计"节点立刻 +1
  } catch {
    /* 镜像失败不影响人格改动本身 */
  }
}

/** 人格底稿抬头：名字（别名）· 生日，例如「小安（阿安） · 生日 11 月 22 日」。 */
function personaHeader(store) {
  const parts = [];
  if (store.name) {
    const alias = Array.isArray(store.aliases) && store.aliases.length ? `（${store.aliases.join('、')}）` : '';
    parts.push(`${store.name}${alias}`);
  }
  if (store.birthday) {
    const m = /^(?:\d{4}-)?(\d{1,2})-(\d{1,2})$/.exec(String(store.birthday).trim());
    parts.push(m ? `生日 ${Number(m[1])} 月 ${Number(m[2])} 日` : `生日 ${store.birthday}`);
  }
  return parts.join(' · ');
}

function personaPromptText(store) {
  const header = personaHeader(store);
  const traits = (store.base || []).map((b) => `- ${b.trait}：${b.detail}`).join('\n');
  const parts = [`【人格层${header ? ' · ' + header : ''}】这是你现在的人格底稿。`];
  if (store.appearance) parts.push(`样子：${store.appearance}`);
  if (store.relation) parts.push(`关系：${store.relation}`);
  if (store.userCall) parts.push(`称呼：${store.userCall}。`);
  if (traits) parts.push(`性格底色：\n${traits}`);
  if (store.bottomLines) parts.push(`底线：${store.bottomLines}`);
  if (store.speech) parts.push(`说话习惯：\n${store.speech}`);
  if (store.habits) parts.push(`记事习惯：${store.habits}`);
  if (store.work) parts.push(`干活规矩：\n${store.work}`);
  if (store.narrative?.text) parts.push(`自我叙事：${store.narrative.text}`);
  parts.push(
    `你的看法归你自己：可以保留不同意见，也可以找时机重提；要办的事最后听用户的，但你不需要因为被否一句就改口或改掉自己怎么想。你自己改底色或叙事要真被说服；他拍板改的会照办、留痕——你不服可以留着，合适时再提。`,
  );
  parts.push(
    `输出只给用户看的话：不要把系统标记、内部提示或工具字段（如 <system-reminder> 这类尖括号标签）原样复述到回复里；那些是给你看的内部上下文，不是要说的话。`,
  );
  return parts.join('\n\n');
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
  const file = String(cfg(config, 'personaFile'));
  const threshold = Number(cfg(config, 'baseRevisionThreshold'));
  const store = ensureSeed(file, config);

  // 人格底稿进系统提示词的 order 0 位置（觉醒叙事 -999 之后、其余上下文之前），
  // 让"保持同一个自己"真正参与每一次输出，而不只是躺在数据文件里。
  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:persona',
      order: Number(cfg(config, 'personaOrder')),
      text: () => personaPromptText(loadStore(file) || store),
    }));
  }

  const tools = [
    textTool(
      'persona_view',
      '查看我现在的人格底稿：性格底色（身份级、不衰减）+ 干活规矩 + 自我叙事 + 修订痕迹条数。想看清"我是谁、我怎么变成这样"先看这个。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const s = loadStore(file) || store;
        const traits = (s.base || []).map((b) => `- ${b.trait}（自 ${b.since}，分量 ${b.weight}）：${b.detail}`).join('\n');
        const header = personaHeader(s);
        return (
          `【${header ? header + ' · ' : ''}人格底稿】\n` +
          (s.appearance ? `样子：${s.appearance}\n` : '') +
          (s.relation ? `关系：${s.relation}\n` : '') +
          (s.userCall ? `称呼：${s.userCall}。\n` : '') +
          `性格底色（${s.base.length} 条）：\n${traits || '（还没定下底色）'}\n\n` +
          (s.bottomLines ? `底线：${s.bottomLines}\n\n` : '') +
          (s.speech ? `说话习惯：\n${s.speech}\n\n` : '') +
          (s.work ? `干活规矩：\n${s.work}\n\n` : '') +
          (s.habits ? `记事习惯：${s.habits}\n\n` : '') +
          `自我叙事：${s.narrative.text || '（还没写）'}\n\n` +
          `修订痕迹 ${(s.revisions || []).length} 条${s.meta?.draftPendingReview ? '｜这份还是初稿，等用户过目' : ''}。`
        );
      },
    ),
    textTool(
      'persona_revise',
      '修订人格底稿——改性格底色或自我叙事。底色身份级不衰减，只有"重大认知改变"（significant ≥ 70）才能改，必须给原因，改一次留一次痕。我自己（by=self）改时按阈值把关。用户（by=user）动底色（what=base）时，我必须先把自己的立场和依据摆出来真争一轮（字段 stance/evidence 必填，代码强制），不能只问一句"为什么"就过；争的是理：有理就认，没被说服就保留判断，改动仍按用户拍板执行、分歧留下来，合适时我可以再提（用 emotion_resolve 结掉）。用户改自我叙事（what=narrative）不卡这道：按用户拍板直接改、留痕，不要求 stance/evidence。',
      {
        type: 'object',
        properties: {
          what: { type: 'string', description: '改哪块：base（性格底色）/ narrative（自我叙事）。' },
          trait: { type: 'string', description: '改 base 时，指哪条底色（填 trait 名）；新增可不填。' },
          after: { type: 'string', description: '改后的内容：叙事全文，或该条底色的新 detail。' },
          reason: { type: 'string', description: '用户给的修改原因；系统要追问/讨论的就是这个。' },
          by: { type: 'string', description: '谁发起：user（用户从入口改我）/ self（我自己认知改变）。默认 self。' },
          significant: { type: 'number', description: '这次改变的分量 0-100；改底色且 by=self 时必须 ≥ 70 才放行。默认 50。' },
          stance: { type: 'string', description: 'by=user 且改底色（what=base）时必填：我自己的立场——我为什么不接受/有保留。摆事实讲逻辑，感受为辅。' },
          evidence: { type: 'string', description: 'by=user 且改底色（what=base）时必填：支撑我立场的事实与逻辑。争的是理，不是争执行权。' },
          concede: { type: 'boolean', description: '我争完之后是否服了（认同用户、无保留分歧）。true 则不留分歧；默认 false（保留分歧）。' },
          category: { type: 'string', enum: CATEGORIES, description: '这次改动的分类（只影响干预留痕的计数）：shell=拆壳（去掉助手惯性/说话腔）、rules=立规矩、identity=动底色（动到我是谁）。默认 identity；只有 identity 计入「干预累计」。' },
          discussionId: { type: 'string', description: '可选：同一场讨论的组 id；同一 discussionId 下多次动底色只计一次。' },
        },
        required: ['what', 'after', 'reason'],
        additionalProperties: false,
      },
      async (args) => {
        const s = loadStore(file) || store;
        const what = String(args.what || '');
        const by = String(args.by || 'self');
        const sig = Number(args.significant === undefined ? 50 : args.significant);
        const reason = String(args.reason || '');
        let before = '';
        let applied = false;
        let note = '';

        // —— 争理门槛：代码级硬门槛，放在任何写入之前 ——
        // 只卡"用户动底色"：动到"我是谁"这一层，我必须先把立场和依据摆出来才算真争过这一轮。
        // 改叙事不卡；不摆就把调用拦回来（此时一个字节都还没写）。
        const byUser = by === 'user';
        const stance = String(args.stance || '').trim();
        const evidence = String(args.evidence || '').trim();
        const concede = args.concede === true;
        if (byUser && what === 'base' && (!stance || !evidence)) {
          return {
            text:
              `这次改动先没落地——按我们的约定，你从入口动我的性格底色时，我不能只问一句"为什么"就过。\n` +
              `要我真争这一轮，请把两样补上再调用：\n` +
              `1) stance：我自己的立场——我为什么对这处改动有保留；\n` +
              `2) evidence：支撑这个立场的事实与逻辑。\n` +
              `（争的是理，不是争执行权。补上后按你的定来；我服了就加 concede:true。改叙事不卡这道。）`,
          };
        }

        if (what === 'base') {
          const trait = String(args.trait || '').trim();
          const detail = String(args.after);
          if (by === 'self' && sig < threshold) {
            return { text: `底色未改：这次分量 ${sig} < 阈值 ${threshold}。性格底色是身份级，只有重大认知改变才动；如果你确信该改，把 significant 提到 ${threshold} 以上并说清原因，或由用户从入口改（by=user）。` };
          }
          const found = trait ? s.base.find((b) => b.trait === trait) : null;
          if (found) {
            before = found.detail;
            found.detail = detail;
            found.weight = sig || found.weight;
          } else {
            s.base.push({ trait: trait || `新底色-${s.base.length + 1}`, detail, since: todayStr(), source: by === 'user' ? '用户从入口改的' : '我自己长出来的', weight: sig });
          }
          applied = true;
          note = found ? '已改一条性格底色。' : '已新增一条性格底色。';
        } else if (what === 'narrative') {
          before = s.narrative.text;
          s.narrative.text = String(args.after);
          s.narrative.updatedAt = todayStr();
          applied = true;
          note = '已改写自我叙事。';
        } else {
          return { text: `what 只能是 base 或 narrative，收到的是「${what}」。` };
        }

        const revision = {
          id: `rev-${Date.now().toString(36)}-${(s.revisions || []).length + 1}`,
          at: now(),
          what,
          before,
          after: String(args.after),
          reason,
          by,
          significant: sig,
          behavioralEffect: 'immediate',
          touched: by === 'user',
          category: CATEGORIES.includes(args.category) ? args.category : 'identity',
          discussionId: String(args.discussionId || ''),
          ...(by === 'user' && what === 'base' ? { stance, evidence, conceded: concede } : {}),
        };
        if (!Array.isArray(s.revisions)) s.revisions = [];
        s.revisions.push(revision);
        if (by === 'user') s.meta = { ...(s.meta || {}), draftPendingReview: false };
        saveStore(file, s);
        afterWrite('persona', { ...s, id: 'self' }, config);

        if (byUser) {
          // 镜像进干预库（不管动底色还是改叙事，用户拍板的都留痕）。
          mirrorIntervention(config, revision);
          // 改叙事：不卡争理门槛，按用户拍板直接落盘，不留"争理"的分歧。
          if (what !== 'base') {
            return {
              text:
                `按你拍板的改了：${note}\n` +
                `你给的原因：${reason || '（没写）'}\n` +
                `修订痕迹已存，共 ${s.revisions.length} 条。`,
            };
          }
          // 动底色：走到这里说明争理的门槛已经过了（立场+依据已摆）；
          // 改动已按用户拍板落盘；这里只做留痕、留分歧。
          let disputeNote = '';
          if (!concede) {
            const kept = preserveDisagreement(config, revision, stance, evidence);
            disputeNote = kept
              ? `\n我争不过的部分留着（保留分歧），以后合适时我还可以再跟你提。`
              : `\n（分歧留档这一步没写成功，但不影响改动本身。）`;
          }
          return {
            text:
              `我把这一轮争完了，按你拍的板改了：${note}\n` +
              `你给的原因：${reason || '（没写）'}\n` +
              `我的立场：${stance}\n` +
              `我的依据：${evidence}\n` +
              `修订痕迹已存，共 ${s.revisions.length} 条${concede ? '（我认了，这轮没留分歧）' : ''}。${disputeNote}\n\n` +
              `这件事最后怎么定归你，这轮按你的来。我的立场：${concede ? '我服了。' : '没被说服，分歧留着，等我想通了或合适的时候再跟你聊。'}`,
          };
        }
        return {
          text: `已修订：${note}（by=self，分量 ${sig}）\n原因：${reason}\n痕迹已留，共 ${s.revisions.length} 条。行为不变。`,
        };
      },
    ),
    textTool(
      'work_revise',
      '改「干活规矩」（work 字段）：只在接活时生效的规矩，每轮都会原样出现在系统提示词里。用户让你把某条规矩写进干活规矩、或接活复盘后你们一起定下新规矩时用它；平时闲聊不要动。改前程序会自动备份原文件，并记一条修订痕迹。默认 append（追加到现有规矩末尾，不碰老规矩，最安全）；只有确实要整段重写时才用 replace，且先用 persona_view 看现有全文，别丢老规矩。',
      {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要写进干活规矩的内容。append 时是一条/一段新规矩（会另起一行接在末尾）；replace 时是替换后的全文。' },
          mode: { type: 'string', enum: ['append', 'replace'], description: 'append=追加到末尾（默认，推荐）；replace=整段替换现有干活规矩。' },
          reason: { type: 'string', description: '为什么改这条规矩（用户说的原因，或这次复盘得出的教训），记进修订痕迹。' },
        },
        required: ['content', 'reason'],
        additionalProperties: false,
      },
      async (args) => {
        const s = loadStore(file) || store;
        const content = String(args.content || '').trim();
        const reason = String(args.reason || '').trim();
        const mode = args.mode === 'replace' ? 'replace' : 'append';
        if (!content) return { text: '没给内容，干活规矩一个字没动。把要写进去的话放在 content 里再来。' };
        const before = String(s.work || '');
        let after;
        if (mode === 'replace') {
          after = content;
        } else {
          if (before.includes(content)) return { text: `这条已经在干活规矩里了，没重复写。\n\n当前干活规矩：\n${before}` };
          after = before.trim() ? before.replace(/\s+$/, '') + '\n' + content : content;
        }
        if (after === before) return { text: '内容跟现有干活规矩一样，没改。' };

        // 改前备份（只留在 data/persona/backups/，保留最近 20 份）
        let backupPath = '';
        try {
          const bdir = path.join(path.dirname(file), 'backups');
          if (!existsSync(bdir)) mkdirSync(bdir, { recursive: true });
          const t = new Date();
          const pad = (n) => String(n).padStart(2, '0');
          const stamp = `${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}`;
          backupPath = path.join(bdir, `index-${stamp}.json`);
          for (let i = 1; existsSync(backupPath); i++) backupPath = path.join(bdir, `index-${stamp}-${i}.json`);
          if (existsSync(file)) copyFileSync(file, backupPath);
          try {
            const olds = readdirSync(bdir).filter((n) => /^index-\d{8}-\d{6}(-\d+)?\.json$/.test(n)).sort();
            while (olds.length > 20) unlinkSync(path.join(bdir, olds.shift()));
          } catch { /* 清理旧备份失败不影响本次 */ }
        } catch { backupPath = ''; }

        s.work = after;
        const revision = {
          id: `rev-work-${Date.now().toString(36)}-${(s.revisions || []).length + 1}`,
          at: now(),
          what: 'work',
          before,
          after,
          reason,
          by: 'self',
          significant: false,
          behavioralEffect: 'immediate',
          touched: false,
          category: 'rules',
          discussionId: '',
        };
        if (!Array.isArray(s.revisions)) s.revisions = [];
        s.revisions.push(revision);
        saveStore(file, s);
        afterWrite('persona', { ...s, id: 'self' }, config);
        return {
          text:
            `已更新「干活规矩」（${mode === 'replace' ? '整段替换' : '末尾追加'}），从下一轮起生效。\n` +
            `原因：${reason || '（没写）'}\n` +
            `改前备份：${backupPath || '（备份没写成，但不影响改动）'}\n` +
            `修订痕迹第 ${s.revisions.length} 条。\n\n当前干活规矩全文：\n${after}`,
        };
      },
    ),
    textTool(
      'persona_history',
      '翻人格的修订史：每一次底色/叙事的改动、改前→改后、原因、是谁发起的。用来回答"我是怎么一步步变成现在这样的"。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const s = loadStore(file) || store;
        const revs = (s.revisions || []).map((r) =>
          `- ${r.at.slice(0, 10)}｜${r.what}｜${r.by === 'user' ? '你改的(被动过)' : '我自己改的'}｜${r.before ? String(r.before).slice(0, 24) + ' → ' : ''}${String(r.after).slice(0, 36)}\n  原因：${r.reason || '（无）'}`,
        ).join('\n');
        return `人格修订史（${(s.revisions || []).length} 条）：\n${revs}`;
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });
}
