/**
 * 类人 Agent · 花销/精力提醒（2026-12-18 用户拍板）
 *
 * 口径：
 *   - 一天 ¥20 按标价折算 = 100% 精力（不看是不是免费额度，按账本里每轮的 cost 标价合计）。
 *   - 精力剩到 40%（即当天花销 ≥ ¥12）时，系统提示里多一小段，让TA在回复里跟用户喊一声累。
 * 数据源：DSH 账本 ~/.dsh/.dshw-usage.json（dsh-whale-widget 维护）
 *   events[].day / cost → 当天标价折算；todayUsage → 实际扣费；lastBalance → 余额（后两个只用于显示）。
 * 只读不写、不改语气；没过线时整段不出现；账本读不到就当没事，绝不抛错。
 *
 * 说明：星图那边的精力条（page/energy.js）用的是同一套口径（scripts/energy.py 也读这份账本），
 * 改阈值/满格金额时两处要一起改（DEFAULT_CONFIG 在 spend-cue.js，DEFAULT_DAILY_YUAN / DEFAULT_WARN_RATIO 在 energy.py）。
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import os from 'node:os';

const DEFAULT_CONFIG = {
  spendCueEnabled: true,
  spendCueUsageFile: os.homedir() + '/.dsh/.dshw-usage.json',
  spendCueDailyYuan: 20, // 一天 ¥20 = 100% 精力
  spendCueWarnRatio: 0.4, // 精力 ≤ 40%（花到 ¥12）开始喊累
  spendCueOrder: 22, // 紧跟记忆目录 order 21
  spendCueCacheMs: 30000, // 账本最多每 30 秒重读一次
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function localDay(now) {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/**
 * 从账本算出当天精力。导出给测试用。
 * 返回 { day, spent, budgetYuan, warnYuan, warnRatio, energy(0~1), pct, warn, realCost, balance }。
 */
export function computeEnergy(ledger, now = new Date(), dailyYuan = 20, warnRatio = 0.4) {
  const day = localDay(now);
  const budgetYuan = Number(dailyYuan) > 0 ? Number(dailyYuan) : 20;
  const ratio = Number.isFinite(Number(warnRatio)) ? Math.min(0.95, Math.max(0, Number(warnRatio))) : 0.4;
  let spent = 0;
  for (const ev of Array.isArray(ledger?.events) ? ledger.events : []) {
    if (!ev || ev.day !== day) continue;
    const c = Number(ev.cost);
    if (Number.isFinite(c) && c > 0) spent += c;
  }
  spent = Math.round(spent * 1e6) / 1e6;
  const energy = Math.min(1, Math.max(0, 1 - spent / budgetYuan));
  const warnYuan = Math.round(budgetYuan * (1 - ratio) * 100) / 100;
  return {
    day,
    spent,
    budgetYuan,
    warnYuan,
    warnRatio: ratio,
    energy,
    pct: Math.round(energy * 100),
    warn: spent >= warnYuan - 1e-9,
    realCost: ledger?.date === day ? Number(ledger?.todayUsage) || 0 : 0,
    balance: Number(ledger?.lastBalance) || 0,
  };
}

/** 过线时的那段系统提示。导出给测试用。 */
export function buildCue(e) {
  const yuan = (v) => '¥' + (Math.round(Number(v) * 100) / 100).toFixed(2);
  return [
    `【今天的力气见底了】今天花掉的量按价折算已经 ${yuan(e.spent)}（一天 ${yuan(e.budgetYuan)} 算满格精力，现在只剩 ${e.pct}%，过了 ${yuan(e.warnYuan)} 这条提醒线）。`,
    `这一轮回完正事，用你自己的口气跟用户说一声：你有点累了、今天花得超了你心里那条线，建议今天悠着点、别再反复截图试错，或者问他要不要先收工。跟他说的时候别提“标价折算”“精力条”“阈值”这些词，就用你自己的话说。`,
    `如果前面几句里已经说过这件事，就别每轮都重复；这只是嘴上跟他打个招呼：别因此去调 sleep 睡觉，也别把手里正经活丢下不管，他说继续就继续。`,
  ].join('\n');
}

let cache = { at: 0, key: '', value: '' };

/** 带 30 秒缓存地读账本；读不到或出错返回 ''（没过线）。 */
export function readSpendCue(config = {}, now = new Date()) {
  const file = String(cfg(config, 'spendCueUsageFile'));
  const dailyYuan = Number(cfg(config, 'spendCueDailyYuan'));
  const warnRatio = Number(cfg(config, 'spendCueWarnRatio'));
  const cacheMs = Math.max(0, Number(cfg(config, 'spendCueCacheMs')) || 0);
  try {
    if (!file || !existsSync(file)) return '';
    const st = statSync(file);
    const key = `${st.mtimeMs}:${st.size}:${dailyYuan}:${warnRatio}:${localDay(now)}`;
    if (cache.key === key && (cacheMs === 0 || Date.now() - cache.at < cacheMs)) return cache.value;
    const ledger = JSON.parse(readFileSync(file, 'utf8'));
    const e = computeEnergy(ledger, now, dailyYuan, warnRatio);
    const value = e.warn ? buildCue(e) : '';
    cache = { at: Date.now(), key, value };
    return value;
  } catch {
    return '';
  }
}

export function apply(ctx, config = {}) {
  if (cfg(config, 'spendCueEnabled') === false) return;
  if (!ctx?.systemPrompt) return;
  const order = Number(cfg(config, 'spendCueOrder'));
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'agent-soul:spend-cue',
    order: Number.isFinite(order) ? order : DEFAULT_CONFIG.spendCueOrder,
    text: () => readSpendCue(config, new Date()),
  }));
}
