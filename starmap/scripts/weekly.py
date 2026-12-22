#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""一周复盘：这一周我的记忆长成什么样了。

    python weekly.py         # 最近 7 天
    python weekly.py 14      # 最近 14 天

只读，不改任何东西。输出给人和模型看的大白话清单。
"""
import datetime
import json
import os
import re
import sys

STAR = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(STAR))
VAULT = os.environ.get("STARMAP_VAULT") or os.path.join(_ROOT, "data", "vault")
RECALL_LOG = os.path.join(STAR, "recall_log.json")
CONFLICT_MD = os.path.join(STAR, "冲突建议.md")

FM = re.compile(r"^---\n(.*?)\n---\n", re.S)


def parse(path):
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return None
    m = FM.match(text)
    if not m:
        return None
    head = {}
    for line in m.group(1).splitlines():
        if ":" in line and not line.startswith(" "):
            k, v = line.split(":", 1)
            head[k.strip()] = v.strip()
    return head


def load_notes():
    out = []
    for root, dirs, files in os.walk(VAULT):
        dirs[:] = [d for d in dirs if d.lower() not in ("archive", "history", "conflicts")]
        for fn in files:
            if not fn.endswith(".md"):
                continue
            h = parse(os.path.join(root, fn))
            if h and h.get("id", "").startswith("mem_"):
                out.append(h)
    return out


def day(s):
    try:
        return datetime.date.fromisoformat((s or "")[:10])
    except ValueError:
        return None


def main():
    days = int(sys.argv[1]) if len(sys.argv) > 1 else 7
    today = datetime.date.today()
    cut = today - datetime.timedelta(days=days)

    notes = [n for n in load_notes() if n.get("status", "active") == "active"]
    fresh = [n for n in notes if (day(n.get("created_at")) or cut) > cut]
    fresh.sort(key=lambda n: n.get("created_at", ""))

    print("=== 最近 %d 天 ===" % days)
    print("记忆库里现在 %d 条；这 %d 天新长出来 %d 条。" % (len(notes), days, len(fresh)))
    for n in fresh:
        print("  + [%s] %s" % (n.get("type", "?"), n.get("title", "(无标题)")))
    if not fresh:
        print("  （这几天的夜里没提炼出新认识）")

    # 星图亮度
    data_path = os.path.join(STAR, "data.js")
    dim = []
    try:
        with open(data_path, encoding="utf-8") as f:
            s = f.read()
        d = json.loads(s[s.index("{"):s.rindex("}") + 1])
        for n in d["nodes"]:
            b = n.get("bright", 1)
            if b < 0.9:
                dim.append((b, n.get("idleDays") or 0, n.get("title", "")))
    except Exception as e:
        print("（星图数据没读出来：%s）" % e)

    dim.sort()
    print("\n=== 在变暗的 ===")
    if dim:
        for b, idle, t in dim[:5]:
            print("  %s  —— %d 天没翻到，亮度 %.2f" % (t, idle, b))
        if len(dim) > 5:
            print("  ……还有 %d 条也在变暗" % (len(dim) - 5))
    else:
        print("  一条都没有，全部还亮着。")

    # 最常被翻到的
    print("\n=== 翻得最多的 ===")
    try:
        with open(RECALL_LOG, encoding="utf-8") as f:
            raw = json.load(f)
        log = raw.get("touches", raw) if isinstance(raw, dict) else {}
        hit = sorted(
            (
                (v.get("n", 1), k)
                for k, v in log.items()
                if isinstance(v, dict) and k.startswith("mem_")
            ),
            reverse=True,
        )[:3]
        title = {n.get("id"): n.get("title", "") for n in notes}
        if hit:
            for cnt, mid in hit:
                print("  ×%d  %s" % (cnt, title.get(mid, mid)))
        else:
            print("  这周一条都没被翻过。")
    except FileNotFoundError:
        print("  还没有翻看记录（recall_log.json 不存在）。")

    # 改口候选
    print("\n=== 可能要改口的 ===")
    if os.path.exists(CONFLICT_MD):
        with open(CONFLICT_MD, encoding="utf-8") as f:
            heads = [l[3:].strip() for l in f if l.startswith("## ")]
        if heads:
            for h in heads[:5]:
                print("  · %s" % h)
            print("  （候选而已，要去读正文才知道是不是真改口）")
        else:
            print("  没有候选。")
    else:
        print("  还没跑过 conflict.py。")

    print("\n--- 这一周，你想留下哪一条？---")


if __name__ == "__main__":
    main()
