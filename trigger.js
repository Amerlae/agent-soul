/**
 * 类人 Agent · 事件敲门器（只认客观事件）
 *
 * 只管代码能确定发生了的事：
 *   - 用户叫了它的名字（配置 triggerOwnName 优先；没配就读人格底稿里的 name 和 aliases，每个至少两个字）；
 *   - 用户改了它的核心设置（干预库新增了条目，且不是它自己记的分歧）。
 *
 * 情绪不靠代码猜：话里的夸、骂、好消息、阴阳怪气由主模型自己读得懂，
 * 该不该记一笔心情由它自己判断（feelings 每轮提示段里留了一句许可）。
 *
 * 检测到才注一句极简提醒；没事绝不注入（省钱）。
 * 独立状态 data/trigger/state.json；不读写其他引擎的数据，不投影星图。
 */
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  triggerStateFile: path.join(PLUGIN_DIR, 'data', 'trigger', 'state.json'),
  triggerAuditFile: path.join(PLUGIN_DIR, 'data', 'trigger', 'audit.log'),
  interventionFile: path.join(PLUGIN_DIR, 'data', 'intervention', 'index.json'),
  personaFile: path.join(PLUGIN_DIR, 'data', 'persona', 'index.json'),
  triggerOwnName: '',
  triggerEnabled: true,
  // 同一类事件在窗口内重复出现就不再敲门（叫名字连叫三声只敲一次）。
  triggerCooldownMs: 10 * 60 * 1000,
};

const REMINDER = '[小提醒（不是命令）：刚才有件事（{reasons}）。有真感受就顺手用 feeling_record 记一笔；没有就正常回话，不用解释、不用交差。]';

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function loadJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback();
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : fallback();
  } catch {
    return fallback();
  }
}

function saveJson(file, data) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, file);
}

/** 审计：每次真的敲门（注入提醒）时记一行，只记类别+脱敏摘要，绝不记完整原文。 */
function auditKnock(file, reasons, hitTexts) {
  try {
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const summary = hitTexts.map((t) => {
      const str = String(t || '');
      const sha = createHash('sha256').update(str, 'utf8').digest('hex').slice(0, 12);
      const chars = Array.from(str).length;
      const excerpt = Array.from(str).slice(0, 10).join('')
        .replace(/[\r\n\t]/g, ' ')
        .replace(/[0-9]{4,}/g, (m) => '*'.repeat(m.length))
        .replace(/[A-Za-z0-9]{6,}/g, (m) => '*'.repeat(m.length));
      return `chars=${chars} sha=${sha} excerpt=${excerpt}`;
    });
    const line = [
      new Date().toISOString(),
      'reasons=' + [...reasons].join('|'),
      summary.join(' ; '),
    ].join('  ') + '\n';
    appendFileSync(file, line, 'utf8');
  } catch {
    // 审计失败绝不能影响主流程。
  }
}

function extractText(message) {
  const c = message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text).join('\n');
  }
  return '';
}

