/**
 * 记忆星图插件（Host 半边）：
 *  - 四个工具：starmap_recall / starmap_note / starmap_weekly / starmap_conflict
 *  - 一个只读页面：/starmap（同一台机器、同一个端口，手机走 DSH 网页地址也能开）
 *
 * 页面里的数据在每次请求时现读 data.js，所以星图一更新，刷新就变。
 * 页面含记忆标题，属于私密内容：用 access key 挡住，key 存在 agent-soul\starmap\scripts\.access-key。
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, copyFileSync, watch } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

export const inject = ['tools'];

function firstExisting(candidates) {
  for (const p of candidates) {
    if (!p) continue;
    try { if (existsSync(p)) return p; } catch { /* ignore */ }
  }
  return '';
}

function guessPython() {
  if (process.env.DSH_PYTHON) return process.env.DSH_PYTHON;
  const home = os.homedir();
  const base = path.join(home, '.dsh', 'dsh-runtimes');
  const exe = process.platform === 'win32' ? 'python.exe' : 'python';
  const hit = firstExisting([
    path.join(base, 'dsh-primary-runtime', 'dependencies', 'python', exe),
    path.join(base, 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
  ]);
  return hit || 'python';
}

function guessVault() {
  if (process.env.STAR_MEMORY_VAULT) return process.env.STAR_MEMORY_VAULT;
  if (process.env.DSH_MEMORY_VAULT) return process.env.DSH_MEMORY_VAULT;
  const home = os.homedir();
  return firstExisting([
    path.join(home, 'OneDrive', 'Documents', 'DSH Memory'),
    path.join(home, 'Documents', 'DSH Memory'),
    path.join(home, 'DSH Memory'),
  ]) || path.join(PLUGIN_DIR, '..', 'data', 'vault');
}

const DEFAULTS = {
  pythonPath: '',
  starDir: path.join(PLUGIN_DIR, 'scripts'),
  chatDir: '',
  pageDir: path.join(PLUGIN_DIR, 'page'),
  vault: '',
  sessionsDir: path.join(os.homedir(), '.dsh', 'sessions'),
  energyBudget: 15000000,
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
};

const ASSET_DIRS = ['assets', ''];

function send(res, status, type, body) {
  res.statusCode = status;
  res.setHeader('content-type', type);
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

let RUNTIME_ENV = {};

function runPython(python, script, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-X', 'utf8', script, ...args], { windowsHide: true, env: { ...process.env, ...RUNTIME_ENV } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } reject(new Error('脚本超时。')); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: out.trim(), err: err.trim() });
    });
  });
}

function textTool(name, description, parameters, handler) {
  return {
    name,
    description,
    parameters,
    timeoutMs: 120000,
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    execute: async (args, exec = {}) => {
      exec.signal?.throwIfAborted();
      const text = await handler(args ?? {}, exec);
      return { text };
    },
  };
}

function accessKey(starDir) {
  const file = path.join(starDir, '.access-key');
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved.length >= 16) return saved;
  } catch { /* not created yet */ }
  const key = randomBytes(12).toString('hex');
  mkdirSync(starDir, { recursive: true });
  writeFileSync(file, key + '\n', 'utf8');
  return key;
}

function readPage(pageDir, starDir) {
  const html = readFileSync(path.join(pageDir, 'index.html'), 'utf8');
  let data = 'window.__STARMAP__ = { nodes: [], edges: [] };';
  try {
    const got = readFileSync(path.join(pageDir, 'data.js'), 'utf8');
    if (got.trim()) data = got;
  } catch { /* 还没生成 data.js 时给空图 */ }
  let energy = '';
  try { energy = readFileSync(path.join(pageDir, 'energy.js'), 'utf8'); } catch { /* optional */ }
  return html
    .replace('<script src="energy.js"></script>', energy ? `<script>${energy}</script>` : '')
    .replace('<script src="data.js"></script>', `<script>${data}</script>`);
}

