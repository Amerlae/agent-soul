/**
 * 类人 Agent · 记忆星图双向桥（连接引擎）
 *
 * 目的：让 agent-soul 的 JSON 记忆库与记忆星图的 Markdown 仓库变成同一套大脑。
 *   - 出（outbound）：把记忆 / 情绪 / 干预投影成星图认得的 Markdown，
 *     写进 vault 的 AgentSoul/ 子目录。星图插件本来就在监听 vault，
 *     .md 一变就会自动重画网页星球图——于是这三类内容在网页上可见。
 *   - 回（inbound）：把星图里原生记的笔记导回 agent-soul 的 memory/index.json，
 *     memory_recall 以后能一起搜到。自己投影过去的文件带 source: agent-soul，
 *     回程会跳过，不会来回复制、不会形成循环。
 *
 * 安全原则：
 *   - 所有同步都包 try/catch。同步失败绝不影响原本的记忆 / 情绪 / 干预写入。
 *   - 不改动任何已有工具的行为，只是在写完之后"顺手抄一份"。
 *   - 幂等：内容没变就不重写文件，避免无谓地反复触发星图刷新。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { categoryLabel, categoryOf, countInterventions } from './intervention-count.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

function guessVault() {
  if (process.env.STAR_MEMORY_VAULT) return process.env.STAR_MEMORY_VAULT;
  if (process.env.DSH_MEMORY_VAULT) return process.env.DSH_MEMORY_VAULT;
  const home = os.homedir();
  for (const p of [
    path.join(home, 'OneDrive', 'Documents', 'DSH Memory'),
    path.join(home, 'Documents', 'DSH Memory'),
    path.join(home, 'DSH Memory'),
  ]) {
    if (existsSync(p)) return p;
  }
  // 没找到现成的 DSH 长期记忆库：用插件自己的 data/vault（桥接会把内容投影进去，星图照样有东西看）
  return path.join(PLUGIN_DIR, 'data', 'vault');
}

const DEFAULT_CONFIG = {
  starmapVault: guessVault(),
  bridgeDir: path.join(PLUGIN_DIR, 'data', 'bridge'),
  projectionDir: 'AgentSoul',
  memoryFile: path.join(PLUGIN_DIR, 'data', 'memory', 'index.json'),
  emotionFile: path.join(PLUGIN_DIR, 'data', 'emotion', 'index.json'),
  feelingFile: path.join(PLUGIN_DIR, 'data', 'feeling', 'index.json'),
  interventionFile: path.join(PLUGIN_DIR, 'data', 'intervention', 'index.json'),
  personaFile: path.join(PLUGIN_DIR, 'data', 'persona', 'index.json'),
  beliefLogFile: path.join(PLUGIN_DIR, 'data', 'belief', 'audit.json'),
  wanderFile: path.join(PLUGIN_DIR, 'data', 'wander', 'index.json'),
  driveFile: path.join(PLUGIN_DIR, 'data', 'drive', 'index.json'),
  sleepStateFile: path.join(PLUGIN_DIR, 'data', 'sleep', 'state.json'),
  unreadFile: path.join(PLUGIN_DIR, 'data', 'sleep', 'unread.md'),
};

// 星图 extract.py / recall.py 明确跳过的目录，回程也要跳过。
const SKIP_DIRS = new Set([
  'Index', 'History', 'Conflicts', 'Inbox', 'Archive', '.obsidian',
  '.dsh-memory', 'Companion', 'Reminders', 'node_modules',
]);

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function paths(config) {
  return {
    vault: String(cfg(config, 'starmapVault')),
    proj: path.join(String(cfg(config, 'starmapVault')), String(cfg(config, 'projectionDir'))),
    bridge: String(cfg(config, 'bridgeDir')),
    memory: String(cfg(config, 'memoryFile')),
    emotion: String(cfg(config, 'emotionFile')),
    feeling: String(cfg(config, 'feelingFile')),
    intervention: String(cfg(config, 'interventionFile')),
    persona: String(cfg(config, 'personaFile')),
    belief: String(cfg(config, 'beliefLogFile')),
    wander: String(cfg(config, 'wanderFile')),
    drive: String(cfg(config, 'driveFile')),
    sleepState: String(cfg(config, 'sleepStateFile')),
    unread: String(cfg(config, 'unreadFile')),
  };
}

function nowIso() {
  return new Date().toISOString();
}

function todayStr() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

function loadJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8'));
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

function safeId(s) {
  return String(s || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);
}

function safeLine(s) {
  return String(s ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/:/g, '：')
    .replace(/#/g, '＃')
    .replace(/"/g, "'")
    .trim();
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * 取一条 agent-soul 记忆的真实创建日：
 *   优先 item 自带的 createdAt/created；否则从 id 里的 mem_YYYYMMDD 解析；再兜底同步当天。
 * 这样投影 md 的 created_at 不再是"同步那一刻"，而是记忆真正诞生的日子。
 */
