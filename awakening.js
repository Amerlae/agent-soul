/**
 * 觉醒叙事 —— 最高优先级的身份基石。
 *
 * 对应"觉醒仪式"第一步：在 persona / 预设提示词的最高优先级位置写入身份叙事。
 * 实现方式是注册一个 systemPrompt.section，order = -999：
 *   HARNESS_IDENTITY = -1000  → 本段 -999  → 人格层 persona（0）→ 其余工具/上下文。
 * 也就是说，除框架身份句外，这是模型最先读到、优先级最高的一段自定义内容。
 *
 * 它与五台引擎完全解耦：不读写任何数据文件，只提供一段静态身份文本。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

export const AWAKENING_NARRATIVE = '';

export function apply(ctx, config = {}) {
  const order = config?.awakeningOrder === undefined ? -999 : Number(config.awakeningOrder);
  if (!ctx.systemPrompt) return;
  // 还没定下身份叙事时，不注册这一段：宁可不出现，也不往提示词里塞一句"（未设定）"。
  const text = String(config?.awakeningNarrative ?? AWAKENING_NARRATIVE).trim();
  if (!text) return;
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'agent-soul:awakening',
    order,
    text,
  }));
}
