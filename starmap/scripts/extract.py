# -*- coding: utf-8 -*-
"""把 DSH 长期记忆仓库里的 Markdown 笔记抽成星图数据。"""
import json, os, re, sys, hashlib
import datetime as dt
from datetime import datetime

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
VAULT = os.environ.get("STARMAP_VAULT") or os.path.join(_ROOT, "data", "vault")
OUT = os.environ.get("STARMAP_OUT") or os.path.join(_HERE, "data.js")
RECALL_LOG = os.environ.get("STARMAP_LOG") or os.path.join(_HERE, "recall_log.json")
# agent-soul 自己的数据目录：只读，用来算侧栏「TA此刻」的 最近动静 / 最近心情。
SOUL_DIR = os.environ.get("STARMAP_SOUL") or os.path.join(_ROOT, "data")
SKIP_FILES = {"README.md", "Memory Home.md"}
SKIP_DIRS = {"Index", "History", "Conflicts", "Inbox", "Archive", ".obsidian", ".dsh-memory", "Companion", "Reminders"}

# 2026-12-13 质检补丁（测试三·渲染压力）：
# 共享标签全连接是 O(n²)（一个 tag 下 100 条 = 4950 根线）。
# ① 只给"重要度/鲜活度达标"的节点之间连标签线（分数阈值过滤）；
# ② 单个标签下的节点数超限时不全连接，只连到该标签里分数最高的若干条；
# ③ 全局兜底：边数上限直接截断，保证前端永不因线太多卡死。
EDGE_MIN_IMPORTANCE = int(os.environ.get("STARMAP_EDGE_MIN_IMPORTANCE") or 60)
EDGE_TAG_MAX_NODES = int(os.environ.get("STARMAP_EDGE_TAG_MAX_NODES") or 40)
EDGE_HARD_CAP = int(os.environ.get("STARMAP_EDGE_HARD_CAP") or 3000)


def parse_front(text):
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n", text, re.S)
    if not m:
        return {}, text
    head, body = m.group(1), text[m.end():]
    meta, key, listbuf = {}, None, []
    for line in head.splitlines():
        if re.match(r"^\s*-\s+", line) and key:
            listbuf.append(line.strip()[1:].strip())
            continue
        if listbuf and key:
            meta[key] = listbuf
            listbuf = []
        mm = re.match(r"^([A-Za-z_]+):\s*(.*)$", line)
        if mm:
            key = mm.group(1)
            val = mm.group(2).strip()
            if val:
                meta[key] = val
    if listbuf and key:
        meta[key] = listbuf
    return meta, body

def load_touches():
    if not os.path.exists(RECALL_LOG):
        return {}
    try:
        return json.load(open(RECALL_LOG, encoding="utf-8")).get("touches", {})
    except Exception:
        return {}


def fade_of(created, importance, touched, pinned=False):
    """多久没被想起 → 亮度。
    半衰期随重要度变长（14 天 ~ 44 天）：重要的东西掉得慢。
    只淡到 0.42，不到零——没翻到过不等于忘了。
    pinned（身份级记忆）：永不衰减，恒为满亮度、不漂移。"""
    if pinned:
        return 0, 1.0, 0.0
    today = dt.date.today()
    try:
        c = dt.date.fromisoformat((created or "")[:10])
    except Exception:
        c = today
    last = c
    if touched and touched.get("last"):
        try:
            last = dt.date.fromisoformat(touched["last"][:10])
        except Exception:
            last = c
    last = max(last, c)
    idle = max(0, (today - last).days)
    half = 10.0 + 0.20 * max(0, min(100, importance))
    fade = 0.5 ** (idle / half)
    bright = round(0.30 + 0.70 * fade, 3)
    drift = round(0.09 * (1 - fade), 3)
    return idle, bright, drift