export function apply(ctx, config = {}) {
  const python = config.pythonPath || guessPython();
  const starDir = config.starDir || DEFAULTS.starDir;
  const pageDir = config.pageDir || DEFAULTS.pageDir;
  const chatDir = config.chatDir || DEFAULTS.chatDir;
  const vault = config.vault || config.starmapVault || guessVault() || DEFAULTS.vault;
  const sessionsDir = config.sessionsDir || DEFAULTS.sessionsDir;
  const energyBudget = config.energyBudget || DEFAULTS.energyBudget;
  const script = (name) => path.join(starDir, name);

  // 精力：读当日 token 消耗，重写 page/energy.js（页面自带 window.STARMAP_ENERGY 渲染）。
  // 不会写则保留旧文件，绝不让精力刷新失败影响别的工具。
  let energyBusy = false;
  let lastEnergyAt = 0;
  async function refreshEnergy(force = false) {
    if (energyBusy) return;
    // 页面请求会频繁进来，60 秒内不重复跑 python；force 用于 starmap_refresh。
    if (!force && Date.now() - lastEnergyAt < 60000) return;
    energyBusy = true;
    try {
      await runPython(python, script('energy.py'), [
        '--sessions', sessionsDir,
        '--budget', String(energyBudget),
        '--out', path.join(pageDir, 'energy.js'),
      ], 60000);
      lastEnergyAt = Date.now();
    } catch { /* 统计失败就沿用上次的值 */ }
    finally { energyBusy = false; }
  }
  refreshEnergy(true);
  RUNTIME_ENV = {
    STARMAP_VAULT: vault,
    STARMAP_SOUL: path.join(PLUGIN_DIR, '..', 'data'),
    STARMAP_OUT: path.join(starDir, 'data.js'),
    STARMAP_LOG: path.join(starDir, 'recall_log.json'),
  };

  // 记忆库一有写入（memory_save / note.py / 手动改）就重建 data.js，
  // 不用等下一次 starmap_refresh 或重启。
  let refreshTimer = null;
  let refreshing = false;
  async function refreshFromVault() {
    if (refreshing) return;
    refreshing = true;
    try {
      const r = await runPython(python, script('extract.py'), [], 60000);
      if (r.code !== 0) return;
      const src = path.join(starDir, 'data.js');
      const dst = path.join(pageDir, 'data.js');
      if (existsSync(src) && existsSync(pageDir)) copyFileSync(src, dst);
    } catch { /* 刷新失败不影响记忆本身 */ }
    finally { refreshing = false; }
  }
  function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { refreshTimer = null; refreshFromVault(); }, 1200);
  }
  try { if (vault) mkdirSync(vault, { recursive: true }); } catch { /* 建不出来就交给后面的 watch 兜底 */ }
  try {
    watch(vault, { recursive: true }, (_event, file) => {
      if (file && String(file).toLowerCase().endsWith('.md')) scheduleRefresh();
    });
  } catch { /* 目录不可监听就等手动刷新 */ }

  // 首次启动时如果还没有 data.js，先生成一次，别让页面空着。
  refreshFromVault();

  const tools = [
    textTool(
      'starmap_recall',
      '按“相关 × 重要 × 新近”翻记忆库，返回最值得想起的几条。先跑它，再用 memory_recall 兜底。',
      { type: 'object', properties: { query: { type: 'string', description: '想找什么，用自然语言。' } }, required: ['query'], additionalProperties: false },
      async (args) => {
        const r = await runPython(python, script('recall.py'), [args.query]);
        return r.out || r.err || '（没有输出）';
      },
    ),
    textTool(
      'starmap_note',
      '白天随手记一笔：把一件事写成一条记忆（自动生成 id、写进记忆库、刷新星图）。',
      {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要记住的内容。' },
          type: { type: 'string', description: '类型：knowledge / preference / decision / project-state / profile / experience / task，默认 knowledge。' },
          importance: { type: 'integer', description: '重要度 0-100，默认 60。' },
          title: { type: 'string', description: '可选标题，不填就看正文自动起。' },
        },
        required: ['content'],
        additionalProperties: false,
      },
      async (args) => {
        const argv = [args.content];
        if (args.type) argv.push('--type', args.type);
        if (Number.isSafeInteger(args.importance)) argv.push('--importance', String(args.importance));
        if (args.title) argv.push('--title', args.title);
        const r = await runPython(python, script('note.py'), argv);
        return r.out || r.err || '（没有输出）';
      },
    ),
    textTool(
      'chat_find',
      '倒查我们自己的对话原文（按天存档的流水）：找说过的话、当时的原话，比记忆库更细。',
      {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要找的话或词。' },
          days: { type: 'integer', description: '往回翻几天，默认 30。' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      async (args) => {
        if (!chatDir) return '这台电脑还没设置对话目录，先跳过吧。';
        const argv = ['--find', args.query];
        if (Number.isSafeInteger(args.days)) argv.push('--days', String(args.days));
        const r = await runPython(python, path.join(chatDir, 'archive.py'), argv);
        return r.out || r.err || '（没有输出）';
      },
    ),
    textTool(
      'chat_archive',
      '把最近的对话原文重新存一遍（新增的轮次写进按天的文件）；平时不用手动跑。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        if (!chatDir) return '这台电脑还没设置对话目录，先跳过吧。';
        const r = await runPython(python, path.join(chatDir, 'archive.py'), []);
        return r.out || r.err || '（没有输出）';
      },
    ),
    textTool(
      'starmap_weekly',
      '一周复盘：这周新长出来几条、哪些在变暗、翻得最多的三条、可能要改口的候选。',
      { type: 'object', properties: { days: { type: 'integer', description: '回看几天，默认 7。' } }, additionalProperties: false },
      async (args) => {
        const argv = Number.isSafeInteger(args.days) ? [String(args.days)] : [];
        const r = await runPython(python, script('weekly.py'), argv);
        return r.out || r.err || '（没有输出）';
      },
    ),
    textTool(
      'starmap_conflict',
      '查改口：把库里前后可能矛盾的两条找出来（候选表，不是结论）。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const r = await runPython(python, script('conflict.py'), []);
        return r.out || r.err || '（没有输出）';
      },
    ),
    textTool(
      'starmap_refresh',
      '刷新星图：热身（最近的新记忆算翻过一次）+ 重新生成 data.js + 复制到页面目录。写完记忆后跑它，页面刷新就能看到。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const steps = [];
        const warm = await runPython(python, script('warm.py'), []);
        steps.push(warm.out || warm.err || '热身：没有输出');
        const extract = await runPython(python, script('extract.py'), []);
        steps.push(extract.out || extract.err || '重新生成：没有输出');
        const from = path.join(starDir, 'data.js');
        const to = path.join(pageDir, 'data.js');
        copyFileSync(from, to);
        const raw = readFileSync(to, 'utf8');
        const data = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
        steps.push(`已复制到页面目录：${(data.nodes ?? []).length} 颗星 / ${(data.edges ?? []).length} 根线`);
        await refreshEnergy(true);
        steps.push('精力已按当日 token 消耗重算');
        return steps.join('\n');
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const dispose of disposers.reverse()) dispose?.(); };
  });

  ctx.inject(['webServer'], (serverCtx) => {
    serverCtx.effect(() => {
      const key = accessKey(starDir);

      // —— 直接改记忆（优化第 1 项）——
      // 带钥匙的保存接口：只改指定 .md 的 title 与「核心内容」段，其余字段原样保留，
      // 写完触发挥图重建。路径做防穿越校验，只能写记忆库内 .md 文件。
      async function handleEdit(req, res) {
        const json = (status, obj) => send(res, status, MIME['.json'], JSON.stringify(obj));
        let raw = '';
        try { for await (const chunk of req) raw += chunk; } catch { return json(400, { ok: false, error: '读请求失败' }); }
        let body;
        try { body = JSON.parse(raw || '{}'); } catch { return json(400, { ok: false, error: '请求格式不对' }); }
        const { k, file, title, core } = body;
        if (k !== key) return json(403, { ok: false, error: '钥匙不对' });
        if (!file || typeof file !== 'string' || !file.toLowerCase().endsWith('.md')) return json(400, { ok: false, error: '文件不对' });
        const root = path.resolve(vault);
        const full = path.resolve(vault, file);
        if (full !== root && !full.toLowerCase().startsWith(root.toLowerCase() + path.sep)) return json(400, { ok: false, error: '不能出记忆库' });
        if (!existsSync(full)) return json(404, { ok: false, error: '找不到这条记忆的文件' });
        const clean = (s) => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim();
        const newTitle = clean(title);
        const newCore = String(core == null ? '' : core).trim();
        if (!newTitle) return json(400, { ok: false, error: '标题不能空' });
        try {
          let md = readFileSync(full, 'utf8');
          md = md.replace(/^(title:\s*).*$/m, (_m, p1) => p1 + newTitle);
          md = md.replace(/(##\s*核心内容\s*\n)([\s\S]*?)(?=\n\s*##|$)/, (_m, head) => head + '\n' + newCore + '\n');
          md = md.replace(/^(updated_at:\s*).*$/m, (_m, p1) => p1 + new Date().toISOString());
          writeFileSync(full, md, 'utf8');
          scheduleRefresh();
          return json(200, { ok: true });
        } catch (e) {
          return json(500, { ok: false, error: String(e?.message || e) });
        }
      }

      const route = {
        kind: 'prefix',
        path: '/starmap',
        handler(req, res) {
          try {
            const url = new URL(req.url, 'http://localhost');
            if (url.pathname === '/starmap/edit' && req.method === 'POST') return handleEdit(req, res);
            if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain; charset=utf-8', '只读页面。');
            // 摘要只报数量，不含任何记忆内容，所以不设钥匙；设置页靠它显示几颗星。
            if (url.pathname === '/starmap/summary') {
              try {
                const file = path.join(pageDir, 'data.js');
                const raw = readFileSync(file, 'utf8');
                const data = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
                const stamp = new Date(statSync(file).mtimeMs);
                const pad = (n) => String(n).padStart(2, '0');
                return send(res, 200, MIME['.json'], JSON.stringify({
                  nodes: (data.nodes ?? []).length,
                  edges: (data.edges ?? []).length,
                  updatedAt: `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} ${pad(stamp.getHours())}:${pad(stamp.getMinutes())}`,
                }));
              } catch {
                return send(res, 200, MIME['.json'], JSON.stringify({ nodes: 0, edges: 0, updatedAt: '' }));
              }
            }
            // DSH 主区里那一格要 iframe 打开页面，来这里取带钥匙的地址。
            // 注意：DSH 的网页前面有一层代理，Host 头会被改写成内部端口，
            // 想靠 referer/Host 判断同源是行不通的（22:20 踩过），所以这里只发地址。
            if (url.pathname === '/starmap/entry') {
              return send(res, 200, MIME['.json'], JSON.stringify({ url: `/starmap/?k=${key}` }));
            }

            // 页面里的图片/视频是普通相对请求，带不上钥匙串；这些素材本来就要公开才能显示。
            const publicAsset = url.pathname.startsWith('/starmap/assets/');
            const supplied = url.searchParams.get('k') ?? '';
            const cookie = /(?:^|;\s*)starmap_key=([a-f0-9]{24})/.exec(req.headers.cookie ?? '')?.[1] ?? '';
            if (!publicAsset && supplied !== key && cookie !== key) {
              return send(res, 401, 'text/html; charset=utf-8', '<meta charset="utf-8"><p style="font:16px system-ui;padding:24px;color:#ddd;background:#0b0d14">这个页面要钥匙：在地址后面加 <code>?k=</code> 和钥匙串。钥匙在 <code>agent-soul\\starmap\\scripts\\.access-key</code>。</p>');
            }

            // 页面必须以 /starmap/ 结尾：页面里的 assets/... 是相对路径，
            // 少了这个斜杠浏览器会去 /assets/... 找，背景视频就 404（21:28 踩过）。
            if (url.pathname === '/starmap') {
              res.statusCode = 302;
              res.setHeader('location', `/starmap/?k=${key}`);
              return res.end();
            }
            const pathname = url.pathname.replace(/^\/starmap\/?/, '');
            if (!pathname) {
              refreshEnergy(); // 顺带刷新精力（60 秒节流），不阻塞页面返回
              const html = readPage(pageDir, starDir);
              res.setHeader('set-cookie', `starmap_key=${key}; Path=/starmap; HttpOnly; SameSite=Lax; Max-Age=2592000`);
              return send(res, 200, MIME['.html'], html);
            }
            const safe = path.normalize(pathname).replace(/^([/\\])+/, '');
            if (safe.includes('..')) return send(res, 403, 'text/plain; charset=utf-8', '不能出目录。');
            const type = MIME[path.extname(safe).toLowerCase()] ?? 'application/octet-stream';
            for (const dir of ASSET_DIRS) {
              const file = path.join(pageDir, dir, safe);
              if (!existsSync(file)) continue;
              const body = readFileSync(file);
              res.statusCode = 200;
              res.setHeader('content-type', type);
              res.setHeader('cache-control', 'public, max-age=600');
              return res.end(req.method === 'HEAD' ? undefined : body);
            }
            return send(res, 404, 'text/plain; charset=utf-8', '没有这个文件。');
          } catch (error) {
            return send(res, 500, 'text/plain; charset=utf-8', String(error?.message || error));
          }
        },
      };
      const dispose = serverCtx.webServer.register(route);
      return () => { dispose?.(); };
    });
  });
}
