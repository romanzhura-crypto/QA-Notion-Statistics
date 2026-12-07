#!/usr/bin/env python3
"""gantt-chain-append — авто-подстановка новой задачи в конец цепочки DEV на ганте.

Board #947, вариант A (политика Gantt-append v1, подтверждена Романом 2026-12-07):
- Якорь = задача того же DEV с максимальным End date среди всех задач DEV с датами
  (все релизы; даты читаем свежие в момент вставки).
- Кандидат Start = weekend-skip(End якоря) — стык вплотную (End = экскл. граница).
- Клампы: Start = max(кандидат; weekend-skip(сегодня); пн недели релиза WW.YYYY).
- Blocked by = задача-якорь (two-way relation сам заполнит Blocking на паре).
- Ручные правки приоритетнее: заполняются ТОЛЬКО пустые Start date / Blocked by.
- Идемпотентно: оба поля заполнены -> SKIP.

Режимы:
  --page <id>   обработать одну страницу (webhook / workflow_dispatch)
  --rescan      обработать все страницы с Release+DEV и пустыми Start date/Blocked by
  --dry         dry-run: показать PATCH без записи
  --datasource  id data source (по умолчанию TEST AI-Test ERP-Sprint)

Exit codes: 0 = ok/skip, 2 = конфиг/вход, 3 = ошибка API/верификации.
Audit: logs/gantt-chain-append.jsonl + JSON-суммарий в stdout.
"""
import argparse
import datetime as dt
import fcntl
import json
import os
import re
import sys
import urllib.error
import urllib.request

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG = os.path.join(BASE, "config", "notion.json")
AUDIT = os.path.join(BASE, "logs", "gantt-chain-append.jsonl")
LOCK = os.path.join(BASE, "config", ".gantt-chain.lock")

# TEST AI-Test ERP-Sprint (data_source); боевая Sprint: 2a8e17b6-8482-80b2-87ad-000b68f9d74e
DEFAULT_DS = "8ade17b6-8482-825d-9d87-8789ccdd1242"
NOTION = "https://api.notion.com/v1"
NOTION_VERSION = "2026-03-11"
RELEASE_RE = re.compile(r"^(\d{1,2})\.(\d{4})$")


def log(msg):
    print(msg, flush=True)


def api(method, path, body=None, token=None):
    req = urllib.request.Request(
        NOTION + path,
        data=json.dumps(body).encode() if body is not None else None,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Notion-Version": NOTION_VERSION,
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        detail = e.read().decode()[:300]
        raise RuntimeError(f"API {method} {path} -> {e.code}: {detail}") from e


def weekend_skip(d):
    """Сб -> пн (+2), вс -> пн (+1); будни без изменений."""
    if d.weekday() == 5:
        return d + dt.timedelta(days=2)
    if d.weekday() == 6:
        return d + dt.timedelta(days=1)
    return d


def release_monday(release_names):
    """Первая multi_select-значение вида WW.YYYY -> пн ISO-недели; иначе None."""
    for name in release_names or []:
        m = RELEASE_RE.match(name.strip())
        if m:
            ww, yyyy = int(m.group(1)), int(m.group(2))
            try:
                return dt.date.fromisocalendar(yyyy, ww, 1)
            except ValueError:
                continue
    return None


def prop_date(props, name):
    s = prop_dt(props, name)
    return dt.date.fromisoformat(s[:10]) if s else None


def prop_dt(props, name):
    """Полный ISO timestamp (с учётом tz) для сравнения End date с точностью до минуты."""
    raw = props.get(name) or {}
    if raw.get("type") == "formula":
        f = raw.get("formula") or {}
        v = (f.get("date") or {}) if f.get("type") == "date" else {}
    else:
        v = raw.get("date") or {}
    s = v.get("start")
    if not s:
        return None
    return s


def prop_title(props, name="Documentation"):
    return "".join(t.get("plain_text", "") for t in (props.get(name) or {}).get("title") or [])


def prop_select_name(props, name):
    v = (props.get(name) or {}).get("select") or {}
    return v.get("name")


def prop_release_names(props):
    return [r.get("name", "") for r in (props.get("Release") or {}).get("multi_select") or []]


def prop_relations(props, name):
    return [r["id"] for r in (props.get(name) or {}).get("relation") or []]


def _dt_key(s):
    """ISO-строка -> aware datetime в UTC для сравнения (даты без tz = UTC)."""
    d = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    return d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)


