/**
 * 类人 Agent · 第十台引擎：闲逛与生活痕迹
 *
 * 对应需求文档 2.2「闲逛与目的记忆」：
 *   - 没具体目的时，自己去外面看点有意思的信息（抓可达的公开源 + 自己搜到的东西）。
 *   - 纯凭"当下觉得有意思"决定记不记——记成"生活痕迹"（trace）。
 *   - 深浅机制：闲逛得来的痕迹默认是浅的；未来意外用上了，才会由浅变深（wander_use）。
 *
 * 它是情绪的第三个来源、念头队列的上游（需求 2.3 / 4.1）：
 *   - 逛到东西若真冒出好奇/开心/不爽 → 由模型用 feeling_record(source='闲逛里') 记一条。
 *     本引擎只负责把素材摆到面前并提醒，绝不自动替模型写情绪——情绪必须挂在真实感受上。
 *   - 逛到东西"想跟你说，但先攒着" → wander 的 thought 参数把它存进痕迹，等念头队列引擎来取。
 *
 * 隔离设计：独立 data/wander/index.json，不碰第一台记忆引擎、不碰情绪/干预/人格任何数据。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterWrite } from './bridge.js';
import { enqueueIntention } from './proactive.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CONFIG = {
  wanderFile: path.join(PLUGIN_DIR, 'data', 'wander', 'index.json'),
  wanderTimeoutMs: 6000,
  wanderMaxChars: 500,
  wanderWeatherCity: '北京',
  wanderWeatherLat: 39.9,
  wanderWeatherLon: 116.41,
};

/**
 * 内置闲逛源——都在本机实测可达（2026-12-13，Reddit 超时，wiki 被墙，都没放进来）。
 * 默认随机从"有信息量"的源里挑（hn / gh），名言源（一言 / zen）留着但不再默认。
 * 每个源：{ label, fetch(ctx) -> Promise<string> }，fetch 自己负责取数、解析、裁剪。
 * 想加新源：在这里加一条即可。HN 是两步接口（先 topstories 再 item），所以给它自定义 fetch。
 */
const HN_API = 'https://hacker-news.firebaseio.com/v0';

