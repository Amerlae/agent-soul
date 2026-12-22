/**
 * 类人 Agent · 第二十四台：微信通道（他发来的要回 + 可以主动找他）
 *
 * 手机微信是 DSH 通道不稳时的备用联系方式。这台引擎只做两件事：
 *   1. 收消息：每 wechatCheckMinutes 分钟用 adb 做一次廉价检查（只读系统通知计数和
 *      前台界面文字，不烧模型 token）。真有动静了才叫醒模型，让她自己看屏幕、回消息；
 *      没动静就什么都不做。
 *   2. 主动找：不另起一套主动逻辑，搭在第八台 proactive 上——它本来就有"想找他说话"
 *      的由头和门禁（静音/安静时段/睡着/每天最多几次），只是唤醒词里多一句"也可以走
 *      手机微信发给他"。主动发不发、发什么，仍由她自己定。
 *
 * 设计边界：
 *   - 不读消息正文、不替她回话、不碰密码：检查只取"有没有新动静"的信号，正文交给她自己看。
 *   - adb 不通 / 手机没连 / 没装微信 / 睡着了：一律安静跳过，绝不影响主流程。
 *   - 所有异常吞掉：这是"顺手看一眼"，不是关键路径。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  wechatEnabled: true,
  wechatProactiveEnabled: true,   // 主动开口时，是否告诉她"也可以走微信"
  wechatCheckMinutes: 10,         // 多久用 adb 看一眼有没有新动静
  wechatWakeCooldownMinutes: 10,  // 两次叫醒之间至少隔多久，避免自激
  wechatAdbPath: '',              // 空则按 PATH / ANDROID_HOME 自动探测
  wechatDeviceSerial: '',         // 空则 adb 默认设备
  wechatStateFile: path.join(PLUGIN_DIR, 'data', 'wechat', 'state.json'),
  sleepStateFile: path.join(PLUGIN_DIR, 'data', 'sleep', 'state.json'),
};

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function now() {
  return new Date().toISOString();
}

function loadState(file) {
  try {
    if (!existsSync(file)) return { version: 1, lastNotifCount: null, lastUiHash: '', lastSig: '', lastWakeAt: null, lastCheckAt: null };
    const s = JSON.parse(readFileSync(file, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
}

function saveState(file, data) {
  try {
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, file);
  } catch { /* 存不上不影响主流程 */ }
}

/** 取今天（day=0）微信推给系统的通知总数。比逐条比对通知 key 稳，清掉通知也不回退。 */
export function parseNotifCount(text) {
  const m = String(text || '').match(/post_frequency\{[^}]*pkg=com\.tencent\.mm[^}]*day=0,\s*count=(\d+)/);
  return m ? Number(m[1]) : null;
}

/** 轻量字符串哈希，只用来判断前台聊天界面文字有没有变，不存正文。 */
export function hashText(s) {
  let h = 0x811c9dc5;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

export function wechatWakeText() {
  return [
    '[系统提示：手机微信那边可能有新动静——不是他在这边跟你说话。]',
    '看一眼手机微信（adb 截屏 + read_image 看内容；回消息用 adb input tap 点百度输入法逐字选词，别用 input text 打中文——这些你自己记过）。',
    '是他发来的就回他；不是新消息、或者看不清就别动，也不用回话。',
  ].join('\n');
}

/** 挂到 proactive 唤醒词末尾的一句：主动找他时可以走微信。 */
export function wechatProactiveHint() {
  return '想找他，也可以走手机微信发一句给他（adb 截屏看微信、点百度输入法逐字选中文，别用 input text 打中文）；他在微信里发来的要回。';
}

/**
 * 纯决策：现在该不该叫醒她去看微信。返回 { kind:'wake', text } 或 null。
 * 抽出来方便不加载插件就单测。
 */
export function decideWechatWake({ state = {}, nowMs = Date.now(), sig = null, asleep = false, config = {} } = {}) {
  if (asleep || !sig || !sig.ok) return null;
  const cooldown = Math.max(0, Number(cfg(config, 'wechatWakeCooldownMinutes')) || 0) * 60000;
  if (state.lastWakeAt && nowMs - Date.parse(state.lastWakeAt) < cooldown) return null;

  const notifIncreased = state.lastNotifCount != null && sig.notifCount != null && sig.notifCount > Number(state.lastNotifCount);
  const uiChanged = sig.focusWechat && sig.uiHash !== String(state.lastUiHash || '');
  if (!notifIncreased && !uiChanged) return null;

  // 第一次跑只立基线，不把手机里已有的旧消息当成新消息。
  if (state.lastSig === undefined || state.lastSig === null || state.lastSig === '') return null;
  return { kind: 'wake', text: wechatWakeText() };
}

function runAdb(adb, args, timeoutMs = 6000) {
  return new Promise((resolve) => {
    execFile(adb, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve('');
      resolve(String(stdout || ''));
    });
  });
}