def find_anchor(token, ds_id, dev_name, exclude_id):
    """Задача DEV с максимальным End date (полный timestamp, даты заполнены). Любая, не только текущий релиз."""
    best = None  # (end_key_dt, end_iso, page_id, title)
    cursor = None
    while True:
        body = {
            "filter": {"property": "DEV", "select": {"equals": dev_name}},
            "page_size": 100,
        }
        if cursor:
            body["start_cursor"] = cursor
        res = api("POST", f"/data_sources/{ds_id}/query", body, token)
        for p in res.get("results", []):
            if p["id"] == exclude_id or p.get("in_trash") or p.get("archived"):
                continue
            props = p["properties"]
            start = prop_date(props, "Start date")
            end_iso = prop_dt(props, "End date")  # formula -> date
            if not start or not end_iso:
                continue
            key = _dt_key(end_iso)
            if best is None or key > best[0] or (key == best[0] and p["id"] > best[2]):
                best = (key, end_iso, p["id"], prop_title(props))
        if not res.get("has_more"):
            break
        cursor = res.get("next_cursor")
    return best


def rescan_targets(token, ds_id, since_days=30):
    """Новые/поздно заполненные: DEV+Release есть, Start date пуст. created_time за окно."""
    targets = []
    after = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=since_days)).isoformat()
    cursor = None
    while True:
        body = {
            "filter": {"and": [
                {"timestamp": "created_time", "created_time": {"after": after}},
            ]},
            "page_size": 100,
        }
        if cursor:
            body["start_cursor"] = cursor
        res = api("POST", f"/data_sources/{ds_id}/query", body, token)
        for p in res.get("results", []):
            if p.get("in_trash") or p.get("archived"):
                continue
            props = p["properties"]
            if not prop_release_names(props) or not prop_select_name(props, "DEV"):
                continue
            if not prop_date(props, "Start date"):
                targets.append(p["id"])
        if not res.get("has_more"):
            break
        cursor = res.get("next_cursor")
    return targets


def extract_page_id(raw):
    """Достать id страницы из payload Send webhook (формат не документирован, толерантно):
    page_id / id / page.id, URL страницы, иначе первый 32-символьный hex."""
    try:
        body = json.loads(raw) if isinstance(raw, str) else raw
    except Exception:
        body = None
    if isinstance(body, dict):
        for key in ("page_id", "id"):
            v = body.get(key)
            if isinstance(v, str) and re.fullmatch(r"[0-9a-fA-F]{32}", v.replace("-", "")):
                return v.replace("-", "").lower()
        page = body.get("page")
        if isinstance(page, dict) and isinstance(page.get("id"), str):
            return page["id"].replace("-", "").lower()
        for key in ("url", "page_url"):
            v = body.get(key)
            if isinstance(v, str):
                m = re.search(r"([0-9a-fA-F]{32})", v.replace("-", ""))
                if m:
                    return m.group(1).lower()
    m = re.search(r"([0-9a-fA-F]{32})", str(raw).replace("-", ""))
    return m.group(1).lower() if m else None


