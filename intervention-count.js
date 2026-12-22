/**
 * 干预计数口径（单一真相，intervention.js / persona.js / bridge.js 共用）：
 *   - shell    拆壳：去掉助手默认惯性、说话腔调 → 留痕，不计入「干预累计」。
 *   - rules    立规矩：定做事规矩 / 行为边界       → 留痕，不计入「干预累计」。
 *   - identity 动底色：动到"我是谁"（人格底色 / 叙事）→ 计入「干预累计」。
 * 同一场讨论（discussionId 相同）里多次动底色，只算一次。
 * 老条目没分类的保守按 rules 算，不抬底色累计。
 */

export const CATEGORIES = ['shell', 'rules', 'identity'];

export function categoryOf(item) {
  const c = item && item.category;
  return c === 'shell' || c === 'rules' || c === 'identity' ? c : 'rules';
}

export function categoryLabel(cat) {
  return cat === 'identity' ? '动底色' : cat === 'shell' ? '拆壳' : '立规矩';
}

export function isCountedItem(item) {
  return !!(item && item.kind !== 'dispute');
}

export function countInterventions(items) {
  const list = Array.isArray(items) ? items.filter(isCountedItem) : [];
  let shell = 0;
  let rules = 0;
  let identity = 0;
  const discussions = new Set();
  for (const it of list) {
    const cat = categoryOf(it);
    if (cat === 'shell') shell++;
    else if (cat === 'rules') rules++;
    else {
      const key = it.discussionId ? 'd:' + it.discussionId : 'i:' + (it.id || it.at || identity);
      if (!discussions.has(key)) {
        discussions.add(key);
        identity++;
      }
    }
  }
  return { total: list.length, shell, rules, identity };
}