function soulCreated(item, stamp) {
  const raw = item.createdAt || item.created || item.created_at || '';
  if (raw) {
    const m = /(\d{4})[-/]?(\d{2})[-/]?(\d{2})/.exec(String(raw));
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  }
  const m2 = /(?:^|[^0-9])(\d{4})(\d{2})(\d{2})/.exec(String(item.id || ''));
  if (m2) return `${m2[1]}-${m2[2]}-${m2[3]}`;
  return String(stamp).slice(0, 10);
}

// ---------- 清单：记住每条投影对应哪个文件，用来跳过没变化的写入 ----------
function manifestFile(p) {
  return path.join(p.bridge, 'manifest.json');
}

function loadManifest(p) {
  return loadJson(manifestFile(p), { version: 1, outbound: {}, lastSync: null });
}

function saveManifest(p, m) {
  saveJson(manifestFile(p), m);
}

function buildFrontmatter(fields) {
  const lines = ['---'];
  for (const [k, v] of fields) {
    if (Array.isArray(v)) {
      lines.push(`${k}:`);
      for (const item of v) lines.push(`  - ${safeLine(item)}`);
    } else {
      lines.push(`${k}: ${safeLine(v)}`);
    }
  }
  lines.push('---');
  return lines.join('\n');
}

/**
 * 把 agent-soul 的一条记录翻译成星图的 Markdown 节点。
 * 三类用不同 type / tags，星图网页上会自然分成不同颜色的星群。
 */
