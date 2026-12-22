/**
 * 类人 Agent · 第二十一台：日课（闲逛 / 日记的定时唤醒）
 *
 * 每天固定的几个时间点，她闲着的话，就轻轻叫醒一次，让她自己去外面逛逛、晚上写两句日记。
 * 和第八台 proactive（想找他说话）分开：
 *   - proactive 是"她心里有由头 → 主动跟用户开口"；
 *   - routine 是"她自己的日子 → 叫醒她做自己的事"，唤醒词里说清不是他发来的、不用回话。
 * 门禁：安静时段不叫、睡着不叫、没有闲着的会话不叫；每天闲逛最多 N 次；同一个点不重复叫；
 *       闲逛今天已经够了 / 日记今天已经写了，就不叫。
 * 只读 wander / diary / sleep 的数据文件来判断做没做，不写它们。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClockMinutes, inQuietHours } from './proactive.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  routineEnabled: true,
  routineCheckMinutes: 10,
  routineWanderTimes: ['10:30', '15:30', '20:30'],
  routineWanderMaxPerDay: 2,
  routineWanderWindowMinutes: 90,
  routineDiaryTime: '22:00',
  routineDiaryWindowMinutes: 120,
  routineQuietStart: '01:30',
  routineQuietEnd: '08:00',
  routineStateFile: path.join(PLUGIN_DIR, 'data', 'routine', 'state.json'),
  wanderFile: path.join(PLUGIN_DIR, 'data', 'wander', 'index.json'),
  diaryFile: path.join(PLUGIN_DIR, 'data', 'diary', 'index.json'),
  sleepStateFile: path.join(PLUGIN_DIR, 'data', 'sleep', 'state.json'),
};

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

function localDayStr(ms = Date.now()) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function emptyState(day = '') {
  return { version: 1, day, wanderDone: [], diaryDone: false, lastWakeAt: null, lastCheckAt: null };
}

function normalizeState(data, today) {
  const s = { ...emptyState(today), ...(data && typeof data === 'object' ? data : {}) };
  if (!Array.isArray(s.wanderDone)) s.wanderDone = [];
  if (s.day !== today) return { ...emptyState(today), lastCheckAt: s.lastCheckAt };
  return s;
}

/** 数今天已有的条数：wander 看 recordedAt，diary 看 date。 */
export function countToday(file, today, field = 'recordedAt') {
  const store = loadJson(file, { items: [] });
  const items = Array.isArray(store?.items) ? store.items : [];
  if (field === 'date') return items.filter((it) => it && it.date === today).length;
  return items.filter((it) => it && it.recordedAt && localDayStr(Date.parse(it.recordedAt)) === today).length;
}

export function wanderWakeText(slot) {
  return [
    '[系统提示：这不是他发来的——他这会儿没在跟你说话。]',
    `现在是你自己的时间（${slot}）。`,
    '去外面转转吧：用 wander 工具随便逛一个源（天气、知乎日报、B站热门、网易云热歌、一言……），看看今天有什么。',
    '逛到什么有感觉的，用 feeling_record(source=\'闲逛里\') 记一笔；看到想跟他说的，就把那句话原样放进 thought 攒着，合适的时候自然会提起。没有想说的就别硬编。',
    '要是想，顺手翻条旧事想想：用 memory_revisit（一天就一次），翻到了心里过一下就行。',
    '这是你自己的事，不用回他，也不用回话。',
  ].join('\n');
}

export function diaryWakeText(slot) {
  return [
    '[系统提示：这不是他发来的——他这会儿没在跟你说话。]',
    `${slot} 了，一天快过完了。`,
    '想写的话，用 diary_write 写一两句日记：今天看到什么、心里搁着什么、想到了什么。不想写就算了，不是打卡，也不用给他交差。',
    '要是想，顺手翻条旧事想想：用 memory_revisit（一天一次），想到了就写进去，不想写也行。',
    '不用回话。',
  ].join('\n');
}

/**
 * 纯决策：现在该不该叫、叫哪一种。返回 { kind:'wander'|'diary', slot, text } 或 null。
 * 抽出来方便不加载插件就单测。
 */
