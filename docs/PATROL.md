# 第五台引擎：理性巡检感性（需求 4.3）

理性层定期去翻感性层留存的"不服 / 分歧"，重新推演，必要时主动向用户开口。

## 工具：patrol_emotions

- 读取 `data/emotion/index.json` 里 `status=internal-only` 的条目，按「巡检次数少、强度高」排序，默认挑 3 条。
- 给每条打上巡检痕迹：`revisitCount + 1`、`lastRevisited = 现在`。情绪内容本身不变。
- 生成一段"重新推演"的内部任务：摆事实讲逻辑、可去查新论据、判断当初的想法是否还站得住。
- 若 `followup:true`（默认）且过了 24 小时冷却，调用 `agent.followup()` 注入一条 `runtime-context` 消息，在下一轮主动追问："关于上次那件事，我又想了想，我觉得……"。
- 若冷却中或明确 `followup:false`，则只在当前回复里重新推演，不主动开口。

参数：`id`（只查指定条目）、`limit`（默认 3）、`followup`（默认 true）、`force`（忽略冷却，谨慎）。

## 为什么不烧钱

- **不设定时器**：默认只在用户手动调用 `patrol_emotions` 时才跑，零后台 API 消耗。
- **24 小时冷却**：即便手动反复调用，也只真的注入一次 followup（除非显式 `force:true`）。
- 感性记录仍是 internal-only：只提供思考素材，行为层依然听理性的。

## 数据

- 状态：`data/patrol/state.json`（`lastFollowupAt`、`count`）。
- 不改动前四台引擎的任何代码或数据。