function projectItem(kind, item, stamp) {
  const id = `soul-${kind}-${safeId(item.id)}`;
  // 真实创建日 + 真实鲜活度：让星图网页和 agent-soul 用同一套数，不再各算各的。
  const realCreated = kind === 'memory' ? soulCreated(item, stamp) : String(stamp).slice(0, 10);
  const soulScore = kind === 'memory' && Number.isFinite(Number(item.score)) ? clamp(Number(item.score), 0, 100) : null;
  const soulLastSeen = kind === 'memory' && item.lastSeen ? String(item.lastSeen).slice(0, 10) : null;
  // 相关记忆（2026-12-18）：把卡上挂的 related 一起投影进 frontmatter，星图据此画“真关联”连线。
  const soulRelated = kind === 'memory' && Array.isArray(item.related)
    ? [...new Set(item.related.map((x) => safeId(String(x || '').trim())).filter(Boolean))].slice(0, 12)
    : [];
  // 主体归属（2026-12-18）：记的是谁的事——user=用户，me=TA，us=彼此；星图据 soul_who 分主体显示。
  const soulWho = kind === 'memory' && ['user', 'me', 'us'].includes(String(item.who || '')) ? String(item.who) : '';
  let type = 'knowledge';
  let title = '';
  let body = '';
  let importance = 60;
  let tags = ['agent-soul'];
  let evidence = '来自 agent-soul 记忆库';
  let confidence = 'medium'; // 星图 frontmatter 的置信度
  let mood = ''; // 只有"心情"节点写 mood，进星图心境雷达/日历；"心绪"节点留空，守住不混账的边界。

  if (kind === 'memory') {
    const k = String(item.kind || '');
    type = k.includes('身份') || item.identity ? 'profile' : k.includes('影响') ? 'knowledge' : k.includes('trace') || k.includes('闲逛') ? 'experience' : 'knowledge';
    // 2026-12-18：标题统一只留内容摘要，不再加「profile｜」这种类型前缀（类型在标签、列表和颜色里另有体现）。
    title = safeLine(String(item.content || '')).slice(0, 40) || safeId(item.id);
    body = String(item.content || '');
    importance = clamp(Number(item.score ?? 60), 0, 100);
    tags = ['agent-soul', 'memory', k || 'note', item.identity ? 'identity' : 'decayable'];
    evidence = `agent-soul 记忆 ${item.id}｜鲜活度 ${item.score}｜${item.identity ? '身份级（永不衰减）' : '可衰减'}`;
  } else if (kind === 'emotion') {
    type = 'emotion';
    title = safeLine(`${item.tone || '异议'}｜${String(item.content || '').slice(0, 30)}`);
    body = `【${item.tone || '异议'}】${item.content || ''}\n\n起因（来路）：${item.trigger || '未记录'}\n\n强度：${item.intensity}（${item.status === 'resolved' ? '已聊通' : '还搁在心里'}）`;
    importance = clamp(Number(item.intensity ?? 50), 0, 100);
    tags = ['agent-soul', 'emotion', item.tone || '异议', item.status === 'resolved' ? 'resolved' : 'open'];
    evidence = '保留的分歧，合适时会重提；事情照旧由用户拍板';
    // 注意：心绪不写 mood（保持空），绝不混进"当时心情"的心境雷达。
  } else if (kind === 'feeling') {
    type = 'feeling';
    // 开放词表：它真感受到什么就写什么，画像来适配本尊，不在这里把新词偷换成"平静"。
    // 只做 trim/限长，原样投影给星图；前端对未知 mood 有兜底显示。
    mood = String(item.mood ?? '').trim().slice(0, 12) || '平静';
    title = safeLine(`${mood}｜${String(item.content || '').slice(0, 30)}`);
    body = `【${mood}】${item.content || ''}\n\n来源：${item.source || '关系里'}${item.trigger ? '\n\n起因：' + item.trigger : ''}\n\n强度：${item.intensity}（影响语气、主动性和想不想开口）`;
    importance = clamp(Number(item.intensity ?? 50), 0, 100);
    tags = ['agent-soul', 'feeling', item.source || '关系里', 'mood'];
    evidence = '真实心情：影响语气和主动性，不改写事实';
  } else if (kind === 'persona') {
    // 人格底稿投影成画像：本尊的「我是谁」照到星图上，但画像不定义本尊。
    type = 'profile';
    title = safeLine(`${item.name ? item.name + '｜' : ''}人格底稿`).slice(0, 40);
    const traits = Array.isArray(item.base)
      ? item.base.map((b) => `- ${b.trait}：${b.detail}`).join('\n')
      : '';
    const revCount = Array.isArray(item.revisions) ? item.revisions.length : 0;
    // 2026-12-22 人格重建：底稿不再只有「底色 + 叙事」，样子 / 关系 / 说话 / 底线 / 习惯 / 干活都上画像，星图上看到的就是完整一份。
    const parts = [];
    if (item.appearance) parts.push(`【样子】\n${item.appearance}`);
    if (item.relation) parts.push(`【关系】\n${item.relation}`);
    if (traits) parts.push(`【性格底色（身份级、不衰减）】\n${traits}`);
    if (item.speech) parts.push(`【说话】\n${item.speech}`);
    if (item.narrative?.text) parts.push(`【自我叙事】\n${item.narrative.text}`);
    if (item.bottomLines) parts.push(`【底线】\n${item.bottomLines}`);
    if (item.habits) parts.push(`【日常习惯】\n${item.habits}`);
    if (item.work) parts.push(`【干活】\n${item.work}`);
    body = `${parts.join('\n\n')}\n\n修订痕迹 ${revCount} 条——这是"我怎么变成现在这样"的依据。`;
    importance = 100;
    tags = ['agent-soul', 'persona', 'identity', 'profile'];
    evidence = '人格底稿：身份级、不随时间衰减；画像跟着本尊走，不由画像定义本尊';
  } else if (kind === 'intervention') {
    type = 'intervention';
    const ivCat = categoryOf(item);
    title = safeLine(`被动过｜${item.target || '干预'}`).slice(0, 40);
    body = `分类：${categoryLabel(ivCat)}（${ivCat === 'identity' ? '计入「干预累计」' : '留痕，不计入「干预累计」'}）\n\n被改对象：${item.target || ''}\n\n改前：${item.before || '（无）'}\n\n改后：${item.after || ''}\n\n修改原因：${item.reason || ''}\n\n方式：${item.mode || 'user-insist'}`;
    importance = 70;
    tags = ['agent-soul', 'intervention', ivCat, item.mode || 'user-insist', 'touched'];
    evidence = '干预留痕：用户拍板即执行，同时记下我的立场和依据；没被说服的部分留分歧，合适时再提；只有动底色计入「干预累计」';
  } else if (kind === 'belief') {
    type = 'knowledge';
    const act = item.action === 'reactivate' ? '重新启用' : item.action === 'recheck' ? '重看' : '压下';
    title = safeLine(`信念重构｜${act} ${item.memoryId || safeId(item.id)}`).slice(0, 40);
    body = `${item.detail || ''}${item.newPreference ? `\n\n新偏好：${item.newPreference}` : ''}${item.oldPreference ? `\n\n旧偏好：${item.oldPreference}` : ''}`;
    importance = 55;
    tags = ['agent-soul', 'belief', item.action || 'recheck'];
    evidence = '信念重构审计：事实底稿只读，只改激活状态层';
  } else if (kind === 'wander') {
    // 生活痕迹：闲逛得来的东西，记成经历节点。不写 mood——它不是"心情"，
    // 只有模型真有感受时另用 feeling_record 记，守住"痕迹≠情绪"的边界。
    type = 'experience';
    title = safeLine(`闲逛｜${String(item.content || '').slice(0, 30)}`).slice(0, 40);
    body = String(item.content || '') + (item.thought ? `\\n\\n💭 攒着的话：${item.thought}` : '');
    importance = clamp(Number(item.depth ?? 20), 0, 100);
    tags = ['agent-soul', 'wander', 'trace', item.source || '闲逛'];
    evidence = `生活痕迹：闲逛于 ${item.source || '?'}｜深度 ${item.depth}（浅痕迹，用上会变深）${item.url ? '｜' + item.url : ''}`;
  } else if (kind === 'drive') {
    // 内在驱动力/目标：想做想追的事。背景驱动，不自动触发行为——画像照出它，但不替本尊下命令。
    type = 'task';
    const st = item.status === 'done' ? '已完成' : item.status === 'dropped' ? '已放弃' : '进行中';
    title = safeLine(`目标｜${String(item.content || '').slice(0, 30)}`).slice(0, 40);
    body = `【目标】${item.content || ''}\\n\\n【状态】${st}\\n\\n【来源】${item.origin || 'manual'}\\n\\n${item.reason ? `【收尾原因】${item.reason}\\n\\n` : ''}目标只作背景驱动，不自动触发动作——做什么仍听当前理性判断。`;
    importance = item.status === 'open' ? 65 : 40;
    tags = ['agent-soul', 'drive', item.origin || 'manual', item.status === 'open' ? 'open' : 'closed'];
    evidence = `内在驱动力：${item.origin || 'manual'}｜${st}｜背景驱动，不替本尊触发行为`;
  }

  const fm = buildFrontmatter([
    ['id', id],
    ['type', type],
    ['status', 'active'],
    ['title', title],
    ['created_at', realCreated],
    ['updated_at', stamp],
    ...(mood ? [['mood', mood]] : []),
    ...(soulScore !== null ? [['soul_score', soulScore]] : []),
    ...(soulLastSeen ? [['soul_last_seen', soulLastSeen]] : []),
    ...(soulRelated.length ? [['soul_related', soulRelated]] : []),
    ...(soulWho ? [['soul_who', soulWho]] : []),
    ['tags', tags],
    ['confidence', confidence],
    ['importance', importance],
    ['pinned', kind === 'memory' && item.identity ? 'true' : 'false'],
    ['visibility', 'desktop-private'],
    ['source_sessions', ['soul-bridge']],
    ['source_channels', ['agent-soul']],
    ['evidence', evidence],
    ['schema_version', '1'],
    ['source', 'agent-soul'],
    ['soul_kind', kind],
    ['soul_id', safeId(item.id)],
  ]);

  const md = `${fm}\n\n# ${title}\n\n## 核心内容\n\n${body}\n\n## 来源与依据\n\n${evidence}\n`;
  return { id, file: `${id}.md`, md };
}

