# 第三台引擎 · 干预留痕与分歧保留（intervention.js）

对应文档 3.1「干预与修改入口」、3.2「分歧处理与边界」、5「系统边界」。

## 工具

| 工具 | 作用 |
| --- | --- |
| `intervention_log` | 记录用户修改：改前→改后、原因、时间；打「被动过」标签（`touched: true`）；累计干预次数。 |
| `dispute_express` | 记录一轮分歧：`discuss` / `request_revert` / `pause` / `reopen`。 |

## 关键机制

- **行为立刻执行**：`intervention_log` 写死 `behavioralEffect: immediate`。理由没谈拢也必须立刻执行用户修改——本工具没有"拒绝执行"这个选项。
- **分歧只在沟通层**：`dispute_express` 写死 `behavioralEffect: none`。无论我怎么争取，都不改变已生效的修改。
- **感知干预频率**：`counts.total` 累计，达到 5 次返回提示，防止系统退化成"遥控玩具"（文档 §5）。
- **谈不拢就暂停**：`phase: pause` 留时间，`phase: reopen` 由系统判断时机主动重启。

## 数据

独立文件 `data/intervention/index.json`。不读写第一台记忆库、第二台情绪库。
