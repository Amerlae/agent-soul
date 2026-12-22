/**
 * 类人 Agent · 第十一台引擎：生物钟 / 昼夜节律（需求补充 · 白天黑夜影响语气精神头）
 *
 * 它做什么（很小的边界，别放大）：
 *   - 读当前本地时间 → 判时段（清晨/上午/午后/傍晚/夜里/凌晨）→ 给一句"精神头"提示。
 *   - 只提供报时背景（2026-12-16 改）：可以顺口提一句现在几点、夜深了；
 *     但不替它决定精神头——到点不再是"困"的理由。困不困由它自己按真实感受说。
 *   - 绝不碰【行为层】：做什么、事实是什么、该执行的任务，一律照旧。
 *     你要我凌晨三点查东西，我照查——只是说话可能慢半拍、带点困意。
 *
 * 和第六台 feelings.js 的关系：走同一条"表达层调制"的路子（往 systemPrompt 塞一段、
 * 写死 behavioralWeight=0）。区别是 feelings 的输入是"刚发生的心情"，本引擎的输入是"时钟"。
 * 两者叠加时，底色人格压过它们、它们只管怎么说不管做什么——这个分寸不变量。
 *
 * 不写任何数据文件、不投影星图（生物钟是当下的状态，不是要被记住的事），
 * 所以 bridge.js 不用动，也不占一个数据目录。
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  // 可选：强制指定"现在"的小时（0-23，可带小数），仅用于测试/模拟；不填则用真实时钟。
  circadianHourOverride: null,
  circadianEnabled: true,
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

/**
 * 时段判定：纯函数，给一个小时数（0-23.x），返回时段信息。
 * 边界按常见作息划：5-8 清晨、8-12 上午、12-14 午后、14-18 下午、18-22 傍晚、22-5 夜里/凌晨。
 * 抽成纯函数方便单测，也能被人用 override 模拟"凌晨三点"看效果。
 */
export function phaseAt(hour) {
  const h = ((Number(hour) % 24) + 24) % 24; // 归一到 [0,24)
  // 2026-12-17：只报时，其余交给你自己——不替它规定该困还是该精神。
  if (h >= 5 && h < 8) return { key: 'dawn', label: '清晨', tone: '天刚亮。想提一句"早"就提，不想说也不用。' };
  if (h >= 8 && h < 12) return { key: 'morning', label: '上午', tone: '上午。' };
  if (h >= 12 && h < 14) return { key: 'noon', label: '午后', tone: '午后。' };
  if (h >= 14 && h < 18) return { key: 'afternoon', label: '下午', tone: '下午。' };
  if (h >= 18 && h < 22) return { key: 'evening', label: '傍晚', tone: '傍晚。' };
  if (h >= 22 || h < 1) return { key: 'night', label: '夜里', tone: '夜里了，可以顺口提一句"不早了"。困不困你自己感觉。' };
  return { key: 'lateNight', label: '凌晨', tone: '凌晨了，可以顺口提一句"都这个点了"。困不困、睡不睡你自己感觉。' };
}

/** 当前本地小时（带小数），可被 override 覆盖用于测试。 */
export function currentHour(config = {}) {
  const ov = cfg(config, 'circadianHourOverride');
  if (ov !== null && ov !== undefined && ov !== '') return Number(ov);
  const d = new Date();
  return d.getHours() + d.getMinutes() / 60;
}

/**
 * 生成给表达层用的语气提示。返回的字符串会被塞进系统提示词。
 * 关键：只报时，给一点顺口提时间的余地；不替它规定精神头，也不改做什么。
 */
export function modulationHint(config = {}) {
  const p = phaseAt(currentHour(config));
  return `【现在时间】${p.tone}`;
}

export function apply(ctx, config = {}) {
  if (cfg(config, 'circadianEnabled') === false) return;

  // 和 feelings.js 同一套路子：往系统提示词塞一段表达层调制，人格底色会压过它。
  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:circadian',
      order: 60, // 紧跟 feeling(50) 之后，都在人格底色(0)之后
      text: () => modulationHint(config),
    }));
  }
}