def process_page(token, ds_id, page_id, dry):
    res = {"page_id": page_id, "status": None}
    page = api("GET", f"/pages/{page_id}", None, token)
    props = page["properties"]
    res["title"] = prop_title(props)
    dev = prop_select_name(props, "DEV")
    releases = prop_release_names(props)
    start = prop_date(props, "Start date")
    blocked = prop_relations(props, "Blocked by")

    if not dev or not releases:
        res.update(status="skip_no_dev_or_release")
        return res
    if start:
        # Ручные правки приоритетнее: задача уже размещена — не трогаем.
        res.update(status="skip_manual_start")
        return res

    today_ws = weekend_skip(dt.date.today())
    rel_mon = release_monday(releases)

    # Якорь: если Blocked by уже выбран — старт от предшественника (среда цепочки);
    # иначе — конец существующего на ганте (append в конец, все релизы).
    anchor = None
    anchor_kind = None
    if blocked:
        prev = api("GET", f"/pages/{blocked[0]}", None, token)
        pprops = prev["properties"]
        pend_iso = prop_dt(pprops, "End date")
        if pend_iso:
            anchor = (pend_iso, blocked[0], prop_title(pprops))
            anchor_kind = "blocked_by"
        res["blocked_by"] = blocked[0]
    else:
        anchor = find_anchor(token, ds_id, dev, page_id)
        anchor_kind = "chain_end" if anchor else None

    patch = {}
    notes = []
    candidate = weekend_skip(dt.date.fromisoformat(anchor[0][:10])) if anchor else None  # End = экскл. граница -> первый свободный день
    clamped = today_ws
    if candidate and candidate > clamped:
        clamped = candidate
    if rel_mon and rel_mon > clamped:
        clamped = rel_mon
    patch["Start date"] = {"date": {"start": clamped.isoformat()}}
    res["start_date"] = clamped.isoformat()
    if rel_mon and clamped > weekend_skip(rel_mon + dt.timedelta(days=4)):
        notes.append(f"start_outside_release_week (release {releases}, start {clamped})")

    if not blocked and anchor:
        patch["Blocked by"] = {"relation": [{"id": anchor[2]}]}
        res["blocked_by"] = anchor[2]
        res["anchor_kind"] = anchor_kind
        res["anchor_title"] = anchor[3]
        res["anchor_end"] = anchor[1]

    res["patch"] = patch
    if dry:
        res["status"] = "dry_run"
        return res

    api("PATCH", f"/pages/{page_id}", {"properties": patch}, token)

    # Верификация
    check = api("GET", f"/pages/{page_id}", None, token)
    cprops = check["properties"]
    ok_start = ("Start date" not in patch) or (prop_date(cprops, "Start date") == dt.date.fromisoformat(res.get("start_date", "")))
    ok_block = ("Blocked by" not in patch) or (res.get("blocked_by") in prop_relations(cprops, "Blocked by"))
    if not (ok_start and ok_block):
        res.update(status="verify_failed", notes=notes)
        return res
    res.update(status="ok", notes=notes)
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--page")
    ap.add_argument("--payload-json", help="raw payload Send webhook -> извлечь page id")
    ap.add_argument("--rescan", action="store_true")
    ap.add_argument("--dry", action="store_true")
    ap.add_argument("--datasource", default=os.environ.get("GANTT_DS_ID", DEFAULT_DS))
    ap.add_argument("--since-days", type=int, default=30, help="окно created_time для --rescan")
    args = ap.parse_args()

    page = args.page
    if args.payload_json:
        page = extract_page_id(args.payload_json)
        if not page:
            log("ERROR: не удалось извлечь page id из payload")
            return 2
    if not page and not args.rescan:
        log("ERROR: нужен --page <id> / --payload-json / --rescan")
        return 2
    try:
        token = json.load(open(CONFIG))["token"]
    except Exception as e:
        log(f"ERROR: config {CONFIG}: {e}")
        return 2

    pages = [page] if page else rescan_targets(token, args.datasource, args.since_days)
    log(f"gantt-chain-append: datasource={args.datasource} pages={len(pages)} dry={args.dry}")

    results = []
    with open(LOCK, "a+") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        for pid in pages:
            try:
                r = process_page(token, args.datasource, pid, args.dry)
            except Exception as e:
                r = {"page_id": pid, "status": "error", "error": str(e)[:300]}
            results.append(r)
            log(json.dumps(r, ensure_ascii=False))
        if not args.dry:
            os.makedirs(os.path.dirname(AUDIT), exist_ok=True)
            with open(AUDIT, "a") as af:
                for r in results:
                    af.write(json.dumps({"ts": dt.datetime.now(dt.timezone.utc).isoformat(), **r}, ensure_ascii=False) + "\n")

    summary = {
        "datasource": args.datasource,
        "processed": len(results),
        "ok": sum(1 for r in results if r["status"] == "ok"),
        "dry_run": sum(1 for r in results if r["status"] == "dry_run"),
        "skipped": sum(1 for r in results if (r["status"] or "").startswith("skip")),
        "errors": sum(1 for r in results if r["status"] in ("error", "verify_failed")),
    }
    print(json.dumps({"summary": summary}, ensure_ascii=False))
    return 0 if summary["errors"] == 0 else 3


if __name__ == "__main__":
    sys.exit(main())