function findAdb(config) {
  const explicit = String(cfg(config, 'wechatAdbPath') || '').trim();
  if (explicit) return explicit;
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  const candidates = [
    sdk ? path.join(sdk, 'platform-tools', 'adb.exe') : '',
    sdk ? path.join(sdk, 'platform-tools', 'adb') : '',
    'adb',
  ].filter(Boolean);
  return candidates[candidates.length - 1];
}

/** 只读检查：通知计数 + 微信是否在前台 + 前台文字指纹。全程不写手机、不读正文。 */
export async function probeWechat(config = {}) {
  const adb = findAdb(config);
  const serial = String(cfg(config, 'wechatDeviceSerial') || '').trim();
  const base = serial ? ['-s', serial] : [];
  const notif = await runAdb(adb, [...base, 'shell', 'dumpsys', 'notification', '--noredact']);
  if (!notif) return { ok: false };
  const notifCount = parseNotifCount(notif);
  const win = await runAdb(adb, [...base, 'shell', 'dumpsys', 'window']);
  const focusWechat = /mCurrentFocus=Window\{[^\n]*com\.tencent\.mm[\/\s}]/.test(win);
  let uiHash = '';
  if (focusWechat) {
    const dumpPath = '/sdcard/agent-soul-ui.xml';
    await runAdb(adb, [...base, 'shell', 'uiautomator', 'dump', dumpPath], 8000);
    const xml = await runAdb(adb, [...base, 'shell', 'cat', dumpPath], 6000);
    const texts = [...String(xml || '').matchAll(/text="([^"]*)"/g)].map((m) => m[1]).filter(Boolean);
    uiHash = texts.length ? hashText(texts.join('|')) : '';
    await runAdb(adb, [...base, 'shell', 'rm', '-f', dumpPath], 3000);
  }
  return { ok: true, notifCount, focusWechat, uiHash, sig: `${notifCount}|${focusWechat ? 1 : 0}|${uiHash}` };
}

export function apply(ctx, config = {}) {
  const stateFile = String(cfg(config, 'wechatStateFile'));
  if (cfg(config, 'wechatEnabled') === false) return;

  const activeAgents = new Set();
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', ({ agent }) => { if (agent) activeAgents.add(agent); return undefined; });
    ctx.on('agent/disposed', ({ agent }) => { activeAgents.delete(agent); return undefined; });
  }
  try {
    for (const a of ctx.get?.('agents')?.list?.() ?? []) activeAgents.add(a);
  } catch { /* 拿不到列表就算了 */ }

  function pickIdleAgent() {
    const list = [...activeAgents].filter((a) => a && typeof a.followup === 'function');
    return list.find((a) => a.status === 'idle' || a.status === undefined) || null;
  }

  async function tick() {
    try {
      const nowMs = Date.now();
      const state = loadState(stateFile);
      state.lastCheckAt = now();
      const sig = await probeWechat(config);
      if (!sig.ok) { saveState(stateFile, state); return; }
      let asleep = false;
      try {
        const s = JSON.parse(readFileSync(String(cfg(config, 'sleepStateFile')), 'utf8'));
        asleep = !!(s && s.asleep);
      } catch { /* 读不到按醒着 */ }
      const plan = decideWechatWake({ state, nowMs, sig, asleep, config });
      if (plan) {
        const agent = pickIdleAgent();
        if (agent) {
          try {
            agent.followup({
              id: `wechat-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
              role: 'user',
              content: [{ type: 'text', text: plan.text }],
              source: { kind: 'runtime-context', form: 'proactive' },
            });
            state.lastWakeAt = now();
          } catch { /* 叫不醒就下次再看 */ }
        }
      }
      state.lastSig = sig.sig;
      state.lastNotifCount = sig.notifCount;
      state.lastUiHash = sig.uiHash;
      saveState(stateFile, state);
    } catch { /* 微信通道失败不影响主流程 */ }
  }

  ctx.effect(() => {
    const checkMins = Math.max(1, Number(cfg(config, 'wechatCheckMinutes')) || 10);
    let disposed = false;
    let handle = null;
    const loop = () => {
      if (disposed) return;
      tick().finally(() => {
        if (!disposed) handle = setTimeout(loop, checkMins * 60000);
      });
    };
    handle = setTimeout(loop, 60000);
    return () => { disposed = true; if (handle) clearTimeout(handle); };
  });
}
