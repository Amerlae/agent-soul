# -*- coding: utf-8 -*-
"""开场热身：把「最近几天」的记忆都算作翻过一次。

为什么要有这个：
变淡机制看的是"多久没被翻到"。如果我只在想找东西时才跑 recall，
那大部分记忆根本没机会被翻，日子一到就一起变暗——那是假信号，
它衡量的会变成"我今天有没有顾上翻"，而不是"这件事还重不重要"。

所以每次开场、每天早上的回音里，先跑这个：
- 最近 N 天（默认 3）新增的记忆 → 记一次 touch（它们本来就该亮）
- 同时把标题列出来，方便顺手看一眼近来记住了什么

用法：python warm.py [天数]
"""
import os, re, sys, io, json, datetime

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
VAULT = os.environ.get("STARMAP_VAULT") or os.path.join(_ROOT, "data", "vault")
LOG = os.environ.get("STARMAP_LOG") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "recall_log.json")
SKIP_DIRS = {"Index", "History", "Conflicts", "Inbox", "Archive", ".obsidian", ".dsh-memory", "Companion", "Reminders"}
SKIP_FILES = {"README.md", "Memory Home.md"}


def front(text):
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n", text, re.S)
    fm = {}
    if not m:
        return fm, text
    for line in m.group(1).splitlines():
        mm = re.match(r"^([A-Za-z_]+):\s*(.*)$", line)
        if mm:
            fm[mm.group(1)] = mm.group(2).strip().strip('"')
    return fm, text[m.end():]


def load():
    out = []
    for root, dirs, files in os.walk(VAULT):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for fn in files:
            if not fn.endswith(".md") or fn in SKIP_FILES:
                continue
            p = os.path.join(root, fn)
            try:
                fm, _body = front(io.open(p, encoding="utf-8").read())
            except Exception:
                continue
            if "id" not in fm or fm.get("status", "active") != "active":
                continue
            out.append({"id": fm["id"], "title": fm.get("title", fn[:-3]),
                        "created": (fm.get("created_at") or "")[:10],
                        "type": fm.get("type", "")})
    return out


def main():
    days = int(sys.argv[1]) if len(sys.argv) > 1 else 3
    today = datetime.date.today()
    since = (today - datetime.timedelta(days=days)).isoformat()

    notes = [n for n in load() if n["created"] >= since]
    data = {"touches": {}}
    if os.path.exists(LOG):
        try:
            data = json.load(io.open(LOG, encoding="utf-8"))
        except Exception:
            pass
    touches = data.setdefault("touches", {})
    now = today.isoformat()
    for n in notes:
        rec = touches.setdefault(n["id"], {"last": now, "n": 0})
        rec["last"] = now
        rec["n"] = int(rec.get("n", 0)) + 1
    data["updated"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    tmp = LOG + ".tmp"
    with io.open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, LOG)

    print("热身：最近 %d 天（自 %s）共 %d 条，已记为翻过一次。" % (days, since, len(notes)))
    for n in sorted(notes, key=lambda x: x["created"], reverse=True):
        print("- [%s] %s  (%s)" % (n["created"], n["title"], n["type"]))


if __name__ == "__main__":
    main()
