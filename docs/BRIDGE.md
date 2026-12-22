# 连接引擎：agent-soul ↔ 记忆星图 双向桥

> 对应需求：把类人 Agent 系统（agent-soul）和记忆星图深度连接成一套大脑。
> 设计原则：**不覆盖、不破坏**已有五台引擎，只用新文件 + 写入后"顺手抄送"的钩子。

## 一、它是什么

以前有两个各自独立的东西：

| 东西 | 存什么 | 存在哪 |
| --- | --- | --- |
| 类人 Agent 系统（agent-soul） | 记忆 / 情绪 / 干预（JSON） | `data/*/index.json` |
| 记忆星图 | 原生笔记（Markdown） | Markdown 记忆库（默认插件自己的 `data/vault`，也可指向已有仓库），网页 `/starmap` |

连接引擎是一座**双向翻译桥**：

- **出（soul → 星图）**：把 agent-soul 的每条记忆、情绪、干预翻译成星图认得的 Markdown，写进仓库的 `AgentSoul/` 子目录。星图插件本来就在监听这个仓库，`.md` 一变就自动重画网页——于是这三类内容在星图网页上变成星星。
- **回（星图 → soul）**：把星图里原生记的笔记导回 agent-soul 的 `memory/index.json`，`memory_recall` 以后能一起搜到。我们投影过去的文件带 `source: agent-soul` 标记，回程自动跳过，**不会来回复制、不会形成循环**。

## 二、为什么这样设计（大白话版）

1. **不动老代码**：桥是一个新文件 `bridge.js`，只在三个引擎写完数据之后被"叫一下"，把刚写的那条抄一份到星图。原来的记忆衰减、情绪记录、干预留痕逻辑一行没改。
2. **幂等**：内容没变化就不重写文件，避免反复触发星图刷新（每次写文件星图都会重画一遍网页）。
3. **失败不影响主流程**：整个同步包在 try/catch 里。就算星图仓库暂时不可写，记忆/情绪/干预照常记录，绝不被拖累。
4. **星图笔记也能被 Agent 想起**：以前星图笔记只在网页上看；导回记忆库后，`memory_recall` 能一起搜到——这就是"深度连接"的关键：两边变成一套可检索的大脑。

## 三、三个新能力

| 工具 | 作用 |
| --- | --- |
| `soul_sync` | 手动跑一次完整双向同步。返回写了几篇、导回几条、跳几条。 |
| `soul_status` | 查看桥接状态：各库条数、已投影篇数、从星图导入条数、上次同步时间。 |
| `afterWrite`（内部钩子） | 每次记忆/情绪/干预写入后自动同步那一条，不用手动跑 `soul_sync`。 |

## 四、星图网页上的呈现

三类内容用不同的 `type` / `tags`，星图网页上会自然分成不同颜色的星群：

- 记忆 → `type: profile/knowledge/experience`，tag `agent-soul` + `memory`（身份记忆多一个 `identity`）。
- 情绪 → `type: knowledge`，tag `agent-soul` + `emotion` + 情绪标签 + `internal-only`。
- 干预 → `type: decision`，tag `agent-soul` + `intervention` + `touched`。

## 五、配置（`cordis.patch.yml` → config）

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `starmapVault` | `data/vault`（自动探测到已有记忆库时优先用它） | 星图仓库根目录 |
| `projectionDir` | `AgentSoul` | 投影文件放仓库下的哪个子目录 |
| `bridgeDir` | `data/bridge` | 桥的清单文件（记录哪些已同步） |

也可用环境变量 `STAR_MEMORY_VAULT` / `DSH_MEMORY_VAULT` 覆盖仓库路径。

## 六、排错

- 问"桥接状态" → 调 `soul_status`。
- 网页没更新 → 等 2 秒（星图插件监听文件变化后延时刷新），或手动刷新页面。
- 想强制全量同步 → 调 `soul_sync`。
- 同步报错 → 看返回文字，`原有记忆数据未受影响`；检查 `starmapVault` 路径是否存在、是否可写。
