/**
 * 类人 Agent · 记忆目录（每轮自动联想 · 路 3，2026-12-18 用户拍板）
 *
 * 来路：记忆卡原来要么等TA自己想起来调 memory_recall 去翻，要么只由
 * agent-soul:memory 段每轮摆 6 条被截到 90 字、没有 id 的正文，卡多了会漏。
 * 用户选路 3：不写字面匹配、也不接向量接口，每轮把卡片盒的「id + 主体 + 标题」
 * 列成一份小目录摆在TA眼前，由他自己按语义判断哪条跟眼下有关，需要全文
 * 再用 memory_recall 查那个 id。语义交给模型，比字面/向量准，也不多调一次模型。
 *
 * 只读不写：不碰任何数据文件、不改分数、不算“用过”，也不改TA的语气。
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  memoryCatalogEnabled: true,
  memoryCatalogFile: path.join(PLUGIN_DIR, 'data', 'memory', 'index.json'),
  memoryCatalogOrder: 21, // 紧跟 agent-soul:memory（order 20）
  memoryCatalogMax: 60, // 以后卡多了只列前 N 张，免得目录太长
  memoryCatalogTitleChars: 40, // 跟星图标题一致：正文前 40 字
};

const WHO_LABEL = { user: '用户', me: 'TA', us: '彼此' };

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

/**
 * 生成目录文本。导出给测试用；items 就是 index.json 里的 items 数组。
 * 返回 '' 表示没有可列的卡（调用方据此整段不显示）。
 */
export function buildCatalog(items, opts = {}) {
  const max = Math.max(1, Number(opts.max) || DEFAULT_CONFIG.memoryCatalogMax);
  const titleChars = Math.max(8, Number(opts.titleChars) || DEFAULT_CONFIG.memoryCatalogTitleChars);
  const list = (Array.isArray(items) ? items : []).filter((it) => it && it.id && String(it.content || '').trim());
  if (!list.length) return '';
  // 清楚的排前面；同分按 id 稳定排序。
  const sorted = [...list].sort(
    (a, b) => (Number(b.score) || 0) - (Number(a.score) || 0) || String(a.id).localeCompare(String(b.id)),
  );
  const shown = sorted.slice(0, max);
  const lines = shown.map((it) => {
    const title = String(it.content)
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, titleChars);
    return `- [${WHO_LABEL[it.who] || '用户'}] ${it.id}｜${title}`;
  });
  const more = list.length > shown.length ? `；这里只列了前 ${shown.length} 张` : '';
  const head = `【记忆目录】卡片盒里现在有 ${list.length} 张（这里只是目录，不是正文${more}）。回话前先扫一眼：哪条可能跟眼下这句话或他提到的事有关，就自己用 memory_recall 查它的 id（query 直接传 id）翻全文；有关的才翻，不相关的别管，也不用特意说“我查了记忆”。`;
  return `${head}\n${lines.join('\n')}`;
}

export function apply(ctx, config = {}) {
  if (cfg(config, 'memoryCatalogEnabled') === false) return;
  if (!ctx?.systemPrompt) return;
  const file = String(cfg(config, 'memoryCatalogFile'));
  const order = Number(cfg(config, 'memoryCatalogOrder'));
  const max = Number(cfg(config, 'memoryCatalogMax'));
  const titleChars = Number(cfg(config, 'memoryCatalogTitleChars'));

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'agent-soul:memory-catalog',
    order: Number.isFinite(order) ? order : DEFAULT_CONFIG.memoryCatalogOrder,
    text: () => {
      try {
        if (!existsSync(file)) return '';
        const store = JSON.parse(readFileSync(file, 'utf8'));
        return buildCatalog(store?.items, { max, titleChars });
      } catch {
        return '';
      }
    },
  }));
}