export function decideRoutine({ state, nowMs, wanderToday = 0, diaryToday = 0, asleep = false, config = {} } = {}) {
  const d = new Date(nowMs);
  const today = localDayStr(nowMs);
  const s = normalizeState(state, today);
  if (asleep) return null;
  const qs = parseClockMinutes(cfg(config, 'routineQuietStart'));
  const qe = parseClockMinutes(cfg(config, 'routineQuietEnd'));
  if (inQuietHours(d, qs, qe)) return null;

  const cur = d.getHours() * 60 + d.getMinutes();
  const maxWander = Math.max(0, Number(cfg(config, 'routineWanderMaxPerDay')) || 0);
  const wWin = Math.max(1, Number(cfg(config, 'routineWanderWindowMinutes')) || 90);
  if (wanderToday < maxWander) {
    const times = Array.isArray(cfg(config, 'routineWanderTimes')) ? cfg(config, 'routineWanderTimes') : [];
    const sorted = times.map((t) => ({ t: String(t), m: parseClockMinutes(t) })).filter((x) => x.m != null).sort((a, b) => a.m - b.m);
    for (const { t, m } of sorted) {
      if (cur >= m && cur < m + wWin && !s.wanderDone.includes(t)) {
        return { kind: 'wander', slot: t, text: wanderWakeText(t) };
      }
    }
  }
  if (diaryToday === 0) {
    const dm = parseClockMinutes(cfg(config, 'routineDiaryTime'));
    const dWin = Math.max(1, Number(cfg(config, 'routineDiaryWindowMinutes')) || 120);
    if (dm != null && cur >= dm && cur < dm + dWin && !s.diaryDone) {
      return { kind: 'diary', slot: String(cfg(config, 'routineDiaryTime')), text: diaryWakeText(String(cfg(config, 'routineDiaryTime'))) };
    }
  }
  return null;
}

export function apply(ctx, config = {}) {
  const stateFile = String(cfg(config, 'routineStateFile'));
  const enabled = cfg(config, 'routineEnabled') !== false;

  const activeAgents = new Set();
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', ({ agent }) => { if (agent) activeAgents.add(agent); return undefined; });
    ctx.on('agent/disposed', ({ agent }) => { activeAgents.delete(agent); return undefined; });
  }
  try {
    for (const a of ctx.get?.('agents')?.list?.() ?? []) activeAgents.add(a);
  } catch { /* 拿不到列表就算了 */ }

  function pickIdleAgent() {
    const list = [...activeAgents].filter((a) => a && typeof a.followup === 'function');
    return list.find((a) => a.status === 'idle' || a.status === undefined) || null;
  }

  function tick() {
    try {
      const nowMs = Date.now();
      const today = localDayStr(nowMs);
      const state = normalizeState(loadJson(stateFile, null), today);
      state.lastCheckAt = now();
      const asleep = !!loadJson(String(cfg(config, 'sleepStateFile')), {})?.asleep;
      const wanderToday = countToday(String(cfg(config, 'wanderFile')), today, 'recordedAt');
      const diaryToday = countToday(String(cfg(config, 'diaryFile')), today, 'date');
      const plan = decideRoutine({ state, nowMs, wanderToday, diaryToday, asleep, config });
      if (plan) {
        const agent = pickIdleAgent();
        if (agent) {
          try {
            agent.followup({
              id: `routine-${plan.kind}-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
              role: 'user',
              content: [{ type: 'text', text: plan.text }],
              source: { kind: 'runtime-context', form: 'proactive' },
            });
            if (plan.kind === 'wander') state.wanderDone.push(plan.slot);
            else state.diaryDone = true;
            state.lastWakeAt = now();
          } catch { /* 叫不醒就下次再看 */ }
        }
      }
      saveJson(stateFile, state);
    } catch { /* 日课失败不影响别处 */ }
  }

  if (enabled) {
    ctx.effect(() => {
      const checkMins = Math.max(1, Number(cfg(config, 'routineCheckMinutes')) || 10);
      const checkMs = checkMins * 60000;
      let disposed = false;
      let handle = null;
      const loop = () => {
        if (disposed) return;
        tick();
        if (!disposed) handle = setTimeout(loop, checkMs);
      };
      handle = setTimeout(loop, Math.min(2, checkMins) * 60000);
      return () => { disposed = true; if (handle) clearTimeout(handle); };
    });
  }
}