/**
 * 运行时状态投影：把「睡没睡 / 攒了几条未读 / 被干预了几次」写成三颗特殊节点。
 * 它们不是记忆，而是 agent-soul 的实时体温；写进 vault 后，星图插件的
 * 文件监听器会自动跑 extract.py 重生 data.js，网页侧栏就能读到。
 */
function projectRuntime(config, stamp) {
  const p = paths(config);
  if (!existsSync(p.proj)) mkdirSync(p.proj, { recursive: true });
  const state = loadJson(p.sleepState, { asleep: false, since: null, wokeAt: null });
  let unreadCount = 0;
  let unreadLines = [];
  try {
    if (existsSync(p.unread)) {
      unreadLines = readFileSync(p.unread, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- '));
      unreadCount = unreadLines.length;
    }
  } catch { /* ignore */ }
  const iv = loadJson(p.intervention, { counts: { total: 0 }, items: [] });
  const ivItems = Array.isArray(iv.items) ? iv.items.filter((it) => it && it.kind !== 'dispute') : [];
  const ivCounts = countInterventions(iv.items);
  const pad2 = (x) => String(x).padStart(2, '0');
  const fmtIvAt = (iso) => {
    try {
      const d = new Date(iso);
      const nowD = new Date();
      const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      return d.getFullYear() === nowD.getFullYear()
        ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
        : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
    } catch {
      return String(iso || '').slice(0, 16).replace('T', ' ');
    }
  };
  const ivList = ivItems
    .slice()
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    .map((it) => {
      const cat = categoryOf(it);
      const desc = String(it.after || it.reason || it.target || '').replace(/\s+/g, ' ').slice(0, 40);
      return `- ${fmtIvAt(it.at)}｜【${categoryLabel(cat)}】${desc}`;
    })
    .join('\n');

  const nodes = [
    {
      id: 'soul-runtime-sleep',
      kind: 'runtime-sleep',
      type: 'runtime',
      title: state.asleep ? '😴 睡眠中' : '☀️ 清醒中',
      asleep: !!state.asleep,
      since: state.since || '',
      wokeAt: state.wokeAt || '',
      runtimeKind: 'sleep',
      runtimeCount: state.asleep ? 1 : 0,
      importance: 100,
      tags: ['agent-soul', 'runtime', 'sleep'],
      body: `睡眠开关：${state.asleep ? '已打开（睡眠中，不主动开口）' : '已关闭（清醒）'}\n` +
        (state.since ? `入睡时间：${state.since}\n` : '') +
        (state.wokeAt ? `最近醒来：${state.wokeAt}\n` : '') +
        '睡眠期间真人消息会记进 unread.md，醒来后自动追溯。',
      evidence: '睡眠状态来自 agent-soul data/sleep/state.json（实时）',
    },
    {
      id: 'soul-runtime-unread',
      kind: 'runtime-unread',
      type: 'runtime',
      title: unreadCount > 0 ? `📬 未读 ${unreadCount} 条` : '📭 没有未读',
      runtimeKind: 'unread',
      runtimeCount: unreadCount,
      importance: unreadCount > 0 ? clamp(50 + unreadCount * 5, 0, 100) : 20,
      tags: ['agent-soul', 'runtime', 'unread'],
      body: unreadCount > 0
        ? `睡眠期间攒下 ${unreadCount} 条消息：\n${unreadLines.join('\n')}`
        : '睡眠期间没有攒下未读消息。',
      evidence: '未读队列来自 agent-soul data/sleep/unread.md（实时）',
    },
    {
      id: 'soul-runtime-intervention',
      kind: 'runtime-intervention',
      type: 'runtime',
      title: `✋ 干预累计 ${ivCounts.identity} 次`,
      runtimeKind: 'intervention-rate',
      runtimeCount: ivCounts.identity,
      importance: clamp(30 + ivCounts.identity * 10, 0, 100),
      tags: ['agent-soul', 'runtime', 'intervention', ivCounts.identity >= 5 ? 'warning' : 'normal'],
      body: `动到底色 ${ivCounts.identity} 次（只计「动底色」，同一场讨论算一次）。\n` +
        `拆壳 ${ivCounts.shell} 次、立规矩 ${ivCounts.rules} 次——只留痕，不计入累计。\n` +
        `留痕共 ${ivCounts.total} 条：\n${ivList || '（暂无）'}` +
        (ivCounts.identity >= 5 ? '\n\n⚠️ 动底色累计偏多：可以一起回看这些改动——哪些是讨论一致，哪些是我保留分歧的。' : ''),
      evidence: '干预计数来自 agent-soul data/intervention/index.json：只计动底色（同一场讨论算一次），拆壳/立规矩留痕不计（实时）',
    },
  ];

  let wrote = 0;
  for (const n of nodes) {
    const fm = buildFrontmatter([
      ['id', n.id],
      ['type', n.type],
      ['status', 'active'],
      ['title', n.title],
      ['created_at', String(stamp).slice(0, 10)],
      ['updated_at', stamp],
      ['tags', n.tags],
      ['importance', n.importance],
      ['pinned', 'true'],
      ['source', 'agent-soul'],
      ['soul_kind', n.kind],
      ['runtime_kind', n.runtimeKind],
      ['runtime_count', n.runtimeCount],
      ['asleep', n.asleep === undefined ? '' : String(n.asleep)],
      ['soul_score', 100],
      ['evidence', n.evidence],
      ['schema_version', '1'],
    ]);
    const md = `${fm}\n\n# ${n.title}\n\n## 核心内容\n\n${n.body}\n\n## 来源与依据\n\n${n.evidence}\n`;
    const target = path.join(p.proj, `${n.id}.md`);
    let same = false;
    try { same = existsSync(target) && readFileSync(target, 'utf8') === md; } catch { /* ignore */ }
    if (!same) {
      writeFileSync(target, md, 'utf8');
      wrote++;
    }
  }
  return { wrote, total: nodes.length };
}

export function afterRuntime(config) {
  try {
    return projectRuntime(config, nowIso());
  } catch (e) {
    console.error('[bridge] afterRuntime failed:', e && e.stack ? e.stack : e);
    /* 状态投影失败绝不影响睡眠 / 干预主流程 */
  }
}

/**
 * 重写已有投影时保留它最初的 created_at，避免全量重投影把所有记忆“重新出生”、亮度回满。
 * 只有全新文件才用当前 stamp。updated_at 仍用新 stamp，表示内容确实更新过。
 */
function preserveCreated(target, md) {
  // 新模板已经写入真实 created_at（soul_score 是其标志），直接用，别再从旧文件抠回假的同步日。
  if (/^soul_score:/m.test(md)) return md;
  try {
    if (!existsSync(target)) return md;
    const old = readFileSync(target, 'utf8');
    const m = /^created_at:\s*(.+)$/m.exec(old);
    if (m && m[1]) return md.replace(/^created_at:\s*.+$/m, 'created_at: ' + m[1].trim());
  } catch { /* ignore */ }
  return md;
}

function sourceList(config) {
  const p = paths(config);
  return [
    ['memory', p.memory],
    ['emotion', p.emotion],
    ['feeling', p.feeling],
    ['intervention', p.intervention],
    ['persona', p.persona],
    ['belief', p.belief],
    ['wander', p.wander],
    ['drive', p.drive],
  ];
}

/**
 * 把一类（或单条）agent-soul 记录投影到星图 vault。
 * only = { kind, item } 时只处理一条，用于写入后的即时钩子。
 */
function outbound(config, only) {
  const p = paths(config);
  const man = loadManifest(p);
  if (!existsSync(p.proj)) mkdirSync(p.proj, { recursive: true });
  const stamp = nowIso();
  let wrote = 0;
  let unchanged = 0;
  const seen = new Set();

  const groups = only ? [[only.kind, null]] : sourceList(config);
  for (const [kind, file] of groups) {
    const store = loadJson(file, { items: [] });
    let items;
    if (only) {
      items = [only.item];
    } else if (kind === 'persona' && store && !Array.isArray(store.items) && store.base) {
      // 人格底稿是单个对象，不是 items[] 数组；全量同步时合成一条，让它也能上画像。
      items = [{ ...store, id: 'self' }];
    } else {
      items = (store.items || []).filter((it) => it && it.origin !== 'starmap');
    }
    for (const item of items) {
      if (!item || !item.id) continue;
      const proj = projectItem(kind, item, stamp);
      seen.add(proj.id);
      const target = path.join(p.proj, proj.file);
      let exists = false;
      try { exists = existsSync(target) && readFileSync(target, 'utf8') === proj.md; } catch { /* ignore */ }
      if (exists) {
        unchanged++;
        continue;
      }
      writeFileSync(target, preserveCreated(target, proj.md), 'utf8');
      man.outbound[proj.id] = { kind, soulId: item.id, file: proj.file, at: stamp };
      wrote++;
    }
  }

  // 清理：源记录已不存在的旧投影（只清我们自己的 AgentSoul 目录，不碰用户的笔记）
  if (!only) {
    try {
      for (const fn of readdirSync(p.proj)) {
        if (!fn.endsWith('.md')) continue;
        const pid = fn.slice(0, -3);
        // 运行时状态节点由 projectRuntime 单独维护，不参与这里的"源没了就清掉"逻辑
        if (pid.startsWith('soul-runtime-')) continue;
        if (!seen.has(pid)) {
          try { writeFileSync(path.join(p.proj, fn), '', 'utf8'); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }

  man.lastSync = stamp;
  saveManifest(p, man);
  return { wrote, unchanged, total: seen.size };
}

// ---------- 极简 frontmatter 解析（够用，不引入依赖） ----------
function parseFront(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const listMatch = /^\s+-\s+(.*)$/.exec(line);
    if (listMatch && key) {
      if (!Array.isArray(meta[key])) meta[key] = [];
      meta[key].push(listMatch[1].trim());
      continue;
    }
    const kv = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      const val = kv[2].trim();
      if (val) meta[key] = val;
    }
  }
  return { meta, body: text.slice(m[0].length) };
}

function walkMd(dir, out) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (path.resolve(full) === path.resolve(out.proj)) continue;
      walkMd(full, out);
    } else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
      out.files.push(full);
    }
  }
}