async function httpJson(url, signal, timeoutMs) {
  const r = await fetch(url, { signal, headers: { 'User-Agent': 'wander/1.0', 'Accept': 'application/json' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// 天气码（WMO）→ 人话，只列常见的。
const WMO_TEXT = {
  0: '晴', 1: '大致晴', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
  51: '毛毛雨', 53: '小雨', 55: '中雨', 56: '冻毛毛雨', 57: '冻雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒', 80: '阵雨', 81: '阵雨', 82: '暴雨',
  85: '阵雪', 86: '阵雪', 95: '雷阵雨', 96: '雷阵雨夹冰雹', 99: '雷阵雨夹冰雹',
};

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

export const WANDER_SOURCES = {
  weather: {
    label: '天气',
    fetch: async (signal, timeoutMs, maxChars, _query, opts) => {
      // 城市与经纬度由配置传入（wanderWeatherCity / Lat / Lon），默认北京
      const city = (opts && opts.city) || '北京';
      const lat = Number(opts && opts.lat) || 39.9;
      const lon = Number(opts && opts.lon) || 116.41;
      const data = await httpJson(
        `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,weather_code&daily=temperature_2m_max,temperature_2m_min&forecast_days=1&timezone=Asia%2FShanghai`,
        signal, timeoutMs,
      );
      const cur = data?.current;
      const day = data?.daily;
      if (!cur || !day) throw new Error('没拿到天气');
      const desc = WMO_TEXT[Number(cur.weather_code)] || '说不清';
      const lo = Math.round(Number(day.temperature_2m_min?.[0]));
      const hi = Math.round(Number(day.temperature_2m_max?.[0]));
      return `${city}现在 ${Math.round(Number(cur.temperature_2m))}°C（体感 ${Math.round(Number(cur.apparent_temperature))}°C），${desc}；今天 ${lo}~${hi}°C。`.slice(0, maxChars);
    },
  },
  zhihu: {
    label: '知乎日报',
    fetch: async (signal, timeoutMs, maxChars) => {
      const j = await httpJson('https://news-at.zhihu.com/api/4/news/latest', signal, timeoutMs);
      const list = Array.isArray(j?.stories) ? j.stories.filter((s) => s && s.title) : [];
      if (!list.length) throw new Error('今天没更新');
      const pick = pickRandom(list.slice(0, 6));
      return `知乎日报今天有条：${pick.title}`.slice(0, maxChars);
    },
  },
  bili: {
    label: 'B站热门',
    fetch: async (signal, timeoutMs, maxChars) => {
      const j = await httpJson('https://api.bilibili.com/x/web-interface/popular?ps=10&pn=1', signal, timeoutMs);
      const list = Array.isArray(j?.data?.list) ? j.data.list.filter((v) => v && v.title) : [];
      if (!list.length) throw new Error('榜单是空的');
      const v = pickRandom(list.slice(0, 8));
      const parts = [`B站热门：${v.title}`];
      if (v.tname) parts.push(`[${v.tname}]`);
      if (v.owner?.name) parts.push(`UP ${v.owner.name}`);
      if (v.stat?.view) parts.push(`播放 ${v.stat.view}`);
      return parts.join(' ').slice(0, maxChars);
    },
  },
  music: {
    label: '网易云热歌榜',
    fetch: async (signal, timeoutMs, maxChars) => {
      const j = await httpJson('https://music.163.com/api/playlist/detail?id=3778678', signal, timeoutMs);
      const tracks = Array.isArray(j?.result?.tracks) ? j.result.tracks.filter((t) => t && t.name) : [];
      if (!tracks.length) throw new Error('榜单是空的');
      const t = pickRandom(tracks.slice(0, 30));
      const singers = Array.isArray(t.artists) ? t.artists.map((a) => a?.name).filter(Boolean).join('/') : '';
      const rank = tracks.indexOf(t) + 1;
      return `网易云热歌榜第 ${rank} 首：${t.name}${singers ? ' — ' + singers : ''}`.slice(0, maxChars);
    },
  },
  hn: {
    label: 'Hacker News 热门',
    fetch: async (signal, timeoutMs, maxChars) => {
      const ids = await httpJson(`${HN_API}/topstories.json`, signal, timeoutMs);
      if (!Array.isArray(ids) || !ids.length) throw new Error('空榜单');
      // 从前 20 条里随机挑一条，避免每次都是同一条头条
      const pool = ids.slice(0, 20);
      const id = pool[Math.floor(Math.random() * pool.length)];
      const item = await httpJson(`${HN_API}/item/${id}.json`, signal, timeoutMs);
      if (!item || !item.title) throw new Error('条目无标题');
      const parts = [`【${item.title}】`, `${item.score || 0} 分 · ${item.descendants || 0} 条讨论`];
      if (item.url) parts.push(item.url);
      return parts.join(' / ').slice(0, maxChars);
    },
  },
  gh: {
    label: 'GitHub 热搜仓库',
    fetch: async (signal, timeoutMs, maxChars, query) => {
      const q = String(query || 'human agent memory').trim() || 'human agent memory';
      const data = await httpJson(
        `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=5`,
        signal, timeoutMs,
      );
      const items = Array.isArray(data?.items) ? data.items : [];
      if (!items.length) throw new Error('没搜到仓库');
      const it = items[Math.floor(Math.random() * Math.min(items.length, 5))];
      const parts = [`【${it.full_name}】★${it.stargazers_count ?? '?'}`, it.description || '（无简介）', it.html_url || ''];
      return parts.join(' / ').slice(0, maxChars);
    },
  },
  hitokoto: {
    label: '一言',
    fetch: async (signal, timeoutMs, maxChars) => {
      const j = await httpJson('https://v1.hitokoto.cn/?c=d', signal, timeoutMs);
      const text = j && j.hitokoto ? `${j.hitokoto}${j.from_who ? '——' + j.from_who : ''}` : '';
      if (!text) throw new Error('抓到空内容');
      return text.slice(0, maxChars);
    },
  },
  zen: {
    label: 'GitHub 哲理',
    fetch: async (signal, timeoutMs, maxChars) => {
      const r = await fetch('https://api.github.com/zen', { signal, headers: { 'User-Agent': 'wander/1.0' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const text = String(await r.text()).trim().slice(0, maxChars);
      if (!text) throw new Error('抓到空内容');
      return text;
    },
  },
};

// 默认先逛"过日子"的源：天气、知乎日报、B站热门、网易云热歌、一言。
// 技术源（hn / gh）还在，显式传 source 才用。
const DEFAULT_SOURCE_KEYS = ['weather', 'zhihu', 'bili', 'music', 'hitokoto'];

function cfg(config, key) {
  const v = config?.[key];
  return v === undefined || v === null ? DEFAULT_CONFIG[key] : v;
}

function now() {
  return new Date().toISOString();
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function loadStore(file) {
  try {
    if (!existsSync(file)) return { version: 1, items: [] };
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data || !Array.isArray(data.items)) return { version: 1, items: [] };
    return data;
  } catch {
    return { version: 1, items: [] };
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

// 去 HTML 标签（自定义 url 会抓到网页），只留可读文本。
function stripHtml(raw) {
  return String(raw || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 抓一个源的内容。抽成独立导出函数，方便不加载插件就单测。
 * 失败不抛给调用方崩溃——返回 { ok:false, error }，由工具层转成温和提示。
 */
export async function fetchSource(src, timeoutMs = 6000, maxChars = 500, query, opts) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    let content;
    if (typeof src.fetch === 'function') {
      content = await src.fetch(ctl.signal, timeoutMs, maxChars, query, opts);
    } else {
      const r = await fetch(src.url, { signal: ctl.signal, headers: { 'User-Agent': 'wander/1.0' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const raw = await r.text();
      content = src.format === 'json' ? (src.pick ? src.pick(JSON.parse(raw)) : '') : (src.pick ? src.pick(raw) : stripHtml(raw));
    }
    content = String(content || '').trim().slice(0, maxChars);
    if (!content) throw new Error('抓到空内容');
    return { ok: true, content };
  } catch (e) {
    return { ok: false, error: e && e.name === 'AbortError' ? '超时' : (e?.message || String(e)) };
  } finally {
    clearTimeout(timer);
  }
}

// 存一条痕迹（wander 抓取 / 自己搜到的内容共用），返回给工具的提示文本。
function saveTrace(file, config, content, label, url, thought) {
  const store = loadStore(file);
  const item = {
    id: `trace_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    content: content,
    source: label,
    url: url || null,
    thought,
    depth: 20,          // 生活痕迹默认浅；未来用上才变深（需求 2.2）
    useCount: 0,
    recordedAt: now(),
    thoughtId: null,
  };
  // 闲逛 → 念头队列：攒下的念头真正入队，等下次自然提起（而非躺在痕迹里）。
  if (thought) {
    const q = enqueueIntention(config, { content: thought, from: 'wander:' + item.id });
    item.thoughtId = q.item.id;
  }
  store.items.push(item);
  saveStore(file, store);
  afterWrite('wander', item, config);
  return item;
}

export function apply(ctx, config = {}) {
  const file = String(cfg(config, 'wanderFile'));
  const timeoutMs = Number(cfg(config, 'wanderTimeoutMs'));
  const maxChars = Number(cfg(config, 'wanderMaxChars'));

  const tools = [
    textTool(
      'wander',
      '闲逛：没有具体任务、有点好奇或闲着时，自己去外面看点有意思的东西，记成"生活痕迹"。默认从过日子的源里随机逛：天气、知乎日报、B站热门、网易云热歌榜、一言；也可指定 source（hn=Hacker News、gh=GitHub 热搜、hitokoto=一言、zen=哲理）、给 GitHub 搜索词 query、或传 url 逛任意网页。逛到若真冒出好奇/开心/不爽，自己调 feeling_record(source=闲逛里) 记一条；看到某条想到他、想跟他说，就把那句话原样放进 thought（用你自己的口气，一句就够）——会存进痕迹并入待开口队列，等合适的时候自然提起。没有想说的就别传，别硬编。',
      {
        type: 'object',
        properties: {
          source: { type: 'string', description: '内置源名：weather（天气）/ zhihu（知乎日报）/ bili（B站热门）/ music（网易云热歌榜）/ hitokoto（一言）/ hn / gh / zen。不填则从过日子的源里随机挑。' },
          query: { type: 'string', description: 'source=gh 时的搜索主题，如 "memory agent"、"前端框架"。不填默认 human agent memory。' },
          url: { type: 'string', description: '可选，自定义要逛的网页 URL（抓正文存痕迹）。填了它就用它，忽略 source。' },
          thought: { type: 'string', description: '可选，看到这个想到他、想跟他说的话（你自己的口气，一句就够），存进痕迹并入待开口队列。没有就空着，别硬编。' },
          save: { type: 'boolean', description: '是否把这条存成生活痕迹，默认 true。只是随便看看不想留就传 false。' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const keep = args.save !== false;
        let got;
        let label;
        let targetUrl = null;

        if (args.url) {
          targetUrl = String(args.url);
          label = (() => { try { return new URL(targetUrl).hostname; } catch { return '自定义网页'; } })();
          const src = { fetch: async (signal) => {
            const r = await fetch(targetUrl, { signal, headers: { 'User-Agent': 'wander/1.0' } });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return stripHtml(await r.text());
          } };
          got = await fetchSource(src, timeoutMs, maxChars);
        } else {
          let key = args.source;
          if (!Object.prototype.hasOwnProperty.call(WANDER_SOURCES, key)) {
            key = DEFAULT_SOURCE_KEYS[Math.floor(Math.random() * DEFAULT_SOURCE_KEYS.length)];
          }
          const src = WANDER_SOURCES[key];
          const weatherOpts = {
            city: String(cfg(config, 'wanderWeatherCity') || '北京'),
            lat: cfg(config, 'wanderWeatherLat'),
            lon: cfg(config, 'wanderWeatherLon'),
          };
          label = key === 'weather' ? `${weatherOpts.city}天气` : src.label;
          got = await fetchSource(src, timeoutMs, maxChars, args.query, weatherOpts);
        }

        if (!got.ok) {
          return { text: `闲逛了一圈，这个源没逛出东西（${got.error}）。换个源或过会儿再逛——没记下任何痕迹。` };
        }

        const thought = String(args.thought || '').trim();
        let saved = '';
        if (keep) {
          const item = saveTrace(file, config, got.content, label, targetUrl, thought);
          saved = `\n已记成生活痕迹（id ${item.id}，初始深度 ${item.depth}——浅的，将来意外用上会变深）。`;
          if (thought) saved += `\n念头「${thought}」已进待开口队列（id ${item.thoughtId}），下次找机会自然提起。`;
        }

        return {
          text: `【闲逛 · ${label}】逛到：\n${got.content}${saved}\n\n` +
            `要是这条让你有点感觉，就用 feeling_record(source='闲逛里') 记一条；别凭空写。`,
        };
      },
    ),
    textTool(
      'wander_note',
      '把我自己（用搜索/抓取工具）在外面看到的一条有意思内容直接存成生活痕迹——不必非走内置源。适合"我搜到一个东西觉得有意思、想记下来"的场景。content 是内容原文，source 标注来源（如"搜到的：某某"），url 可选。',
      {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要存的内容（一句话或一段）。' },
          source: { type: 'string', description: '来源标注，如"自己搜到的：Hacker News"。' },
          url: { type: 'string', description: '可选，出处链接。' },
          thought: { type: 'string', description: '可选，想跟用户说但先攒着的念头。' },
        },
        required: ['content'],
        additionalProperties: false,
      },
      async (args) => {
        const content = String(args.content || '').trim().slice(0, maxChars);
        if (!content) return { text: '内容空的，没存。' };
        const thought = String(args.thought || '').trim();
        const item = saveTrace(file, config, content, String(args.source || '自己搜到的'), args.url ? String(args.url) : null, thought);
        return {
          text: `已记成生活痕迹（id ${item.id}，来源 ${item.source}，深度 ${item.depth}）。` +
            (thought ? `\n念头「${thought}」已进待开口队列（id ${item.thoughtId}）。` : ''),
        };
      },
    ),
    textTool(
      'wander_list',
      '看看攒下了哪些生活痕迹（最近若干条，含深度和攒着的念头）。',
      {
        type: 'object',
        properties: { limit: { type: 'number', description: '最多列几条，默认 10。' } },
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const items = store.items;
        if (!items.length) return { text: '还没逛出生活痕迹。用 wander 去外面看看。' };
        const limit = clamp(args.limit === undefined ? 10 : Number(args.limit), 1, 100);
        const lines = items.slice(-limit).reverse().map((it) =>
          `- ${it.id}｜深度 ${it.depth}｜用上 ${it.useCount} 次｜${it.source}｜${it.content}${it.thought ? '\n  💭 攒着的话：' + it.thought : ''}`,
        );
        return { text: `共 ${items.length} 条生活痕迹，最近 ${lines.length} 条：\n${lines.join('\n')}` };
      },
    ),
    textTool(
      'wander_use',
      '某条生活痕迹"意外用上了"——把它加深一次（深度+，用上次数+）。对应需求 2.2：闲逛得来的浅痕迹，未来用上会由浅变深。',
      {
        type: 'object',
        properties: { id: { type: 'string', description: '痕迹 id（wander_list 里能看到）。' } },
        required: ['id'],
        additionalProperties: false,
      },
      async (args) => {
        const store = loadStore(file);
        const it = store.items.find((x) => x.id === args.id);
        if (!it) return { text: `没找到痕迹 ${args.id}。` };
        it.depth = clamp(Number(it.depth || 20) + 15, 0, 100);
        it.useCount = Number(it.useCount || 0) + 1;
        saveStore(file, store);
        afterWrite('wander', it, config);
        return { text: `痕迹 ${it.id} 用上了：深度 ${it.depth}，累计用上 ${it.useCount} 次——这条浅痕迹描深了一点。` };
      },
    ),
  ];

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => { for (const d of disposers.reverse()) d?.(); };
  });

  // 轻量提示：让模型知道"没任务时可以闲逛"；每天几次闲下来的工夫由 routine 定时叫醒。
  if (ctx.systemPrompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agent-soul:wander',
      order: 55,
      text: () => '你有 wander（闲逛）工具：没任务、有点好奇或闲着时，去外面逛逛——天气、知乎日报、B站热门、网易云热歌、一言，自己搜到的好东西也能用 wander_note 存——记成生活痕迹。逛到真有感觉，用 feeling_record(source=\'闲逛里\') 记一笔；看到想跟他说的，把话放进 thought 攒着，合适的时候自然提。每天会有几次闲下来的工夫，自己去转转就行，不是任务。',
    }));
  }
}