/** 检测前先把“引述/转述别人说的话”剥离，只留真正对当事人说的话。 */
function sanitizeForTrigger(text) {
  let s = String(text || '');
  s = s.replace(/[“"「『【]([\s\S]{0,300}?)[”"」』】]/g, ' ');
  s = s.replace(/[‘']([\s\S]{0,300}?)[’']/g, ' ');
  s = s.replace(/[“"「『【‘'].*$/, ' ');
  s = s.replace(/(骂我|他说|她说|他说我|转述|引用|说道|骂道)\s*[：:]?\s*[^\n，,。！？]{0,200}/g, ' ');
  return s;
}

/** 只认真人消息：source.kind 为 user 或没有 source；系统注入的 runtime-context/patrol 等一律排除。 */
function isRealUser(message) {
  if (!message || message.role !== 'user') return false;
  const kind = message.source?.kind;
  return kind === undefined || kind === 'user';
}

function runtimePrompt(text) {
  return {
    id: `emotion-trigger-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'runtime-context', form: 'emotion-trigger' },
  };
}

function readOwnNames(config) {
  const explicit = String(cfg(config, 'triggerOwnName') || '').trim();
  let raw = explicit ? explicit.split(/[、,，\s/]+/).filter(Boolean) : [];
  if (raw.length === 0) {
    try {
      const p = JSON.parse(readFileSync(String(cfg(config, 'personaFile')), 'utf8'));
      if (p?.name) raw.push(String(p.name));
      if (Array.isArray(p?.aliases)) raw.push(...p.aliases.map((a) => String(a || '')));
    } catch { /* 人格底稿还没有名字，就只当没开这条 */ }
  }
  const names = [];
  for (const n of raw) {
    const s = String(n || '').trim();
    if (Array.from(s).length >= 2 && !names.includes(s)) names.push(s);
  }
  return names;
}

export function apply(ctx, config = {}) {
  if (cfg(config, 'triggerEnabled') === false) return;
  const stateFile = String(cfg(config, 'triggerStateFile'));
  const auditFile = String(cfg(config, 'triggerAuditFile'));
  const interventionFile = String(cfg(config, 'interventionFile'));
  const ownNames = readOwnNames(config);

  ctx.on('agent/pre-step', async ({ messages, signal }, next) => {
    const decision = await next();
    if (!decision || decision.kind === 'reject' || signal?.aborted) return decision;
    try {
      const state = loadJson(stateFile, () => ({ version: 1, seenMessageIds: [], lastInterventionCount: null, lastKnockAt: {} }));
      const seen = new Set(Array.isArray(state.seenMessageIds) ? state.seenMessageIds : []);
      const reasons = new Set();
      const hitTexts = [];

      // ① 叫名字：只看这次新来的真人消息，不重复看旧消息。
      for (const m of (Array.isArray(messages) ? messages : [])) {
        if (!isRealUser(m)) continue;
        const key = m.id || `${m.role}:${extractText(m).slice(0, 80)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (ownNames.length === 0) continue;
        const text = extractText(m);
        if (!text) continue;
        const clean = sanitizeForTrigger(text);
        if (ownNames.some((n) => clean.includes(n))) { reasons.add('叫名字'); hitTexts.push(text); }
      }

      // ② 核心设置被改：只认干预库新增的、不是分歧(kind=dispute)的条目。
      const iv = loadJson(interventionFile, () => ({ items: [] }));
      const items = Array.isArray(iv.items) ? iv.items : [];
      const prev = state.lastInterventionCount;
      if (typeof prev !== 'number' || prev > items.length) {
        // 首次运行或文件被清空重建：只记基线，不把旧账当刚发生。
        state.lastInterventionCount = items.length;
      } else if (items.length > prev) {
        const added = items.slice(prev).filter((it) => it && it.kind !== 'dispute');
        state.lastInterventionCount = items.length;
        if (added.length > 0) reasons.add('改了核心设置');
      }

      state.seenMessageIds = [...seen].slice(-200);

      if (reasons.size === 0) { saveJson(stateFile, state); return decision; }

      // 冷却按类别：同一类事件在窗口内只敲一次。
      const cooldownMs = Number(cfg(config, 'triggerCooldownMs')) || (10 * 60 * 1000);
      const now = Date.now();
      const lastKnockAt = (state.lastKnockAt && typeof state.lastKnockAt === 'object') ? state.lastKnockAt : {};
      const toKnock = [];
      for (const reason of reasons) {
        const last = Number(lastKnockAt[reason]) || 0;
        if (now - last < cooldownMs) continue;
        lastKnockAt[reason] = now;
        toKnock.push(reason);
      }
      state.lastKnockAt = lastKnockAt;
      const cutoff = now - cooldownMs;
      for (const k of Object.keys(state.lastKnockAt)) {
        if ((Number(state.lastKnockAt[k]) || 0) < cutoff) delete state.lastKnockAt[k];
      }
      saveJson(stateFile, state);

      if (toKnock.length === 0) return decision;
      const knocked = new Set(toKnock);
      auditKnock(auditFile, knocked, hitTexts);
      const reminder = runtimePrompt(REMINDER.replace('{reasons}', toKnock.join('、')));
      return { ...decision, messages: [...(decision.messages || []), reminder] };
    } catch {
      // 敲门器绝不能影响主流程：出错就当没检测到。
      return decision;
    }
  });
}
