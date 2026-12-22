# -*- coding: utf-8 -*-
"""按"相关 × 重要 × 新近"翻记忆，而不是只认字。

用法：python recall.py "你随口说的一句话"
输出：前 8 条，带三项打分，方便核对为什么翻出它。
"""
import os, re, sys, math, datetime, json

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
VAULT = os.environ.get("STARMAP_VAULT") or os.path.join(_ROOT, "data", "vault")
SKIP_DIRS = {"Index", "History", "Inbox", ".obsidian", ".dsh-memory", "Companion", "Reminders"}
SKIP_FILES = {"README.md", "Memory Home.md"}
HALF_LIFE_DAYS = 30.0     # 记忆的"半衰期"：30 天后新近分减半
W_REL, W_IMP, W_REC = 0.55, 0.30, 0.15
TOUCHES = {}


def norm(s):
    s = re.sub(r"<!--.*?-->", " ", s, flags=re.S)
    s = re.sub(r"[\s\u3000]+", "", s)
    s = re.sub(r"[\W_]+", "", s)
    return s


def bigrams(s):
    return {s[i:i + 2] for i in range(len(s) - 1)} if len(s) > 1 else set()


def front(text):
    m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    if not m:
        return {}, text
    fm = {}
    for line in m.group(1).splitlines():
        if ":" in line and not line.startswith(" "):
            k, v = line.split(":", 1)
            fm[k.strip()] = v.strip().strip('"')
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
                raw = open(p, encoding="utf-8").read()
            except Exception:
                continue
            fm, body = front(raw)
            if "id" not in fm or fm.get("status", "active") != "active":
                continue
            m2 = re.search(r"##\s*核心内容\s*(.*?)(?=\n##\s|\Z)", body, re.S)
            text = norm(m2.group(1) if m2 else body)
            try:
                imp = float(re.sub(r"[^\d.]", "", str(fm.get("importance", "50"))) or 50)
            except Exception:
                imp = 50.0
            created = fm.get("created_at", "")[:10]
            try:
                days = (datetime.date.today() - datetime.date.fromisoformat(created)).days
            except Exception:
                days = 180
            out.append({
                "id": fm["id"], "title": fm.get("title", fn[:-3]), "type": fm.get("type", ""),
                "text": text, "title_n": norm(fm.get("title", "")),
                "imp": max(0.0, min(100.0, imp)), "days": max(0, days),
                "created": created, "file": p,
            })
    return out


def recency(days):
    return 0.5 ** (days / HALF_LIFE_DAYS)


def load_touches():
    """读过 recall_log.json 里每条上次被翻到的日期。"""
    if not os.path.exists(LOG):
        return {}
    try:
        raw = json.load(open(LOG, encoding="utf-8"))
    except Exception:
        return {}
    touches = raw.get("touches", raw) or {}
    return {k: v for k, v in touches.items() if isinstance(v, dict)}


def revive(idle_days, imp):
    """久没被想起、但当时重要的，给一点"回去看一眼"的加权。

    idle 越长加得越多，但有上限；重要度越高加得越多（琐事不抢前排）。
    只在本就相关的记忆之间比较，不会把不相关的顶上来。
    """
    if idle_days <= 0:
        return 0.0, 0.0
    half = 10.0 + 0.20 * imp            # 和星图里变淡用的是同一个半衰期
    stale = min(1.6, idle_days / half)
    return stale, 0.30 * stale * (imp / 100.0)


def rank(notes, q):
    qb = bigrams(norm(q))
    rows = []
    for n in notes:
        tb = bigrams(n["text"]) | bigrams(n["title_n"])
        inter = len(qb & tb)
        rel = inter / max(1, len(qb))            # 查询里有多少被这条覆盖
        if rel <= 0:
            continue                              # 不相关就别用"重要"硬顶上来
        rec = recency(n["days"])
        imp = n["imp"] / 100.0
        base = W_REL * rel + W_IMP * imp + W_REC * rec
        # 多久没被翻到（看上次翻的日子，不看创建日）
        touch = TOUCHES.get(n["id"], {})
        last = max(n["created"] or "0000-00-00", str(touch.get("last", ""))[:10])
        try:
            idle = max(0, (datetime.date.today() - datetime.date.fromisoformat(last)).days)
        except Exception:
            idle = n["days"]
        stale, boost = revive(idle, n["imp"])
        n["idle"], n["stale"] = idle, stale
        s = base * (1.0 + boost)
        rows.append((s, rel, imp, rec, n))
    rows.sort(key=lambda x: -x[0])
    return rows


LOG = os.environ.get("STARMAP_LOG") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "recall_log.json")


def log_touch(rows):
    """被翻到就记账：记下今天翻到了哪几条，供星图算"多久没被想起"。"""
    today = datetime.date.today().isoformat()
    data = {"touches": {}}
    if os.path.exists(LOG):
        try:
            data = json.load(open(LOG, encoding="utf-8"))
        except Exception:
            pass
    touches = data.setdefault("touches", {})
    for _s, _rel, _imp, _rec, n in rows:
        rec = touches.setdefault(n["id"], {"last": today, "n": 0})
        rec["last"] = today
        rec["n"] = int(rec.get("n", 0)) + 1
    data["updated"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    tmp = LOG + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, LOG)


def main():
    if len(sys.argv) < 2:
        print('用法：python recall.py "一句话"')
        return
    q = sys.argv[1]
    notes = load()
    global TOUCHES
    TOUCHES = load_touches()
    rows = rank(notes, q)[:8]
    print("查询：%s   库内 %d 条\n" % (q, len(notes)))
    for i, (s, rel, imp, rec, n) in enumerate(rows, 1):
        tail = "  ↑%d 天没翻到，提上来" % n["idle"] if n.get("stale", 0) >= 0.5 else ""
        print("%d. %.3f  相关%.2f 重要%.2f 新近%.2f   %s%s" % (i, s, rel, imp, rec, n["title"][:40], tail))
        print("   %s  %s  %s" % (n["type"], n["created"], n["id"]))
    if not rows:
        print("（没有相关记忆）")
    else:
        log_touch(rows)


if __name__ == "__main__":
    main()