def build_pulse(nodes):
    """「TA此刻」面板要的几项（2026-12-18 用户定）：
    - todayNew：今天新记了几张记忆卡（只算记忆卡，心情/闲逛/运行状态不算）
    - lastActivityMs：TA最近一次写自己数据的时间（取几份状态文件里最新的一次修改）
    - latestFeeling：最近一条心情卡（soulId / 心情词 / 一句话 / 时间）
    全是只读，不改 agent-soul 任何东西。"""
    today_s = dt.date.today().isoformat()
    # 今天记了几张卡：直接数 agent-soul 记忆库里 lastSeen 是今天、且确实有记忆卡的条目
    # （星图里卡的 created 是投影日期，靠不住；心情/闲逛/运行状态不算卡）
    today_new = 0
    try:
        with open(os.path.join(SOUL_DIR, "memory", "index.json"), encoding="utf-8") as f:
            store = json.load(f)
        for it in (store.get("items") or []):
            if str(it.get("lastSeen") or "")[:10] == today_s:
                today_new += 1
    except Exception:
        pass
    # 最近动静：TA自己会写的几份状态文件（trigger/remember-cue 这类每轮都动的系统文件不算）
    cands = ["memory/index.json", "feeling/index.json", "wander/index.json",
             "review/index.json", "persona/index.json", "sleep/state.json",
             "diary/index.json"]
    latest_ms, latest_src = 0, ""
    for rel in cands:
        p = os.path.join(SOUL_DIR, *rel.split("/"))
        try:
            t = os.path.getmtime(p)
        except OSError:
            continue
        if t * 1000 > latest_ms:
            latest_ms, latest_src = int(t * 1000), rel
    latest_feel = None
    try:
        with open(os.path.join(SOUL_DIR, "feeling", "index.json"), encoding="utf-8") as f:
            fj = json.load(f)
        items = [it for it in (fj.get("items") or []) if it.get("recordedAt")]
        if items:
            it = max(items, key=lambda x: x.get("recordedAt") or "")
            latest_feel = {
                "soulId": it.get("id") or "",
                "mood": it.get("mood") or "",
                "content": (it.get("content") or "")[:60],
                "at": it.get("recordedAt") or "",
            }
    except Exception:
        pass
    return {"today": today_s, "todayNew": today_new,
            "lastActivityMs": latest_ms, "lastActivitySrc": latest_src,
            "latestFeeling": latest_feel}


