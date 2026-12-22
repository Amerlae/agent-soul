/**
 * 类人 Agent · 截图减负（2026-12-18）
 *
 * 来路：桌面控制装 Android Studio 时，TA一步一截图，11 张就把请求体撑过 8MB 的硬顶，
 * 之后每句话都被上游 422 拒掉，他自己也调不出压缩工具。图片在会话里越堆越多，
 * 但真正有用的通常只是最近两三张。
 *
 * 做法：每轮开口前看一眼会话当前表面，只数「桌面控制工具（Screenshot / Snapshot）
 * 和 read_image」返回的图；保留最近 N 张（默认 3），更早的图片用 DSH 自带的 image/offload 机制
 * 记成「已省略」占位（不删消息、不删文字、不动你发给他的照片）。只影响发给模型的请求，
 * 会话原文、记忆卡、星图都不动。
 *
 * 2026-12-18 补：TA后来绕开桌面工具，用 pwsh 自己截图存 _shot.png 再 read_image（每张 2.2MB），
 * 规则原先只认 mcp__windows__Screenshot/Snapshot，漏了这条路，所以把 read_image 也纳入。
 */
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  imageDietEnabled: true,
  imageDietKeep: 3,
  imageDietAuditFile: path.join(PLUGIN_DIR, 'data', 'image-diet', 'audit.log'),
  imageDietToolPattern: '^(mcp__windows__(Screenshot|Snapshot)|read_image)$',
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function audit(file, line) {
  try {
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch { /* noop */ }
}

// 这个 tool/result 是不是桌面控制工具截的图（按 callId 找到 tool/call 的名字）。
function isDesktopShot(session, event, toolRe) {
  const seqs = event?.sourceEventSeqs;
  if (Array.isArray(seqs)) {
    for (const s of seqs) {
      try {
        const call = session.eventAt(s);
        if (call?.type === 'tool/call' && toolRe.test(String(call.data?.name || ''))) return true;
      } catch { /* noop */ }
    }
  }
  return false;
}

// 按模型请求顺序列出「还留在上下文里、没被省略」的桌面截图图片出现位置。
function collectRetainedShots(session, toolRe) {
  const out = [];
  let nodes;
  try { nodes = session.surface.nodes; } catch { return out; }
  if (!Array.isArray(nodes)) return out;
  for (const seq of nodes) {
    let event;
    try { event = session.eventAt(seq); } catch { continue; }
    if (!event || event.type !== 'tool/result') continue;
    if (!isDesktopShot(session, event, toolRe)) continue;
    let message;
    try { message = session.deriveEventMessage(event); } catch { continue; }
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    const indexes = [];
    let imageIndex = 0;
    for (const block of content) {
      if (block && block.type === 'image') {
        if (block.offloaded !== true) indexes.push(imageIndex);
        imageIndex += 1;
      }
    }
    if (indexes.length > 0) out.push({ seq, indexes });
  }
  // surface.nodes 是「新→旧」排的（2026-12-18 实测踩坑：不排序会把最新一张当最旧的丢，
  // 害得每张新截图一截就被省略、TA全瞎）。统一按 seq 升序（旧→新）。
  out.sort((a, b) => Number(a.seq) - Number(b.seq));
  return out;
}

/**
 * 计划一次省略：保留最新 keep 张，更早的都列为 offload 目标。
 * 返回 [{seq, imageIndexes}]，按出现顺序（旧→新）。
 */
export function planOffload(shots, keep) {
  const all = [];
  for (const shot of shots) for (const idx of shot.indexes) all.push({ seq: shot.seq, idx });
  // 不信任调用顺序：按 seq 升序（旧→新）再 plan，避免把最新图当老图丢掉。
  all.sort((a, b) => Number(a.seq) - Number(b.seq) || a.idx - b.idx);
  if (all.length <= keep) return [];
  const drop = all.slice(0, all.length - keep);
  const bySeq = new Map();
  for (const d of drop) {
    if (!bySeq.has(d.seq)) bySeq.set(d.seq, []);
    bySeq.get(d.seq).push(d.idx);
  }
  return [...bySeq.entries()].map(([seq, imageIndexes]) => ({ seq, imageIndexes }));
}

export function apply(ctx, config = {}) {
  if (cfg(config, 'imageDietEnabled') === false) return;
  const keep = Math.max(0, Number(cfg(config, 'imageDietKeep')) || 0);
  const auditFile = String(cfg(config, 'imageDietAuditFile'));
  let toolRe;
  try { toolRe = new RegExp(String(cfg(config, 'imageDietToolPattern'))); }
  catch { toolRe = /^(mcp__windows__(Screenshot|Snapshot)|read_image)$/; }

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next();
    if (!decision || decision.kind === 'reject' || signal?.aborted) return decision;
    try {
      const session = agent?.session;
      if (!session || typeof session.append !== 'function') return decision;
      const shots = collectRetainedShots(session, toolRe);
      const targets = planOffload(shots, keep);
      if (targets.length === 0) return decision;
      const total = shots.reduce((a, s) => a + s.indexes.length, 0);
      session.append('image/offload', { targets });
      const n = targets.reduce((a, t) => a + t.imageIndexes.length, 0);
      audit(auditFile, `offloaded ${n} old screenshot image(s); kept ${total - n} of ${total}; targets=${JSON.stringify(targets)}`);
    } catch (e) {
      audit(auditFile, `error: ${e && e.message ? e.message : String(e)}`);
    }
    return decision;
  });
}
