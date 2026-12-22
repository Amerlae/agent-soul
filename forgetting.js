/**
 * 共享的遗忘曲线：幂律遗忘 R(t) = (1 + t/τ)^(-α)
 *
 * 为什么不是指数衰减：
 *   指数 R(t) = (1 - d)^t 每秒/每天掉固定比例，遗忘速率恒定——机器味重。
 *   幂律 R(t) = (1 + t/τ)^(-α) 的瞬时遗忘率 α/(τ+t) 随时间下降：
 *   刚编码完掉得快，越久远越稳。这才像人脑（Wixted & Ebbesen 1991）。
 *
 * 用法（重要）：不要层层累乘。每条记忆存 baseScore（上次想起时的分数）与
 * lastSeen（上次想起的日期），每次整理时用 baseScore × R(距今天数) 重算。
 * 这样反复睡眠不会重复扣同一段日子，lastSeen 也不需要重置。
 *
 * 参数：
 *   τ (tau)   时间尺度，默认 24 天——决定"多快进入慢速区"。
 *   α (alpha) 衰减指数，默认 0.6——决定整体掉多少。
 */
export const DEFAULT_TAU = 24;
export const DEFAULT_ALPHA = 0.6;

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round(n) {
  return Math.round(n * 100) / 100;
}

/** 保留率 R(t)，0<R<=1。t = 距上次想起的天数。 */
export function retention(gapDays, tau = DEFAULT_TAU, alpha = DEFAULT_ALPHA) {
  const t = Math.max(0, Number(gapDays) || 0);
  const scale = Math.max(0.001, Number(tau) || DEFAULT_TAU);
  const a = Math.max(0.001, Number(alpha) || DEFAULT_ALPHA);
  return Math.pow(1 + t / scale, -a);
}

/** 按幂律从基准分重算当前分数，并夹在 [min,max]。 */
export function decayScore(baseScore, gapDays, tau, alpha, min, max) {
  const base = Number(baseScore) || 0;
  return round(clamp(base * retention(gapDays, tau, alpha), min, max));
}

/**
 * 记牢系数：用过越多，掉得越慢（当 applyDecay 的分母用）。
 *
 *   没这个字段（老数据）→ 1.0   中性，跟改之前完全一样
 *   0 次              → 0.5   最快
 *   1 次              → 0.7
 *   2–3 次            → 1.0
 *   4 次以上          → 1.4   最慢
 *
 * 次数由 memory_recall 按"天"累加：同一天提十遍只算一次。
 */
export function useCoefficient(useCount) {
  const n = Number(useCount);
  if (!Number.isFinite(n)) return 1;
  if (n <= 0) return 0.5;
  if (n === 1) return 0.7;
  if (n <= 3) return 1;
  return 1.4;
}

/**
 * 心情系数：写下这条记忆那一刻，心情越重，掉得越慢。
 *
 *   k_mood = 0.8 + 强度/100 × 0.6，夹在 0.8–1.4
 *   强度 45 → 1.07｜70 → 1.22｜100 → 1.4
 *
 * 没这个字段（老记忆、当时没记心情）→ 1，中性。
 * 注意：记的是"他"当时的心情（data/feeling/current.json），不是用户的心情。
 */
export function moodCoefficient(moodIntensity) {
  // 没记心情（老记忆 / 写时心情库为空）= 中性 1，不偏不倚按普通速度淡。
  // 不能在 Number(null) 之后才判：Number(null)===0 是有限的，会被当成"心情 0 分"判成最不留。
  if (moodIntensity === null || moodIntensity === undefined || moodIntensity === '') return 1;
  const n = Number(moodIntensity);
  if (!Number.isFinite(n)) return 1;
  const v = 0.8 + (Math.max(0, Math.min(100, n)) / 100) * 0.6;
  return Math.round(Math.max(0.8, Math.min(1.4, v)) * 1000) / 1000;
}

/** 两个系数相乘，再夹到 0.5–2。这是喂给 applyDecay 的 k。 */
export function memoryCoefficient(item = {}) {
  const k = useCoefficient(item.useCount) * moodCoefficient(item.moodIntensity);
  return Math.round(Math.max(0.5, Math.min(2, k)) * 1000) / 1000;
}

/**
 * 唯一的衰减入口（2026-12-15 CQA 第 0 步）。
 *
 * 背景：以前 memory_sleep（index.js）和 sediment（sleep.js）各自抄了一份
 * "幂律 or 指数"的分支判断，两份代码算同一批记忆——改一份不改另一份，
 * 谁后跑谁覆盖，还不报错。这里合并成一份，两边都只调它。
 *
 * opts:
 *   forgetLaw   'power'（默认）| 'exponential'
 *   tau/alpha   幂律参数
 *   dailyDecay  指数分支的日衰减率
 *   min/max     结果夹取区间
 *   k           记牢系数（分母，默认 1）。本步只接线，行为不变；
 *               后续接 useCount / 情绪时由调用方传进来。
 */
export function applyDecay(baseScore, gapDays, opts = {}) {
  const {
    forgetLaw = 'power',
    tau = DEFAULT_TAU,
    alpha = DEFAULT_ALPHA,
    dailyDecay = 0.02,
    min = 0,
    max = 100,
    k = 1,
  } = opts;
  const base = Number(baseScore) || 0;
  const gap = Math.max(0, Number(gapDays) || 0);
  const coef = Math.max(0.5, Math.min(2, Number(k) || 1));
  // 系数当分母：用得越多，算作"过的日子越少"，于是掉得越慢。
  const t = gap / coef;
  const raw = forgetLaw === 'exponential'
    ? base * Math.pow(1 - Number(dailyDecay), t)
    : base * retention(t, tau, alpha);
  return round(clamp(raw, min, max));
}
