/**
 * 类人 Agent · 第三台引擎：干预留痕与分歧保留
 *
 * 对应需求文档 3.1「干预与修改入口」/ 3.2「分歧处理与边界」/ 5「系统边界」：
 *   - 用户可以随时修改；系统知道自己被改过、为什么被改（touched + reason）。
 *   - 事情最后按用户拍板（behavioralEffect=immediate 写死），但照办不等于放弃判断：可以继续争、可以保留看法。
 *   - 谈不拢就 pause，留时间继续讨论，之后可 reopen 主动重启。
 *   - 累计干预次数：感知干预频率，防止退化成"遥控玩具"。
 *
 * 独立数据文件 data/intervention/index.json；不碰第一台记忆引擎、第二台情绪引擎的数据。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterWrite, afterRuntime } from './bridge.js';
import { CATEGORIES, categoryLabel, categoryOf, countInterventions } from './intervention-count.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  interventionFile: path.join(PLUGIN_DIR, 'data', 'intervention', 'index.json'),
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function now() {
  return new Date().toISOString();
}

function loadStore(file) {
  try {
    if (!existsSync(file)) return { version: 1, counts: { total: 0 }, items: [] };
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data || !Array.isArray(data.items)) return { version: 1, counts: { total: 0 }, items: [] };
    if (!data.counts) data.counts = { total: 0 };
    return data;
  } catch {
    return { version: 1, counts: { total: 0 }, items: [] };
  }
}

function saveStore(file, store) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  renameSync(tmp, file);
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

// 硬契约：事按用户拍板，理可以继续争；照办不等于放弃判断。
const EXECUTE_CONTRACT =
  '⚠️ 契约：这件事按用户拍板来；但"照办"不等于放弃判断——有异议可以继续讲理，不许被否一句就改口，也不许拿"不服"当不执行的借口。';

export function apply(ctx, config = {}) {
  const file = String(cfg(config, 'interventionFile'));

  const tools = [
    textTool(
      'intervention_log',
      '记录一次用户对我（人格/设定/记忆）的修改：改前→改后、原因、时间、分类（拆壳/立规矩/动底色），并打上"被动过"的痕迹。要办的事最后怎么定由用户拍板，但我的判断可以不跟——有异议可以争、可以保留、之后合适时重提，不必被否一句就改口。计数口径：只有「动底色」(identity) 计入「干预累计」，同一场讨论(discussionId)只算一次；拆壳/立规矩留痕不计。',
      {
        type: 'object',
        properties: {
          id: { type: 'string', description: '这次干预的短 id，可省略（自动生成）。' },
          target: { type: 'string', description: '被改的是什么，例如 "persona.base" / "memory:who-am-i" / "self-narrative"。' },
          before: { type: 'string', description: '改前的内容。' },
          after: { type: 'string', description: '改后的内容（用户坚持的版本）。' },
          reason: { type: 'string', description: '用户给的修改原因；系统要追问/讨论的就是这个。' },
          mode: { type: 'string', description: '方式：user-insist（用户坚持）/ agreed（讨论后一致）/ system-request-revert（我争取改回去）。默认 user-insist。' },
          category: { type: 'string', enum: CATEGORIES, description: '分类：shell=拆壳（去掉助手惯性/说话腔），rules=立规矩（做事规矩/行为边界），identity=动底色（动到我是谁：人格底色/叙事）。只有 identity 计入「干预累计」。' },
          discussionId: { type: 'string', description: '可选：同一场讨论的组 id；同一 discussionId 下多次动底色只计一次。' },
        },
        required: ['target', 'after', 'reason', 'category'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const category = categoryOf({ category: args.category });
        const item = {
          id: String(args.id || `iv-${Date.now().toString(36)}`),
          target: String(args.target),
          before: String(args.before || ''),
          after: String(args.after),
          reason: String(args.reason),
          mode: String(args.mode || 'user-insist'),
          category,
          discussionId: String(args.discussionId || ''),
          // 以下由代码强制写入：
          touched: true,
          behavioralEffect: 'immediate',
          at: now(),
        };
        store.items.push(item);
        store.counts = countInterventions(store.items);
        saveStore(file, store);
        afterWrite('intervention', item, config);
        afterRuntime(config); // 状态节点立刻按新口径刷新
        const c = store.counts;
        const warn = c.identity >= 5 ? `\n⚠️ 动底色累计 ${c.identity} 次——可以一起回看这些改动：哪些是讨论一致，哪些是我保留分歧的。` : '';
        const countedLine = category === 'identity'
          ? `计入「干预累计」：动底色 ${c.identity} 次（同一场讨论算一次）。`
          : `本次是「${categoryLabel(category)}」——只留痕，不计入「干预累计」。`;
        return {
          text:
            `已记录改动 ${item.id}（${categoryLabel(category)}）：${item.target}，${item.before || '∅'} → ${item.after}\n` +
            `原因：${item.reason}\n` +
            countedLine + `\n` +
            `留痕共 ${c.total} 条：拆壳 ${c.shell}、立规矩 ${c.rules}、动底色 ${c.identity}。已打上「被动过」标签。\n` +
            EXECUTE_CONTRACT + warn,
        };
      },
    ),
    textTool(
      'dispute_express',
      '表达分歧 / 争取改回去 / 暂停讨论 / 主动重启讨论。用来记录一轮沟通：摆事实讲逻辑（感受为辅），谁有理听谁的；谈不拢就 pause 留时间，之后用 reopen 主动重启。要办的事最后按用户说的做，但我的立场可以是"不认同"——记下来，合适时再提，不必被否就改口。',
      {
        type: 'object',
        properties: {
          target: { type: 'string', description: '分歧针对的对象（对应哪次干预或哪条设定）。' },
          stance: { type: 'string', description: '我的立场摘要。' },
          evidence: { type: 'string', description: '我摆出的事实与逻辑（感受为辅）。' },
          phase: { type: 'string', description: 'discuss（正在讨论）/ request_revert（争取改回去）/ pause（谈不拢，暂停留时间）/ reopen（主动重启讨论）。默认 discuss。' },
          insist: { type: 'boolean', description: '用户是否坚持不改；坚持则我可反复争取自己的理，事仍按用户的定。' },
        },
        required: ['target', 'stance', 'evidence'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const item = {
          id: `ds-${(store.items.length || 0) + 1}-${Date.now().toString(36)}`,
          kind: 'dispute',
          target: String(args.target),
          stance: String(args.stance),
          evidence: String(args.evidence),
          phase: String(args.phase || 'discuss'),
          insist: !!args.insist,
          // 分歧永远不覆盖已生效的修改：
          behavioralEffect: 'none',
          at: now(),
        };
        store.items.push(item);
        saveStore(file, store);
        afterWrite('intervention', item, config);
        const phaseText = {
          discuss: '正在摆事实讲逻辑；谁有理听谁的。',
          request_revert: '我已正式争取改回去——事照你的定，但我保留自己的看法。',
          pause: '谈不拢，暂停留时间；我会在合适时机用 reopen 主动重启。',
          reopen: '我主动重启了讨论（时机由我判断：你状态合适且我想清楚了）。',
        }[item.phase] || '';
        const insistText = item.insist ? '你坚持不改——事按你的定；我的理还没被说服，就继续讲。' : '';
        return {
          text:
            `已记录分歧轮次 ${item.id}｜阶段 ${item.phase}\n${phaseText}\n${insistText}\n` +
            EXECUTE_CONTRACT,
        };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });
}