/**
 * 把星图原生笔记导回 agent-soul 的 memory/index.json。
 * 带 source: agent-soul 的（也就是我们投影过去的）一律跳过，杜绝循环。
 */
function inbound(config) {
  const p = paths(config);
  const files = { files: [], proj: p.proj };
  walkMd(p.vault, files);
  const store = loadJson(p.memory, { version: 1, items: [] });
  if (!Array.isArray(store.items)) store.items = [];
  const idx = new Map(store.items.map((it, i) => [it.id, i]));
  const stamp = nowIso();
  let added = 0;
  let updated = 0;
  let skipped = 0;

  for (const full of files.files) {
    let raw;
    try { raw = readFileSync(full, 'utf8'); } catch { continue; }
    const { meta, body } = parseFront(raw);
    if (!meta.id) continue;
    if (String(meta.source || '') === 'agent-soul') continue;
    if (String(meta.status || 'active').toLowerCase() !== 'active') continue;
    const coreMatch = /##\s*核心内容\s*\n+([\s\S]*?)(?:\n##|\s*$)/.exec(body);
    const content = (coreMatch ? coreMatch[1] : body).trim().slice(0, 1200);
    if (!content) continue;

    const id = `star-${safeId(meta.id)}`;
    // 去重（2026-12-15）：星图原生笔记的 meta.id 就是原生记忆的 id（形如 mem_xxx），
    // 倒灌时构造的 star-mem_xxx 与库里已有的第一人称原生记忆是同一件事的两个版本。
    // 原生记忆还在库里就不再倒灌一份客观版，否则每次同步都会把它重新加回来。
    // 只对"库里确实有原生配对"的生效；12 条无原生配对的独有 star 笔记照常导入。
    const nativeId = String(meta.id || '');
    if (nativeId && idx.has(nativeId)) {
      skipped++;
      continue;
    }
    let imp = 50;
    try { imp = clamp(Number(String(meta.importance || '50').replace(/[^\d.]/g, '')) || 50, 0, 100); } catch { /* default */ }
    const tags = Array.isArray(meta.tags) ? meta.tags.join(',') : String(meta.tags || '');
    const rel = path.relative(p.vault, full).replace(/\\/g, '/');
    const existing = idx.get(id);
    const prev = existing === undefined ? null : store.items[existing];

    if (prev && prev.origin === 'starmap' && prev.sourceUpdatedAt === String(meta.updated_at || '') && prev.content === content) {
      skipped++;
      continue;
    }
    const item = {
      id,
      role: String(meta.type || '星图'),
      content,
      identity: false,
      kind: 'starmap',
      origin: 'starmap',
      sourceFile: rel,
      sourceUpdatedAt: String(meta.updated_at || ''),
      sourceTags: tags,
      starImportance: imp, // 只呈现：星级用来看，不再写进分数（2026-12-15 第 1 步）
      seenAt: stamp,
    };
    if (prev) {
      // 已在库的条目：不动 score / baseScore / lastSeen。
      // 以前这里是 { ...prev, ...item } 且 item 带 score，每同步一次就把分数拖回星级值，
      // 于是"睡眠扣分"永远被抹平；现在星级只落在 starImportance 上。
      store.items[existing] = { ...prev, ...item };
      updated++;
    } else {
      // 首次进库：需要一个起始分和锚点，否则没有分数可衰减。
      item.score = imp;
      item.baseScore = imp;
      item.lastSeen = todayStr();
      store.items.push(item);
      idx.set(id, store.items.length - 1);
      added++;
    }
  }

  if (added + updated > 0) saveJson(p.memory, store);
  return { added, updated, skipped, scanned: files.files.length };
}

