#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
按当日 token 消耗算「精力」，生成 page/energy.js。

数据源：DSH 的 session 日志（session.v4.jsonl.zstd）。
口径：每条 assistant/message 的 data.usage 是这一次请求的用量
     （inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens = totalTokens），
     不是会话累计值 → 当天每条消息的 totalTokens 直接相加。
     跨天会话只统计 time 落在当天的消息，不把前几天的量带进来。
     分叉/续接会话会把历史事件复制进新日志 → 跨文件按 (time, usage) 去重。

精力公式（用户 2026-12-14 改）：曲线衰减，永不触底。
     energy = 1 / (1 + 当日token / 日预算)
     （预算处正好 50%；超到 2 倍预算 33%、4 倍 20%，不会直接归零）
日预算可配置（默认 15000000）。睡一觉这个概念暂不接，按用户选择只接 token。

只依赖标准库 + zstandard（DSH 自带 python 里有）。
—— 2026-12-18 补：DSH 现在的 python 里没有 zstandard 了，导致一直统计成 0。
   改成：有 zstandard 就用 python 解；没有就调本机 Node（Node 22+ 自带 zlib.zstdDecompressSync）解压，
   不装任何额外库。Node 路径会按 DSH 自带 node → 本机 node → PATH 里找。
"""
import os, sys, json, glob, datetime, argparse, shutil, subprocess

try:
    import zstandard as zstd
except Exception:
    zstd = None

CST = datetime.timezone(datetime.timedelta(hours=8))
DEFAULT_BUDGET = 15000000
DEFAULT_SESSIONS = os.path.join(os.path.expanduser("~"), ".dsh", "sessions")
DEFAULT_OUT = None  # 由调用方传 --out
# 2026-12-18 用户拍板：精力改成按钱算——一天 ¥20 按标价折算 = 100% 精力，
# 剩到 40%（花到 ¥12）TA开始喊累。改阈值时 agent-soul/spend-cue.js 要一起改。
DEFAULT_USAGE = os.path.join(os.path.expanduser("~"), ".dsh", ".dshw-usage.json")  # DSH 账本（dsh-whale-widget 维护）
DEFAULT_DAILY_YUAN = 20.0
DEFAULT_WARN_RATIO = 0.4


def find_usage(obj, bag):
    """递归收集所有 totalTokens（我们只取 assistant/message 顶层的 data.usage）。"""
    if isinstance(obj, dict):
        u = obj.get("usage")
        if isinstance(u, dict) and isinstance(u.get("totalTokens"), (int, float)):
            bag.append(int(u["totalTokens"]))
        for v in obj.values():
            find_usage(v, bag)
    elif isinstance(obj, list):
        for v in obj:
            find_usage(v, bag)


def find_node():
    """找一个带 zstd 的 Node（Node 22.15+ / 23.8+ 的 zlib 自带 zstdDecompressSync）。"""
    cands = []
    for env in ("STARMAP_NODE", "DSH_NODE", "NODE_EXE"):
        if os.environ.get(env):
            cands.append(os.environ[env])
    home = os.path.expanduser("~")
    dsh_node = os.path.join(home, ".dsh", "dsh-runtimes", "dsh-primary-runtime", "dependencies", "node", "bin")
    for exe in ("node.exe", "node"):
        if os.path.exists(os.path.join(dsh_node, exe)):
            cands.append(os.path.join(dsh_node, exe))
    # 本机 WorkBuddy 带的 node（可能有多个版本，取最新的）
    for p in sorted(glob.glob(os.path.join(home, ".workbuddy", "binaries", "node", "versions", "*", "node.exe")), reverse=True):
        cands.append(p)
    w = shutil.which("node")
    if w:
        cands.append(w)
    for c in cands:
        try:
            r = subprocess.run([c, "-e", "process.stdout.write(String(typeof require('zlib').zstdDecompressSync))"],
                               capture_output=True, timeout=15)
            if r.returncode == 0 and r.stdout.strip() == b"function":
                return c
        except Exception:
            continue
    return ""

# Node 侧：DSH 会话日志是「多帧 zstd 拼接」的，按帧头魔数切开逐帧解，再拼起来。
_NODE_DECOMPRESS_JS = r"""
const fs = require('fs'), zlib = require('zlib');
const b = fs.readFileSync(process.argv[1]);
const M = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
let p = 0, parts = [];
while (p < b.length) {
  let e = b.indexOf(M, p + 4);
  if (e < 0) e = b.length;
  try { parts.push(zlib.zstdDecompressSync(b.subarray(p, e))); } catch (err) {}
  p = e;
}
process.stdout.write(Buffer.concat(parts));
"""


def read_session_text(fp, node, dec):
    """读出会话日志的解压文本；失败返回空串。"""
    if dec is not None:
        try:
            with open(fp, "rb") as fh:
                try:
                    raw = dec.stream_reader(fh, read_across_frames=True).read()
                except TypeError:
                    fh.seek(0)
                    raw = dec.stream_reader(fh).read()
                return raw.decode("utf-8", "ignore")
        except Exception:
            return ""
    if node:
        try:
            r = subprocess.run([node, "-e", _NODE_DECOMPRESS_JS, fp], capture_output=True, timeout=120)
            if r.returncode == 0 and r.stdout:
                return r.stdout.decode("utf-8", "ignore")
        except Exception:
            pass
    return ""


def stat_today(sessions_dir, today):
    """返回 (当日token, 轮次, 工具调用数, 有消耗的会话数, 会话文件总数)。"""
    files = glob.glob(os.path.join(sessions_dir, "**", "session.v4.jsonl.zstd"), recursive=True)
    total_tokens = 0
    turns = 0
    tool_calls = 0
    sessions_used = 0
    dec = zstd.ZstdDecompressor() if zstd is not None else None
    node = "" if dec is not None else find_node()
    if dec is None and not node:
        print("energy: 没有 zstandard 也找不到可用 Node，跳过统计", file=sys.stderr)
        return 0, 0, 0, 0, len(files)
    seen_msg = set()
    seen_turn = set()
    seen_tool = set()
    for fp in files:
        sess_tokens = 0
        raw = read_session_text(fp, node, dec)
        if not raw:
            continue
        for line in raw.split("\n"):
            if not line.strip():
                continue
            try:
                o = json.loads(line)
            except Exception:
                continue
            t = o.get("time")
            try:
                day = datetime.datetime.fromtimestamp(t / 1000, CST).date() if t else None
            except Exception:
                day = None
            if day != today:
                continue
            ty = o.get("type")
            if ty == "assistant/message":
                data = o.get("data") or {}
                u = data.get("usage") or {}
                if not isinstance(u, dict):
                    continue
                tot = u.get("totalTokens")
                if not isinstance(tot, (int, float)):
                    tot = sum(int(u.get(k) or 0) for k in ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"))
                if not tot:
                    continue
                key = (t, int(tot), u.get("inputTokens"), u.get("outputTokens"), u.get("cacheReadTokens"), u.get("cacheWriteTokens"))
                if key in seen_msg:
                    continue
                seen_msg.add(key)
                sess_tokens += int(tot)
            elif ty == "turn/start":
                data = o.get("data") or {}
                dk = (t, data.get("turn"), data.get("id"))
                if dk in seen_turn:
                    continue
                seen_turn.add(dk)
                turns += 1
            elif ty == "tool/call":
                data = o.get("data") or {}
                dk = (t, data.get("id"), data.get("tool"))
                if dk in seen_tool:
                    continue
                seen_tool.add(dk)
                tool_calls += 1
        if sess_tokens:
            total_tokens += sess_tokens
            sessions_used += 1
    return total_tokens, turns, tool_calls, sessions_used, len(files)


def stat_ledger(usage_file, today_str):
    """读 DSH 账本：events[].cost 按 day 归日相加 = 当天标价折算；
    todayUsage = 当天实际扣费；lastBalance = 余额。读不到返回 None（页面会退回按 token 的老渲染）。"""
    try:
        with open(usage_file, "r", encoding="utf-8") as f:
            j = json.load(f)
    except Exception:
        return None
    spent = 0.0
    for ev in (j.get("events") or []):
        if not isinstance(ev, dict) or ev.get("day") != today_str:
            continue
        c = ev.get("cost")
        if isinstance(c, (int, float)) and c > 0:
            spent += float(c)
    real = j.get("todayUsage") if j.get("date") == today_str else 0
    try:
        bal = float(j.get("lastBalance") or 0)
    except Exception:
        bal = 0.0
    return {"spent": spent, "realCost": float(real or 0), "balance": bal}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sessions", default=DEFAULT_SESSIONS)
    ap.add_argument("--budget", type=int, default=DEFAULT_BUDGET)
    ap.add_argument("--usage", default=DEFAULT_USAGE)
    ap.add_argument("--daily-yuan", type=float, default=DEFAULT_DAILY_YUAN)
    ap.add_argument("--warn-ratio", type=float, default=DEFAULT_WARN_RATIO)
    ap.add_argument("--out", default=DEFAULT_OUT)
    args = ap.parse_args()

    now = datetime.datetime.now(CST)
    today_str = now.strftime("%Y-%m-%d")
    tokens, turns, tools_used, sessions_used, files = stat_today(args.sessions, now.date())
    updated = now.strftime("%H:%M")

    daily = args.daily_yuan if args.daily_yuan > 0 else DEFAULT_DAILY_YUAN
    ratio = min(0.95, max(0.0, args.warn_ratio))
    warn_yuan = round(daily * (1 - ratio), 2)
    led = stat_ledger(args.usage, today_str)

    if led is not None:
        spent = led["spent"]
        energy = min(1.0, max(0.0, 1.0 - spent / daily))
        warn = spent >= warn_yuan - 1e-9
    else:
        # 账本读不到：退回原来的 token 曲线公式（页面也会走老渲染），不至于显示成 0 精力。
        spent = None
        energy = (1.0 / (1.0 + tokens / args.budget)) if args.budget > 0 else 0.0
        warn = False

    obj = {
        "day": today_str,
        "tokens": tokens,
        "budget": args.budget,
        "turns": turns,
        "steps": tools_used,
        "spent": None if spent is None else round(spent, 6),
        "budgetYuan": round(daily, 2),
        "warnYuan": warn_yuan,
        "warnRatio": ratio,
        "warn": warn,
        "realCost": None if led is None else round(led["realCost"], 2),
        "balance": None if led is None else round(led["balance"], 2),
        "energy": round(energy, 4),
        "updated": updated,
    }
    js = "window.STARMAP_ENERGY = " + json.dumps(obj, ensure_ascii=False) + ";\n"
    if args.out:
        os.makedirs(os.path.dirname(args.out), exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(js)
    print("energy:", json.dumps(obj, ensure_ascii=False))
    print("sessions with usage:", sessions_used, "/", files)


if __name__ == "__main__":
    main()
