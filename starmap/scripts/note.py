#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""白天随手记一条 —— 不等晚上 23:40 自省。

用法：
    python note.py "今天他说的一句话或我想到的一件认识"
    python note.py "内容" --type preference --importance 80
    python note.py "内容" --title "换个标题" --evidence "他原话"

写进记忆库后会顺手刷新星图（extract.py + 复制 data.js），不用再手动跑。
"""
import argparse
import datetime
import json
import os
import re
import secrets
import shutil
import subprocess
import sys

STAR = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(STAR))
VAULT = os.environ.get("STARMAP_VAULT") or os.path.join(_ROOT, "data", "vault")
PY = sys.executable

DIRS = {
    "preference": "Preferences",
    "decision": "Decisions",
    "project-state": "Projects",
    "project": "Projects",
    "knowledge": "Knowledge",
    "profile": "Profile",
    "experience": "Experiences",
    "task": "Tasks",
}


def one_line(s):
    return re.sub(r"\s+", " ", (s or "").strip())


def make_title(text, limit=24):
    t = one_line(text)
    t = re.sub(r"^[「『\"']|[」』\"']$", "", t)
    # 先按句读断开，取第一句；不会把句子拦腰截断
    first = re.split(r"[。！？；]", t)[0]
    if len(first) <= limit:
        return first
    return first[:limit] + "…"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("text")
    ap.add_argument("--type", default="knowledge", choices=sorted(DIRS))
    ap.add_argument("--importance", type=int, default=60)
    ap.add_argument("--title", default="")
    ap.add_argument("--evidence", default="")
    ap.add_argument("--session", default="session-d29d845f-7fa4-4c21-abe1-760532c687d9")
    a = ap.parse_args()

    body = a.text.strip()
    if len(body) < 4:
        print("太短了，写点能看懂的吧")
        return 1

    kind = "project-state" if a.type == "project" else a.type
    sub = DIRS[a.type]
    now = datetime.datetime.now()
    stamp = now.strftime("%Y%m%dT%H%M%S")
    mid = "mem_%s_%s" % (stamp, secrets.token_hex(3))
    title = one_line(a.title) or make_title(body)
    evidence = one_line(a.evidence) or "（白天随手记，未附原话）"
    iso = now.strftime("%Y-%m-%dT%H:%M:%S") + ".000Z"

    out_dir = os.path.join(VAULT, sub)
    os.makedirs(out_dir, exist_ok=True)
    safe = re.sub(r'[\\/:*?"<>|]', "", title)[:40]
    path = os.path.join(out_dir, "%s-%s.md" % (safe, mid))

    md = """---
id: {mid}
type: {kind}
status: active
title: {title}
created_at: {iso}
updated_at: {iso}
tags:
  - {kind}
confidence: medium
importance: {imp}
pinned: false
visibility: desktop-private
source_sessions:
  - {session}
source_channels:
  - desktop
evidence: {evidence}
schema_version: 1
---

# {title}

## 核心内容

{body}

## 来源与依据

{evidence}

## 相关记忆

（暂无）
""".format(
        mid=mid, kind=kind, title=title, iso=iso, imp=a.importance,
        session=a.session, evidence=evidence, body=body,
    )

    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(md)

    print("记下了：%s" % title)
    print("  %s  (%s, 重要度 %d)" % (kind, mid, a.importance))

    refresh()
    return 0


def refresh():
    """刷新星图；失败只提醒，不影响记忆已经写进去这件事。"""
    try:
        subprocess.run([PY, "-X", "utf8", os.path.join(STAR, "extract.py")],
                       cwd=STAR, check=True, capture_output=True)
        src = os.path.join(STAR, "data.js")
        dst = os.path.join(os.path.dirname(STAR), "starmap", "data.js")
        if os.path.isdir(os.path.dirname(dst)):
            shutil.copyfile(src, dst)
        with open(src, encoding="utf-8") as f:
            s = f.read()
        d = json.loads(s[s.index("{"):s.rindex("}") + 1])
        print("星图已刷新：%d 颗星 / %d 根线" % (len(d["nodes"]), len(d["edges"])))
    except Exception as e:
        print("星图没刷上（记忆已经写好了）：%s" % e)


if __name__ == "__main__":
    sys.exit(main())