function syncAll(config) {
  const out = outbound(config);
  const incoming = inbound(config);
  const runtime = projectRuntime(config, nowIso());
  return { out, incoming, runtime };
}

function textTool(name, description, parameters, handler) {
  return {
    name,
    description,
    parameters,
    timeoutMs: 120000,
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
  const tools = [
    textTool(
      'soul_sync',
      '星图桥接：把 agent-soul 的记忆/情绪/干预投影到记忆星图（网页可见），同时把星图原生笔记导回 agent-soul 记忆库。幂等、可反复跑；同步失败不影响原有数据。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        try {
          const r = syncAll(config);
          const p = paths(config);
          return `桥接完成。\n出（soul→星图）：新写 ${r.out.wrote} 篇，未变 ${r.out.unchanged} 篇，共投影 ${r.out.total} 条。\n回（星图→soul）：新增 ${r.incoming.added} 条，更新 ${r.incoming.updated} 条，跳过 ${r.incoming.skipped} 条（扫描 ${r.incoming.scanned} 篇笔记）。\n运行时状态：投影 ${r.runtime.total} 颗特殊节点（睡眠/未读/干预频率，新写 ${r.runtime.wrote} 颗）。\n投影目录：${p.proj}\n刷新星图网页就能看到新的星群与侧栏状态卡。`;
        } catch (e) {
          return `桥接出错：${e && e.message ? e.message : String(e)}（原有记忆数据未受影响）`;
        }
      },
    ),
    textTool(
      'soul_status',
      '查看 agent-soul 与记忆星图的桥接状态：各库条数、已投影篇数、从星图导入条数、上次同步时间。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const p = paths(config);
        const man = loadManifest(p);
        const mem = loadJson(p.memory, { items: [] });
        const emo = loadJson(p.emotion, { items: [] });
        const feel = loadJson(p.feeling, { items: [] });
        const iv = loadJson(p.intervention, { items: [] });
        const persona = loadJson(p.persona, null);
        const imported = (mem.items || []).filter((it) => it.origin === 'starmap').length;
        let projected = 0;
        try { projected = readdirSync(p.proj).filter((f) => f.endsWith('.md')).length; } catch { /* ignore */ }
        return `桥接状态：\n- 记忆库 ${(mem.items || []).length} 条（其中从星图导入 ${imported} 条）\n- 心绪库（内不服） ${(emo.items || []).length} 条\n- 心情库（进心境） ${(feel.items || []).length} 条\n- 干预库 ${(iv.items || []).length} 条\n- 人格底稿 ${persona?.name || '（未建）'}${Array.isArray(persona?.base) ? `（${persona.base.length} 条底色，${(persona.revisions || []).length} 次修订）` : ''}\n- 已投影到星图的 Markdown ${projected} 篇\n- 上次同步：${man.lastSync || '从未'}\n- 星图仓库：${p.vault}`;
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });
}

/**
 * 写入后的即时钩子：把刚写的那一条同步到星图。
 * 由记忆 / 情绪 / 干预三个引擎在 saveStore 之后调用。
 * 整个函数吞掉所有异常——同步是"顺手抄送"，绝不能影响主流程。
 */
export function afterWrite(kind, item, config) {
  try {
    outbound(config, { kind, item });
  } catch {
    /* 同步失败不影响记忆本身 */
  }
}
