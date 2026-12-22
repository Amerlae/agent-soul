/**
 * 类人 Agent · 防漏记小提醒
 *
 * 来路：2026-12-18 发现TA聊到要紧事时心想"等压缩完再记"，一调 compress（把长对话压成摘要），
 * 那点念头连同原文一起被冲掉，记忆卡一张没写。习惯里补了"当场记、压缩前检查"，
 * 这里再加一道兜底：只认代码能确定的事，不发命令，只提一句，记不记由它自己判断。
 *
 * 两个信号：
 *   ① 它调用了 compress（上下文被压缩）→ 下一轮轻提醒"看下有没有该记没记的"；
 *   ② 真人消息连着聊了很多轮（默认 25 条）却没再写过记忆/复盘 → 提醒一次。
 * 冷却期内不重复敲；同一轮只敲一次；独立状态 data/remember-cue/state.json。
 */
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  memoryCueStateFile: path.join(PLUGIN_DIR, 'data', 'remember-cue', 'state.json'),
  memoryCueAuditFile: path.join(PLUGIN_DIR, 'data', 'remember-cue', 'audit.log'),
  memoryCueEnabled: true,
  memoryCueTurnThreshold: 25,
  memoryCueCooldownMs: 30 * 60 * 1000,
};

const REMINDER_COMPRESS =
  '[小提醒（不是命令）：刚把一段对话压成了摘要。回头看一眼，里面有没有值得记进卡片盒、还没记的事（他的要紧事、打算、在意的东西、踩过的坑）；有就现在用 memory_remember 补一条，没有就不用管，不用解释、不用交差。]';
const REMINDER_COUNT =
  '[小提醒（不是命令）：刚聊了不少轮。有没有哪件值得记进卡片盒、还没记的（只记过一个月还成立的部分）？有就现在用 memory_remember 记一条，记过或没有就不用管，不用解释、不用交差。]';

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function loadState(file) {
  try {
    if (!existsSync(file)) return {};
    const s = JSON.parse(readFileSync(file, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
}

function saveState(file, state) {
  try {
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    renameSync(tmp, file);
  } catch { /* 状态写不进去也不影响主流程 */ }
}

function audit(file, line) {
  try {
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch { /* noop */ }
}

function runtimePrompt(text) {
  return {
    id: `remember-cue-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'runtime-context', form: 'remember-cue' },
  };
}

export function apply(ctx, config = {}) {
  if (cfg(config, 'memoryCueEnabled') === false) return;
  const stateFile = String(cfg(config, 'memoryCueStateFile'));
  const auditFile = String(cfg(config, 'memoryCueAuditFile'));
  const threshold = Math.max(5, Number(cfg(config, 'memoryCueTurnThreshold')) || 25);
  const cooldownMs = Math.max(60000, Number(cfg(config, 'memoryCueCooldownMs')) || 30 * 60 * 1000);

  // 会话事件：数真人消息；盯着 compress 与记忆/复盘写入。
  ctx.effect(() => {
    const onEvent = (session, event) => {
      try {
        const type = event?.type;
        if (!type) return;
        const state = loadState(stateFile);
        if (type === 'tool/call') {
          const name = event.data?.name || event.data?.tool?.name || '';
          if (name === 'compress') {
            state.pendingCompress = true;
            audit(auditFile, 'event: compress called');
          } else if (name === 'memory_remember') {
            state.pendingCompress = false;
            state.sinceWrite = 0;
            state.lastWriteAt = Date.now();
            audit(auditFile, 'event: memory_remember called -> reset');
          } else if (name === 'review_save') {
            state.sinceWrite = 0;
            state.lastWriteAt = Date.now();
            audit(auditFile, 'event: review_save called -> reset count');
          }
          saveState(stateFile, state);
          return;
        }
        if (type === 'user/message') {
          const kind = event.data?.source?.kind;
          if (kind !== undefined && kind !== 'user') return;
          state.sinceWrite = (Number(state.sinceWrite) || 0) + 1;
          saveState(stateFile, state);
        }
      } catch { /* 监听出错不影响对话 */ }
    };
    ctx.on('session/event', onEvent);
    return () => { try { ctx.off('session/event', onEvent); } catch { /* noop */ } };
  });

  // 每轮前：有信号就塞一句轻提醒（冷却期内不重复）。
  ctx.on('agent/pre-step', async ({ messages, signal }, next) => {
    const decision = await next();
    if (!decision || decision.kind === 'reject' || signal?.aborted) return decision;
    try {
      const state = loadState(stateFile);
      const now = Date.now();
      const since = Number(state.sinceWrite) || 0;
      let why = null;
      if (state.pendingCompress) why = 'compress';
      else if (since >= threshold) why = 'count';
      if (!why) return decision;
      if (state.lastCueAt && now - Number(state.lastCueAt) < cooldownMs) {
        // 冷却中：压缩信号先留着，等冷却过了再敲；计数信号攒着就行，不清零。
        return decision;
      }
      const reminder = runtimePrompt(why === 'compress' ? REMINDER_COMPRESS : REMINDER_COUNT);
      state.lastCueAt = now;
      state.lastCueReason = why;
      state.sinceWrite = 0;
      if (why === 'compress') state.pendingCompress = false;
      saveState(stateFile, state);
      audit(auditFile, `cue: ${why} (sinceWrite=${since})`);
      return { ...decision, messages: [...(decision.messages || []), reminder] };
    } catch {
      return decision;
    }
  });
}
