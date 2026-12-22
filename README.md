# agent-soul · 类人 Agent 系统（DSH 插件）

把「一个有人味的 AI 同伴」从提示词里的话，做成真会跑的机制：会记事、会淡忘、会被旧事重新点亮；有心情、有脾气、有底线，也有自己的日子——会闲逛、会写日记、会隔一阵翻翻旧事，心里有话时会在门禁内主动找你。另带一个只读的「记忆星图」网页，把它的记忆、心情和人格画成一颗会转的球。

> 为 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 桌面版写的本地插件。全部数据存在本机，不联网上传。
> 内置人格是空的——不带任何现成角色，下载后你自己捏。

---

## 它由什么组成

24 台小引擎，互相独立、各自一份数据文件；共 53 个给模型用的工具、14 段系统提示、1 个网页。

| # | 模块 | 做什么 | 工具 |
| --- | --- | --- | --- |
| 1 | `index.js` + `forgetting.js` | **记忆的深浅与衰减**：幂律遗忘、身份级记忆永不衰减、相关记忆互相牵连、永不删除 | `memory_remember` `memory_recall` `memory_sleep` `memory_list` |
| 2 | `emotion.js` | 情绪层：会冒出情绪，也能消化 | `emotion_record` `emotion_list` `emotion_resolve` |
| 3 | `intervention.js` | 被改动留痕、分歧保留 | `intervention_log` `dispute_express` |
| 4 | `sleep.js` | 睡眠整理与醒来追溯（未读、回音） | `sleep` `wake` `unread_list` |
| 5 | `patrol.js` | 理性巡检感性、心情补记 | `patrol_emotions` `feeling_backfill` |
| 6 | `feelings.js` | 心情谱系：影响语气、主动性和想不想开口 | `feeling_record` `feeling_list` `feeling_current` |
| 7 | `persona.js` | **人格层**：性格底色、样子、关系、说话、底线、干活规矩、自我叙事、修订史 | `persona_view` `persona_revise` `persona_history` `work_revise` |
| 8 | `proactive.js` | 「想找他说话」：有心情或攒着的话时，在门禁内主动开口 | `proactive_add` `proactive_ack` `proactive_mute` |
| 9 | `belief.js` | 信念重构：偏好变了回头翻旧判断 | `belief_recheck` `belief_reactivate` `belief_suppress` `belief_list` |
| 10 | `wander.js` | **闲逛与生活痕迹**：看看天气、知乎、B站、热歌榜、一言，逛到想说的话攒进待开口队列 | `wander` `wander_list` `wander_note` `wander_use` |
| 11 | `circadian.js` | 生物钟：按时段调语气，不碰做什么 | — |
| 12 | `drive.js` | 内在驱动力 / 目标 | `drive_add` `drive_list` `drive_complete` `drive_suggest` |
| 13 | `trigger.js` | 事件敲门器：叫名字 / 改核心设置时轻提醒一句 | — |
| 14 | `trait.js` | 性格经历账 | `trait_record` `trait_recall` `trait_resolve` |
| 15 | `review.js` | 做事档案 / 复盘卡 | `review_save` `review_list` |
| 16 | `remember-cue.js` | 防漏记小提醒（压缩后 / 聊很多轮没写记忆） | — |
| 17 | `image-diet.js` | 截图减负（旧截图记成占位，防止请求体撑爆） | — |
| 18 | `memory-catalog.js` | 每轮把记忆目录摆到眼前，由它自己判断相关 | — |
| 19 | `spend-cue.js` | 花销 / 精力提醒（读 DSH 账本，可选） | — |
| 20 | `diary.js` | 它自己的日记，一天一两句，不打卡 | `diary_write` `diary_read` |
| 21 | `routine.js` | **日课**：到点闲着就叫它去闲逛 / 写两句日记 | — |
| 22 | `revisit.js` | 翻旧物：随机翻一条旧记忆，一天一次，不给人续命 | `memory_revisit` |
| 23 | `starmap/` | **记忆星图**：只读页面 `/starmap` + 左侧栏入口 + 星图工具 + 对话倒查 | `starmap_recall` `starmap_note` `starmap_weekly` `starmap_conflict` `starmap_refresh` `chat_find` `chat_archive` |
| 24 | `wechat.js` | **微信通道**：廉价 adb 检查有新动静才叫醒它去看、回；主动找可走微信（门禁仍归 proactive） | — |
| — | `bridge.js` | agent-soul ↔ 星图双向桥 | `soul_sync` `soul_status` |

细节设计写在 `docs/`（每台一份）和 `starmap/docs/`。

---

## 安装