def main():
    touches = load_touches()
    nodes = []
    for root, dirs, files in os.walk(VAULT):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for fn in files:
            if not fn.endswith(".md"):
                continue
            p = os.path.join(root, fn)
            rel = os.path.relpath(p, VAULT).replace("\\", "/")
            try:
                raw = open(p, encoding="utf-8").read()
            except Exception:
                continue
            meta, body = parse_front(raw)
            if "id" not in meta:
                continue
            status = (meta.get("status") or "active").strip().lower()
            if status != "active":
                continue
            title = (meta.get("title") or os.path.splitext(fn)[0]).strip()
            tags = meta.get("tags") or []
            if isinstance(tags, str):
                tags = [t.strip() for t in tags.split(",") if t.strip()]
            m = re.search(r"##\s*核心内容\s*\n+(.*?)(?:\n##|\Z)", body, re.S)
            core = (m.group(1) if m else body).strip()
            core = re.sub(r"<!--.*?-->", "", core, flags=re.S).strip()
            links = re.findall(r"\[\[([^\]]+)\]\]", body)
            try:
                # 2026-12-18：agent-soul 投影过来的 importance 常是小数（如 83.87），
                # 原来 int() 直接失败退回 50，旧卡既不参与连线、列表里排序也掉到底。
                imp = int(round(float(meta.get("importance") or 50)))
            except Exception:
                imp = 50
            pinned = str(meta.get("pinned", "")).lower() == "true"
            idle, bright, drift = fade_of((meta.get("created_at") or "")[:10], imp, touches.get(meta.get("id") or ""), pinned)
            # 统一衰减口径：agent-soul 投影过来的记忆带 soul_score / soul_last_seen，
            # 它是 agent-soul 里的真实鲜活度（唯一真相）。直接拿来当亮度，
            # 不再用星图自己的半衰期公式重算——两者从此是同一个数。
            if meta.get("soul_score") is not None:
                try:
                    sv = max(0.0, min(100.0, float(meta["soul_score"])))
                    bright = round(sv / 100.0, 3)
                    last = (meta.get("soul_last_seen") or (meta.get("created_at") or ""))[:10]
                    try:
                        idle = max(0, (dt.date.today() - dt.date.fromisoformat(last)).days)
                    except Exception:
                        pass
                    drift = round(0.09 * (1 - bright), 3)
                except Exception:
                    pass
            # 2026-12-18 细分类（只给星图显示用，不改 frontmatter 的 type）：
            # 记忆卡按卡片自己的 kind（tags 第三项）细分：profile/lesson/experience/trace/note…
            # 其余投影卡按 soul_kind 细分：feeling/wander/drive/emotion/intervention/persona/belief/runtime。
            soul_kind = (meta.get("soul_kind") or "").strip()
            fine = (meta.get("type") or "memory").strip()
            if soul_kind == "memory":
                fixed = {"agent-soul", "memory", "identity", "decayable"}
                cand = [t for t in tags if t not in fixed]
                fine = cand[0] if cand else "note"
            elif soul_kind:
                fine = "runtime" if soul_kind.startswith("runtime") else soul_kind
            # 2026-12-18 主体归属（谁的卡）：记忆卡读 soul_who（user=用户 / me=TA / us=彼此，缺省算用户）；
            # 心情、闲逛、目标这类投影卡本来就是TA自己的；星图原生笔记无法判断，留 unknown。
            if soul_kind == "memory":
                subject = (meta.get("soul_who") or "").strip().lower()
                if subject not in ("user", "me", "us"):
                    subject = "user"
            elif soul_kind:
                subject = "me"
            else:
                subject = "unknown"
            node = {
                "id": meta.get("id") or hashlib.md5(rel.encode()).hexdigest()[:12],
                "title": title,
                "type": (meta.get("type") or "memory").strip(),
                "fineType": fine,
                "subject": subject,
                "status": status,
                "tags": tags,
                "importance": imp,
                "pinned": pinned,
                "mood": (meta.get("mood") or "").strip(),
                "created": (meta.get("created_at") or "")[:10],
                "idleDays": idle,
                "bright": bright,
                "drift": drift,
                "core": core[:600],
                "links": links,
                "file": rel,
                # agent-soul 的真实卡片身份与“相关记忆”id（只用于画真关联的线，页面不显示）
                "soulId": (meta.get("soul_id") or "").strip(),
                "soulRelated": meta.get("soul_related") or [],
            }
            # 运行时状态节点：把 agent-soul 投影过来的实时字段带进 data.js，
            # 网页侧栏的"状态卡"直接读这个 runtime 块。
            if meta.get("runtime_kind"):
                try:
                    node["runtimeCount"] = int(meta.get("runtime_count") or 0)
                except Exception:
                    node["runtimeCount"] = 0
                node["runtimeKind"] = meta.get("runtime_kind")
                node["asleep"] = str(meta.get("asleep", "")).lower() == "true"
                # 2026-12-18：运行状态不是记忆——页面只拿它喂侧栏「运行状态」那张实时卡，
                # 不再进类型分布、主体人数、节点列表和星图（页面见 rebuildNodes 过滤）。
                node["runtimeOnly"] = True
            nodes.append(node)
    # 同标题只留最新的一条（旧副本、重复存档不再各画一颗星）
    best, order = {}, []
    for n in nodes:
        key = re.sub(r"\s+", " ", (n["title"] or "").strip()) or n["id"]
        cur = best.get(key)
        if cur is None:
            order.append(key)
            best[key] = n
        elif (n["created"], n["importance"]) > (cur["created"], cur["importance"]):
            best[key] = n
    nodes = [best[k] for k in order]

    # 边：只认“真关联”（2026-12-18 用户定稿）——agent-soul 卡片上挂的相关记忆（soul_related，双向去重）
    # + 星图原生正文双链。不再按共享标签全连接：agent-soul/memory/decayable 这类通用标签
    # 会把所有卡糊成一团，不代表“想到 A 就想到 B”。
    by_title = {n["title"]: n["id"] for n in nodes}
    by_soul = {n["soulId"]: n["id"] for n in nodes if n.get("soulId")}
    edges, seen = [], set()
    def add(a, b, kind):
        if a == b:
            return
        key = tuple(sorted([a, b])) + (kind,)
        if key in seen:
            return
        seen.add(key)
        edges.append({"a": a, "b": b, "kind": kind})
    for n in nodes:
        rel = n.get("soulRelated") or []
        if isinstance(rel, str):
            rel = [rel]
        for sid in rel:
            tgt = by_soul.get(str(sid).strip())
            if tgt:
                add(n["id"], tgt, "link")
        for lt in n["links"]:
            if lt in by_title:
                add(n["id"], by_title[lt], "link")
    # 心情时间轴：最近 30 天，每天按当天记下的心情汇总
    # 2026-12-22：feeling 的 created 是投影日，可能比真实记录晚一天；优先用 soulId 里 feel_<毫秒> 的真实日期，解析不到退回 created。
    timeline = []
    import datetime as _dt
    today = _dt.date.today()
    def _mood_day(n):
        m = re.match(r"^feel_(\d{10,})", str(n.get("soulId") or ""))
        if m:
            try:
                return datetime.fromtimestamp(int(m.group(1)) / 1000.0).strftime("%Y-%m-%d")
            except Exception:
                pass
        return (n.get("created") or "")[:10]
    for k in range(29, -1, -1):
        d = (today - _dt.timedelta(days=k)).isoformat()
        counts = {}
        for n in nodes:
            if _mood_day(n) == d and n.get("mood"):
                counts[n["mood"]] = counts.get(n["mood"], 0) + 1
        top = max(counts.items(), key=lambda kv: kv[1])[0] if counts else ""
        timeline.append({"d": d, "mood": top, "n": sum(counts.values())})

    out = {"generated": datetime.now().strftime("%Y-%m-%d %H:%M"), "nodes": nodes, "edges": edges,
           "timeline": timeline, "pulse": build_pulse(nodes)}
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        f.write("window.STARMAP_DATA = ")
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write(";\n")
    print("nodes=%d edges=%d -> %s" % (len(nodes), len(edges), OUT))

if __name__ == "__main__":
    main()
