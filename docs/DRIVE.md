# 第十二台引擎 · 内在驱动力 / 目标

## 它是什么

从"没做完的事、没想透的旧分歧、闲逛里用上的痕迹"里长出想做/想追的事，写下来持续追踪，直到完成或放弃。

**目标 ≠ 念头**：
- 念头（proactive）= 想**说**的话，挑时机说，说完清掉。
- 目标（本引擎）= 想**做/追**的事，能长能灭，追踪到底。

## 边界（最重要）

目标只作为**背景驱动力**出现在系统提示词里（name=`agent-soul:drive`, order=70），末尾写死：
> 这是背景驱动力——影响你关注什么，但做什么、怎么做听当前理性判断；它不会替你触发任何动作。

一个"我自己长出来的目标"要是越权指挥该做什么，那就是假自主——正是要防的"演"。这跟第二台感理分流一脉相承：背景可以影响，不能命令行为。

## 工具

| 工具 | 作用 |
|---|---|
| `drive_add` | 写目标（content + origin：manual/proactive/emotion/wander/suggest），状态 open |
| `drive_list` | 看目标（默认只看进行中，`all:true` 看全部） |
| `drive_complete` | 划掉目标：done 完成 / dropped 放弃，写 reason、留 closedAt，不静默消失 |
| `drive_suggest` | 扫三本账生成候选，**只提议不自动建**，挑中再 drive_add |

## 从哪长（drive_suggest）

跟 belief_recheck 一个保守路子——只列候选、不自动建：
- **proactive**：攒着还没说出口的（done=false、surfaced=false）
- **emotion**：还没想透的旧分歧（tone 属 保留分歧/异议/不认同/不服，revisitCount=0）
- **wander**：意外用上（useCount>0）或攒过念头（thought 非空）的痕迹

三本账文件可能不存在（比如 wander 还没生成），容错跳过，不攻读。

## 数据

独立 `data/drive/index.json`。字段：id/content/origin/status(open/done/dropped)/reason/createdAt/closedAt。
不读写其他引擎的数据文件（suggest 只读不写）、**不投影星图**（先做核心；要上星图再接 bridge.js）。

## 配置

`cordis.patch.yml`：`driveFile`（默认 `data/drive/index.json`）。其余三本账路径复用已有 config 键。