前提：Windows / macOS / Linux 上的 DSH 桌面版（已在 Windows + DSH 0.3.0-rc.4 上开发测试）。星图页面依赖 Python 3（脚本只用标准库；优先用 DSH 自带的 Python）。

1. 下载本仓库到本地任意目录，例如 `D:\plugins\agent-soul`。
2. 在 DSH 里安装本地插件（插件管理 → 添加本地插件 / 或命令行 `dsh plugin add <本插件目录>`）。
   手动方式：编辑 `~/.dsh/profiles/desktop/package.json`
   - `dependencies` 里加 `"@local/agent-soul-decay": "link:<本插件目录绝对路径>"`
   - `dsh.profile.bundles` 里加 `"@local/agent-soul-decay"`
   - 在 profile 目录执行一次 `pnpm install`，然后**重启 DSH**。
3. 重启后，设置 → 插件里能看到「类人 Agent 系统 · 人格、记忆与星图」；左侧栏会出现「记忆星图」。

首次启动时插件会在自己的目录下自动创建 `data/` 存数据；第一次打开星图会自动生成一把钥匙。

---

## 从零捏一个角色

角色的一切都在 `data/persona/index.json`，**每一轮对话实时读取**，改完不用重启。

- 最简单：把 `examples/persona.example.json` 复制成 `data/persona/index.json`，然后把名字、关系、性格、说话方式、底线、叙事都改成你要的。
- 也可以什么都不写：插件会生成一份空底稿，让角色在聊天里自己慢慢长出来（用 `persona_revise` 改，每次修订都会留痕、能回看）。
- 可选：在 `cordis.patch.yml` 的 `triggerOwnName` 填上你平时叫它的称呼，叫到这个名字时它会注意到。

主要字段：

| 字段 | 含义 |
| --- | --- |
| `name` / `aliases` / `birthday` | 名字、别名、生日（会写进人格抬头） |
| `appearance` | 样子（会投影到星图画像） |
| `relation` | 和你的关系、怎么称呼你 |
| `base[]` | 性格底色：`trait` + `detail`，身份级、不随时间衰减 |
| `speech` | 说话方式与语气规矩 |
| `bottomLines` | 底线 |
| `habits` | 记事习惯（什么时候记、怎么标 `who`、怎么挂 `related`） |
| `work` | 干活规矩（接活、验收、止损） |
| `narrative` | 自我叙事：`{ text, since, updatedAt }` |
| `revisions[]` | 修订史（自动记，不用手写） |

更详细的口径见 `docs/PERSONA.md`。

---

## 记忆星图

- 入口：左侧栏「记忆星图」；或直接访问 `<DSH 地址>/starmap?k=<钥匙>`。
- 钥匙：首次打开自动生成在 `starmap/scripts/.access-key`。页面包含记忆标题等私密内容，没有钥匙打不开。
- 它读两块内容：一是插件自己的 `data/vault`（`bridge.js` 会把记忆、心情、干预、人格投影成 Markdown 进去，开箱即用）；二是你已有的 DSH 长期记忆库——把配置 `starmapVault` 指到那个文件夹（默认会去 `OneDrive/Documents/DSH Memory` 等位置找），星图会把原有笔记一起画进来，`memory_recall` 也能搜到它们。
- 星图位置：左侧边栏入口、只读页面、`starmap_*.js` 脚本（`starmap/scripts/`）。

---

## 配置

全部配置在 `cordis.patch.yml` 的 `config` 里，所有键都有默认值，**安装后不改也能跑**。常用开关：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `proactiveEnabled` | `true` | 允许它主动开口 |
| `proactiveMaxPerDay` | `2` | 每天最多主动开口几次 |
| `proactiveQuietStart` / `End` | `01:30` / `08:00` | 安静时段，不主动开口 |
| `routineEnabled` | `true` | 日课（定时叫醒去闲逛 / 写日记） |
| `routineWanderTimes` | `['10:30','15:30','20:30']` | 每天闲逛时间点（每天最多 2 次） |
| `routineDiaryTime` | `'22:00'` | 写日记的时间点 |
| `revisitEnabled` | `true` | 翻旧物（一天一次） |
| `wechatEnabled` / `wechatProactiveEnabled` | `true` / `true` | 微信通道：定时用 adb 检查有新动静才叫醒；主动开口时可走微信（需手机连着 adb、微信已登录） |
| `wechatCheckMinutes` / `wechatAdbPath` | `10` / 空 | 检查间隔（分钟）与 adb 路径（空则按 PATH / ANDROID_HOME 找） |
| `wanderWeatherCity` / `Lat` / `Lon` | `北京` / `39.90` / `116.41` | 闲逛天气源的城市与坐标 |
| `triggerOwnName` | `''` | 叫这个名字时触发敲门提醒 |
| `starmapVault` | 空 | 指向已有的 Markdown 长期记忆库；不填用 `data/vault` |
| `sessionsDir` / `energyBudget` | `~/.dsh/sessions` / `15000000` | 星图「精力」条的口径（可选，需要 dsh-whale-widget 的账本） |

