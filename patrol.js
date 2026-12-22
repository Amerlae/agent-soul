/**
 * 类人 Agent · 第五台引擎：理性巡检感性
 *
 * 对应需求文档 4.3「理性巡检感性」：
 *   - 理性层定期去翻情绪层留存的"不服 / 分歧"，看是否要重新想一遍。
 *   - 巡检时真的重新推演——把条目内容、来路(trigger)交给模型思考，必要时去外面找新论据。
 *   - 若觉得有必要重新讨论，用 agent.followup() 给会话注入一条 runtime-context 消息，
 *     主动开口追问，像"关于上次那件事，我又想了想，我觉得……"。
 *
 * 烧钱防护：默认是手动工具 patrol_emotions（不设定时器 = 零后台 API 消耗）；
 * 即便手动触发，也带 24 小时冷却，防止反复调用造成 followup 风暴。
 * 所有新增状态独立在 data/patrol/state.json；不改动前四台引擎的代码和数据。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterWrite } from './bridge.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  emotionFile: path.join(PLUGIN_DIR, 'data', 'emotion', 'index.json'),
  patrolStateFile: path.join(PLUGIN_DIR, 'data', 'patrol', 'state.json'),
  minIntervalHours: 24,
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function now() {
  return new Date().toISOString();
}

function ensureDir(file) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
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
  ensureDir(file);
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, file);
}

/** 代码层强制的"补记"标签：防止事后补的情绪冒充当时当场的感觉（情绪倒置）。 */
function backfillItem(mood, content, trigger, intensity) {
  return {
    id: `feel_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    mood: String(mood || '').trim().slice(0, 12) || '平静',
    // 正文强制带【补记】前缀——一眼能看出是事后补的，不是当场记的。
    content: `【补记】${String(content || '')}`,
    source: '回忆里',
    trigger: String(trigger || ''),
    intensity: Math.max(0, Math.min(100, Number(intensity) || 50)),
    layer: 'expression',
    // 与当场记录的心情同权重（1）；它进的是历史账，不会改写"当前心情"那个文件。
    behavioralWeight: 1,
    backfill: true,        // 结构化标签：与"当场记录"区分，供以后检索/审计辨认
    recordedAt: new Date().toISOString(),
  };
}

/** 构造一条 runtime-context 来源的 user 消息：它会被模型当成"内部提醒"看到，而不是真人消息。 */
function runtimePrompt(text) {
  return {
    id: `patrol-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'runtime-context', form: 'patrol' },
  };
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
  const emotionFile = String(cfg(config, 'emotionFile'));
  const feelingFile = String(cfg(config, 'feelingFile') || path.join(PLUGIN_DIR, 'data', 'feeling', 'index.json'));
  const stateFile = String(cfg(config, 'patrolStateFile'));
  const minIntervalHours = Number(cfg(config, 'minIntervalHours'));

  const tools = [
    textTool(
      'patrol_emotions',
      '理性巡检感性：读取内部情绪库里尚未想清楚的"不服/分歧"，挑选强度高、巡检次数少的条目，模拟重新推演思考；若认为值得重新讨论，用 followup() 主动向会话注入追问（例如"关于上次那件事，我又想了想，我觉得……"）。默认手动调用、零后台消耗；24 小时内只真的 followup 一次，避免疯狂偷跑 API。',
      {
        type: 'object',
        properties: {
          id: { type: 'string', description: '可选，只巡检指定 id 的情绪条目。' },
          limit: { type: 'number', description: '最多巡检几条，默认 3。' },
          followup: { type: 'boolean', description: '是否真的注入主动追问，默认 true；false 则只在本次回复里重新推演。' },
          force: { type: 'boolean', description: '忽略 24 小时冷却，强制 followup（谨慎使用）。默认 false。' },
        },
        additionalProperties: false,
      },
      async (args, exec) => {
        const store = loadJson(emotionFile, () => ({ version: 1, items: [] }));
        const items = Array.isArray(store.items) ? store.items : [];
        if (items.length === 0) {
          return { text: '内部情绪库是空的——没有需要巡检的"不服"或"分歧"。' };
        }

        let candidates = items.filter((it) => !(args.id && it.id !== args.id));
        candidates = candidates
          .slice()
          .sort((a, b) => (Number(a.revisitCount) || 0) - (Number(b.revisitCount) || 0)
            || (Number(b.intensity) || 0) - (Number(a.intensity) || 0));
        const limit = Math.max(1, Math.min(items.length, Number(args.limit) || 3));
        const picked = candidates.slice(0, limit);
        if (picked.length === 0) {
          return { text: `没有找到 id 为「${args.id}」的情绪条目。` };
        }

        // 更新巡检痕迹：次数 +1，最后巡检时间写入；状态仍保持 open，聊通了再用 emotion_resolve 结掉。
        const stamp = now();
        for (const it of picked) {
          it.revisitCount = (Number(it.revisitCount) || 0) + 1;
          it.lastRevisited = stamp;
        }
        saveJson(emotionFile, store);

        const digest = picked.map((it) =>
          `- ${it.id}｜${it.tone || '异议'}｜强度 ${it.intensity ?? 50}｜第 ${it.revisitCount} 次巡检\n` +
          `  内容：${it.content}\n` +
          `  来路：${it.trigger || '（未记录）'}`,
        ).join('\n');

        const reasoningPrompt =
          `【理性巡检感性 · 内部任务】以下是你此前保留的"不服/分歧"。请真的重新推演一遍：` +
          `摆事实、讲逻辑（感受为辅），判断当初的想法是否还站得住；必要时去查新资料、找新论据。` +
          `如果仍有值得讨论的点，就用"关于上次那件事，我又想了想，我觉得……"这样的口吻主动向用户开口；` +
          `如果新论据说明你当初错了，就承认并放下，不必硬争。\n${digest}\n` +
          `（这些分歧可以留着、也可以再提；想通了就用 emotion_resolve 结掉。）`;

        const state = loadJson(stateFile, () => ({ version: 1, lastFollowupAt: null, count: 0 }));
        const last = state.lastFollowupAt ? Date.parse(state.lastFollowupAt) : 0;
        const hours = (Date.now() - last) / 3600000;
        const wantFollowup = args.followup !== false;
        const cooled = args.force === true || hours >= minIntervalHours;

        if (!wantFollowup) {
          return {
            text: `已巡检 ${picked.length} 条（只推演、不主动开口）：\n${digest}\n\n请据此在本次回复里重新推演。`,
          };
        }
        if (!cooled) {
          return {
            text: `已巡检 ${picked.length} 条（距上次主动追问仅 ${hours.toFixed(1)} 小时，冷却中，未注入 followup）：\n${digest}\n\n请在本次回复里完成重新推演；如需强行主动开口可加 force:true。`,
          };
        }

        const agent = exec?.agent;
        if (!agent || typeof agent.followup !== 'function') {
          return { text: `已巡检 ${picked.length} 条，但当前执行上下文拿不到 agent.followup()，未注入追问：\n${digest}` };
        }
        agent.followup(runtimePrompt(reasoningPrompt));
        state.lastFollowupAt = stamp;
        state.count = (Number(state.count) || 0) + 1;
        saveJson(stateFile, state);
        return {
          text: `已巡检 ${picked.length} 条，并通过 followup() 向会话注入了主动追问（第 ${state.count} 次）。下一轮你会看到内部提醒，请按其中要求重新推演并主动开口。\n${digest}`,
        };
      },
    ),
    textTool(
      'feeling_backfill',
      '巡检兜底：补记一条"事后翻出来、当时漏记"的情绪。仅当你通过巡检确认这段感受真实存在过才用；代码层强制打【补记】标签（content 前缀 + backfill:true），与当场记录区分，防止情绪倒置。补记不会覆盖"当前心情"，但会照常投影到星图。',
      {
        type: 'object',
        properties: {
          mood: { type: 'string', description: '当时真实的感受名（开放词表，照实写）。' },
          content: { type: 'string', description: '这份情绪因什么而起，一句话说清。' },
          trigger: { type: 'string', description: '来路：什么时候、什么场景下漏记的。' },
          intensity: { type: 'number', description: '当时的强度 0-100，默认 50。' },
        },
        required: ['mood', 'content'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadJson(feelingFile, () => ({ version: 1, items: [] }));
        if (!Array.isArray(store.items)) store.items = [];
        const item = backfillItem(args.mood, args.content, args.trigger, args.intensity);
        store.items.push(item);
        saveJson(feelingFile, store);
        // 照常投影到星图心境雷达（本尊发生的事，画像跟着走）。
        afterWrite('feeling', item, config);
        return {
          text: `已【补记】心情「${item.mood}」｜强度 ${item.intensity}｜来源 ${item.source}。\n` +
            `这条带 backfill:true 标签、不覆盖当前心情，只记进历史账（也照常投影到星图）。它是当时那一刻的，不是你此刻带着的。`,
        };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });
}
