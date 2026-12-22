# 类人 Agent · 记忆衰减引擎（第一台引擎）

这是《类人 Agent 系统开发需求文档 v1.0》落地的第一块：2.2 节「深浅与衰减机制」。

## 它做什么

把每条记忆当成一张**铅笔写的卡片**，存在一个普通 JSON 文件里（`data/memory/index.json`）：

- **score**：鲜活度，0–100，越高字越清楚。
- **lastSeen**：最后一次被想起/使用的日期。
- **identity**：身份级记忆标记，为 `true` 时永不衰减。
- **related**（2026-12-18）：相关记忆的卡片 id 列表（最多 8 个，须是卡片盒里已有的 id），双向都认；`memory_recall` 命中后顺着带出最多 3 条“顺着想到”（只多看一眼，不算用过）。
- **who**（2026-12-18）：主体归属——这张卡记的是谁的事：`user`=用户（对方）、`me`=TA 自己、`us`=彼此（两个人共同的事）；缺省 `user`。星图按它分“用户 / TA / 彼此”显示与筛选。

## 每轮记忆目录（2026-12-18，自动联想·路 3）

`memory-catalog.js` 注册系统提示段 `agent-soul:memory-catalog`（order 21，紧跟 `agent-soul:memory`）。每轮把卡片盒里**所有**记忆列成一份目录：`[主体] id｜标题（正文前 40 字）`，并在开头说明：哪条可能跟眼下的话有关，就自己用 `memory_recall` 传 id 翻全文；不相关别管。

- 不写字面匹配、不接向量接口：相关性由角色自己按语义判断。
- 只读目录，不放正文、不改分数、不算“用过”、不碰任何数据文件。
- 配置项：`memoryCatalogEnabled`（默认 true）、`memoryCatalogFile`（默认 `data/memory/index.json`）、`memoryCatalogOrder`（21）、`memoryCatalogMax`（默认 60 张，超了只列分数高的前 N 张）、`memoryCatalogTitleChars`（40）。

对应需求里的三条硬规则：

1. **用得越多越深**：每次 `memory_recall` 召回，score +3，lastSeen 更新为今天。
2. **不用则变淡**：每次 `memory_sleep` 睡眠整理，可衰减记忆按**幂律曲线** `baseScore × (1 + 距上次想起天数/τ)^(-α)` 变淡（τ=24 天、α=0.6 默认）。刚想起的忘得快、越久越稳；从基准分重算，反复睡眠不重复扣。可在配置里把 `forgetLaw` 改回 `exponential` 对照旧的每天 -2% 指数衰减。
3. **永不删除**：分数最低只到 `minScore`（默认 0），条目一直留在文件里；身份级记忆完全跳过衰减。

## 四个工具（给模型用）

| 工具 | 作用 | 对应文档机制 |
| --- | --- | --- |
| `memory_remember` | 新增/更新一条记忆卡片 | 写入记忆，可设为身份级 |
| `memory_recall` | 按 id/关键词召回并加深 | 深浅机制「由浅变深」 |
| `memory_sleep` | 执行一次夜间衰减整理 | 4.2 睡眠「睡醒后该淡的淡了」 |
| `memory_list` | 查看所有卡片当前分数 | 观察记忆深浅 |

## 可配置项（在 cordis.patch.yml 的 config 里）

- `dataFile`：记忆索引文件路径。
- `forgetLaw`：遗忘曲线，`power`（幂律，默认）/ `exponential`（旧指数对照）。
- `tau` / `alpha`：幂律时间尺度（默认 24 天）与衰减指数（默认 0.6）。`dailyDecay`（0.02）仅在指数模式使用。
- `minScore` / `maxScore`：分数下限/上限，默认 0 / 100。
- `boostOnRecall`：每次召回加深多少，默认 3。

## 边界与非目标

- 不发明新的 session event 类型，不碰别的插件数据。
- 这是**第一台引擎**：只做记忆层的深浅与衰减。
- 第二台（情绪层）、第三台（干预留痕）、第四台（睡眠整理与醒来追溯）、第五台（理性巡检感性）已作为独立文件扩展加入，详见 `docs/EMOTION.md`、`docs/INTERVENTION.md`、`docs/SLEEP.md`、`docs/PATROL.md`。