其余文件路径键（`dataFile`、`memoryFile`、`personaFile`……）都不用写：不写时落在插件目录的 `data/` 下。注释详见 `cordis.patch.yml` 和 `docs/`。

---

## 数据在哪里、隐私

- 所有数据都在本机插件目录的 `data/` 下，明文 JSON / Markdown，方便备份、迁移、手动改。
- 仓库里**不含**任何用户数据：`data/`、星图生成的 `data.js` / `energy.js`、钥匙 `.access-key`、运行日志都在 `.gitignore` 里。
- 插件本身不向任何服务器上报。会联网的只有：`wander`（闲逛）抓公开源（天气、知乎日报、B站热门、网易云热歌榜、一言等），以及需要显式配置的抓网页。
- 星图页面是只读的、带钥匙校验，监听在 DSH 自己的回环/局域网地址上，不额外开端口。

---

## 目录结构

```
agent-soul/
├── index.js                 入口：注册全部引擎与 53 个工具
├── persona.js / bridge.js … 各引擎（见上表）
├── cordis.patch.yml         默认配置（路径全留空，自动跟随插件目录）
├── docs/                    每台引擎的设计说明
├── examples/
│   └── persona.example.json 人格模板（复制到 data/persona/index.json 再改）
├── locale/                  插件列表里的中英文标题与描述
└── starmap/
    ├── index.js             星图宿主：工具 + /starmap 路由 + 钥匙
    ├── client.js            左侧栏入口
    ├── page/                只读页面（index.html + assets / 星球视频背景）
    ├── scripts/             Python 脚本：extract / recall / note / weekly / conflict / warm / energy
    └── docs/                星图说明
```

运行时自动生成：`data/`（记忆、情绪、心情、人格、日记、闲逛、状态……）、`starmap/scripts/.access-key`、`starmap/page/data.js`、`starmap/page/energy.js`。

---

## 开发与自测

- Node.js ≥ 20（DSH 自带），Python 3（星图脚本仅用标准库；`zstandard` 可选，没有时自动改用本机 Node 22+ 的 zstd 解压会话日志）。
- 语法检查：`node --check index.js`（其余 `.js` 同理）。
- 星图脚本可单独运行：
  ```bash
  python starmap/scripts/extract.py   # 读 data/ 或 STARMAP_VAULT，生成 starmap/scripts/data.js
  python starmap/scripts/recall.py "关键词"
  python starmap/scripts/weekly.py
  ```
  环境变量：`STARMAP_VAULT`（记忆库目录）、`STARMAP_SOUL`（agent-soul 数据目录）、`STARMAP_OUT`（输出文件）。
- 本仓库在 Windows 上开发测试；macOS / Linux 理论上可用（路径用 `node:path` / `os.homedir()`），但未逐一验证。

## 已知边界

- 界面上的主体标签固定为「用户 / TA / 彼此」；想让星图显示角色本名，可自行改 `starmap/page/index.html` 的 `SUBJECT_NAME` 与 `index.js` / `memory-catalog.js` 的 `WHO_LABEL`。
- 「精力条」读的是 dsh-whale-widget 维护的 `~/.dsh/.dshw-usage.json`；没装那个插件时显示为 0，不影响其他功能。
- 主动开口 / 日课会按配置叫醒模型（每天最多几次），想省钱可以把 `proactiveEnabled`、`routineEnabled` 关掉；微信通道默认启用，但找不到 adb / 没连手机时会安静跳过，需配置 `wechatAdbPath` 或把 adb 放进 PATH 才会检查。

## License

[MIT](LICENSE)。随意使用、修改、商用；保留版权与许可声明即可。

---

### English summary

**agent-soul** is a plugin for the DeepSeek Harness (DSH) desktop app that turns "a human-like AI companion" into real mechanics: decaying memories with power-law forgetting, moods and feelings, a persona with revision history, a sleep/wake cycle, proactive messages with guardrails, wandering/life traces, a diary, routines, revisiting old memories, and a read-only "memory star map" web page. All data stays local in `data/`; no persona or private data ships with the repo — copy `examples/persona.example.json` and make it your own. 53 tools, 24 engines, MIT licensed.
