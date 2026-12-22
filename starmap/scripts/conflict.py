# -*- coding: utf-8 -*-
"""查「说法变了」：同主题、但前后不一样的两条记忆。

查重脚本只回答"这两条像不像"，回答不了"他现在还这么想吗"。
这里补上：同一件事，前面说 A、后来改口说 B，两条都还 active，
我一并照信，就会自相矛盾。

做法（只用标准库）：
1. 每条的正文切成二元词，算两两重合度
2. 重合度落在 0.18–0.80 之间 = 同主题但不是重复
3. 再看有没有"改口"的痕迹（改成/不要了/不再/后来/换成/取消…）
   —— 有的话，分数抬高
4. 输出到 冲突建议.md：谁新谁旧、各自的正文开头、建议怎么处理

只提建议，不动库；确认后再改。
用法：python conflict.py
"""
import os, re, sys, io, json, datetime, itertools

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
VAULT = os.environ.get("STARMAP_VAULT") or os.path.join(_ROOT, "data", "vault")
OUT = os.environ.get("STARMAP_CONFLICT_OUT") or os.path.join(_HERE, "冲突建议.md")
SKIP_DIRS = {"Index", "History", "Conflicts", "Inbox", "Archive", ".obsidian", ".dsh-memory", "Companion", "Reminders"}
SKIP_FILES = {"README.md", "Memory Home.md"}

MARKERS = ["改成", "改为", "换成", "换回", "不要", "不用", "不再", "别用", "取消", "不做",
           "撤回", "改主意", "不是这样", "纠正", "别再", "算了"]


def front(text):
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n", text, re.S)
    fm = {}
    if not m:
        return fm, text
    head, body = m.group(1), text[m.end():]
    key = None
    for line in head.splitlines():
        if re.match(r"^\s*-\s+", line) and key:
            fm.setdefault(key, [])
            if isinstance(fm[key], list):
                fm[key].append(line.strip()[1:].strip())
            continue
        mm = re.match(r"^([A-Za-z_]+):\s*(.*)$", line)
        if mm:
            key = mm.group(1)
            val = mm.group(2).strip().strip('"')
            fm[key] = val if val else []
    return fm, body


def norm(s):
    return re.sub(r"[\W_]+", "", s or "", flags=re.U)


def bigrams(s):
    s = norm(s)
    return {s[i:i + 2] for i in range(len(s) - 1)} if len(s) > 1 else set()


def core_of(body):
    m = re.search(r"##\s*核心内容\s*\n+(.*?)(?:\n##|\Z)", body, re.S)
    t = m.group(1) if m else body
    t = re.sub(r"<!--.*?-->", "", t, flags=re.S)
    return re.sub(r"\s+", " ", t).strip()


def load():
    out = []
    for root, dirs, files in os.walk(VAULT):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for fn in files:
            if not fn.endswith(".md") or fn in SKIP_FILES:
                continue
            try:
                fm, body = front(io.open(os.path.join(root, fn), encoding="utf-8").read())
            except Exception:
                continue
            if "id" not in fm or fm.get("status", "active") != "active":
                continue
            tags = fm.get("tags") or []
            if isinstance(tags, str):
                tags = [t.strip() for t in tags.split(",") if t.strip()]
            out.append({
                "id": fm["id"], "title": fm.get("title", fn[:-3]),
                "type": fm.get("type", ""), "tags": set(tags),
                "created": (fm.get("created_at") or "")[:10],
                "imp": fm.get("importance", "50"),
                "core": core_of(body),
            })
    return out


def main():
    notes = load()
    for n in notes:
        n["bg"] = bigrams(n["core"] + " " + n["title"])
        n["tbg"] = bigrams(n["title"])
    pairs = []
    for a, b in itertools.combinations(notes, 2):
        inter = len(a["bg"] & b["bg"])
        contain = inter / max(1, min(len(a["bg"]), len(b["bg"]))) if inter else 0.0
        shared_title = len(a["tbg"] & b["tbg"])
        same_type = a["type"] == b["type"]
        shared_tags = len(a["tags"] & b["tags"])
        if not (same_type or shared_tags >= 1):
            continue
        text = a["core"] + " " + b["core"]
        hits = [m for m in MARKERS if m in text]
        # 候选门槛：标题至少讲两个同样的词，正文交集也要够
        if not (shared_title >= 2 and contain >= 0.16):
            continue
        score = contain + (0.25 if hits else 0) + 0.05 * min(3, shared_title)
        pairs.append((score, contain, hits, a, b))
    pairs.sort(key=lambda x: -x[0])

    lines = ["# 冲突建议", "", "生成时间：%s" % datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
             "库内共 %d 条 active 记忆，值得人眼扫一遍的「可能改过口」%d 对。" % (len(notes), min(len(pairs), 20)), "",
             "> 这不是判完了的表，是候选表：机器只负责把可能相关的两两摆出来，",
             "> 到底是不是改了口，要读过正文才算。", ""]
    if not pairs:
        lines.append("（没有找到可疑的一对）")
    for i, (score, contain, hits, a, b) in enumerate(pairs[:20], 1):
        newer, older = (a, b) if a["created"] >= b["created"] else (b, a)
        lines.append("## %d. %s  ⇄  %s" % (i, a["title"][:34], b["title"][:34]))
        lines.append("")
        lines.append("- 正文交集：%.2f　类型：%s / %s　%s" % (
            contain, a["type"], b["type"], ("**有改口词：" + "、".join(hits) + "**") if hits else "没有明显的改口词"))
        lines.append("- 较早：%s（%s，重要度 %s）" % (older["title"], older["created"], older["imp"]))
        lines.append("  %s" % older["core"][:150])
        lines.append("- 较新：%s（%s，重要度 %s）" % (newer["title"], newer["created"], newer["imp"]))
        lines.append("  %s" % newer["core"][:150])
        lines.append("- 建议：若新的确实是改过口的结论，就把旧的标 `status: stale`（不删），并在这条里写一句「取代了哪条」")
        lines.append("")
    io.open(OUT, "w", encoding="utf-8").write("\n".join(lines))
    print("扫描 %d 条，可疑 %d 对 → %s" % (len(notes), len(pairs), OUT))


if __name__ == "__main__":
    main()
