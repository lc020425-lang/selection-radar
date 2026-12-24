"""Temu US weekly transport for Yingdao. Python 3.10+, standard library only."""
import json
import re
import threading
import urllib.error
import urllib.parse
import urllib.request

_HEARTBEAT_SECONDS = 45
_sessions = {}
_lock = threading.Lock()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class _ReadTimeout(Exception):
    pass


def _post(hub, token, action, body):
    try:
        u = urllib.parse.urlsplit(hub)
        valid = (u.scheme == "https" or
                 (u.scheme == "http" and u.hostname in ("localhost", "127.0.0.1")))
        if (not valid or not u.hostname or u.username is not None or u.query or u.fragment
                or u.path not in ("", "/") or not re.fullmatch(r"[\w-]{32,128}", token, re.ASCII)):
            raise ValueError()
        request = urllib.request.Request(
            hub.rstrip("/") + "/api/weekly/yingdao/" + action,
            data=json.dumps(body, allow_nan=False).encode(),
            headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
        with opener.open(request, timeout=30) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"weekly HTTP {exc.code}") from None
    except TimeoutError:
        raise _ReadTimeout("weekly response timeout") from None
    except Exception:
        raise RuntimeError("weekly transport or configuration error") from None


def _lease(task):
    return {k: task[k] for k in ("runId", "trackId", "weekStart", "leaseId")}


def _stop(task):
    with _lock:
        session = _sessions.pop(task["leaseId"], None)
    if session:
        event, thread = session
        event.set()
        thread.join(timeout=32)
        if thread.is_alive():
            raise RuntimeError("heartbeat still pending")


def heartbeat_temu_task(hub_url: str, token: str, task: dict) -> dict:
    if task.get("invalid"):
        raise RuntimeError("lease invalid")
    try:
        result = _post(hub_url, token, "heartbeat", _lease(task))
        task["expiresAt"] = result["expiresAt"]
        return {"ok": True, "expiresAt": task["expiresAt"]}
    except Exception:
        task["invalid"] = True
        raise


def claim_temu_task(hub_url: str, token: str, start_background_heartbeat: bool = True) -> dict | None:
    response = _post(hub_url, token, "claim", {
        "excludePlatforms": ["amazon", "ebay", "mercadolibre", "walmart"]})
    job = response["task"]
    if job is None:
        return None
    spec = job["spec"]
    if spec["platform"] != "temu" or spec["site"] != "US":
        raise RuntimeError("unexpected weekly market")
    task = {**_lease(job), "expiresAt": job["expiresAt"],
            **{k: spec[k] for k in ("url", "expected", "maxPages", "site", "kind", "shopKey")}}
    if start_background_heartbeat:
        event = threading.Event()

        def renew():
            try:
                while not event.wait(_HEARTBEAT_SECONDS):
                    heartbeat_temu_task(hub_url, token, task)
            except Exception:
                task["invalid"] = True
            finally:
                with _lock:
                    _sessions.pop(task["leaseId"], None)

        thread = threading.Thread(target=renew, daemon=True)
        with _lock:
            _sessions[task["leaseId"]] = event, thread
            thread.start()
    return task


def _text(value, limit):
    # Zod measures UTF-16 code units.
    return str(value if value is not None else "").replace("\0", "").strip().encode(
        "utf-16-le", "ignore")[:2 * limit].decode("utf-16-le", "ignore")


def _url(raw, base):
    if not raw:
        return None
    try:
        u = urllib.parse.urlsplit(urllib.parse.urljoin(base, str(raw).strip()))
        if u.scheme not in ("http", "https") or not u.hostname or "\\" in u.netloc:
            return None
        netloc = u.netloc.rsplit("@", 1)[-1]
        if any(c.isspace() for c in netloc):
            return None
        result = urllib.parse.urlunsplit(("https", netloc, u.path, u.query, ""))
        return result if _text(result, 2000) == result else None
    except ValueError:
        return None


def _number(value, maximum):
    try:
        n = float(str(value).strip().replace(",", ""))
        return n if 0 <= n <= maximum else None
    except ValueError:
        return None


def _money(value):
    raw = str(value).strip()
    if not re.fullmatch(r"\$?\s*(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?", raw):
        return None
    amount = _number(raw.lstrip("$"), 999999999999)
    return {"amount": amount, "currency": "USD"} if amount is not None else None


def _sold(raw):
    match = re.fullmatch(r"(\d[\d,]*(?:\.\d+)?)\s*([kKmM]?)\s*(\+?)\s*(?:sold)?", raw, re.I)
    if not match:
        return None
    number, suffix, plus = match.groups()
    value = _number(number, 2147483647)
    if value is None:
        return None
    value *= {"k": 1000, "m": 1000000, "": 1}[suffix.lower()]
    if not value.is_integer() or value > 2147483647:
        return None
    return {"value": int(value), "precision": "approx" if suffix or plus else "exact",
            "capped": bool(plus), "raw": _text(raw, 120)}


def normalize_temu_items(raw_items: list[dict], expected: int,
                         base_url: str = "https://www.temu.com") -> list[dict]:
    if not 1 <= expected <= 1000:
        raise ValueError("invalid expected")
    result, seen, pages = [], set(), {}
    ordered = []
    for row in raw_items:
        if not isinstance(row, dict):
            continue
        position = row.get("position")
        page = row.get("page") or (position.get("page") if isinstance(position, dict) else 1)
        ordered.append((int(_number(page, 1000) or 1), row))
    for page, row in sorted(ordered, key=lambda pair: pair[0]):
        url = _url(row.get("url") or row.get("link"), base_url)
        key = next((_text(row.get(k), 65) for k in ("externalId", "goodsId", "goods_id")
                    if _text(row.get(k), 65)), "")
        if not key:
            match = re.search(r"(?:-g-(\d+)\.html|[?&]goods_id=(\d+))", url or "")
            key = (match.group(1) or match.group(2)) if match else ""
        title = _text(row.get("title"), 1000)
        if not title or not key or key in seen or key != _text(key, 64):
            continue
        seen.add(key)
        price, original = _money(row.get("price")), _money(row.get("listPrice"))
        if original and price and original["amount"] <= price["amount"]:
            original = None
        tip = _text(row.get("salesTip") or row.get("sold"), 200)
        shop = row.get("shop")
        if isinstance(shop, dict):
            seller = shop.get("sellerType")
            shop = {"id": _text(shop.get("id"), 128) or None, "name": _text(shop.get("name"), 255) or None,
                    "sellerType": seller if seller in ("platform", "third_party", "full_managed",
                                                       "semi_managed", "unknown") else None}
        else:
            shop = {"id": None, "name": _text(shop, 255), "sellerType": None} if shop else None
        badges = row.get("badges")
        reviews = _number(row.get("reviews"), 2147483647)
        index = pages.setdefault(page, 0)
        pages[page] += 1
        result.append({
            "externalId": key, "title": title, "url": url, "image": _url(row.get("image"), base_url),
            "price": price, "listPrice": original, "sold": _sold(tip), "recentSold": None,
            "reviews": int(reviews) if reviews is not None and reviews.is_integer() else None,
            "rating": _number(row.get("rating"), 5), "stock": None,
            "sponsored": str(row.get("sponsored")).lower() in ("true", "1", "yes"),
            "position": {"page": len(pages), "index": index}, "depth": "list", "listedAt": None,
            "shop": shop, "categoryPath": None,
            "badges": [_text(b, 120) for b in badges[:20]] if isinstance(badges, list) else [],
            "ext": {"salesTip": tip} if tip else {},
        })
        if len(result) == expected:
            break
    return result


def fail_temu_task(hub_url: str, token: str, task: dict, reason_code: str = "rpa_abort",
                   permanent: bool = False) -> dict:
    _stop(task)
    if task.get("invalid"):
        raise RuntimeError("lease invalid")
    if not re.fullmatch("[a-z0-9_:-]{1,64}", reason_code):
        raise ValueError("invalid reason code")
    return _post(hub_url, token, "fail", {**_lease(task), "reasonCode": reason_code,
                                          "permanent": permanent})


def submit_temu_task(hub_url: str, token: str, task: dict, raw_items: list[dict],
                     source: str = "dom", list_exhausted: bool = False) -> dict:
    _stop(task)
    heartbeat_temu_task(hub_url, token, task)
    expected = int(task["expected"])
    items = normalize_temu_items(raw_items, expected)
    if len(items) != expected and not (list_exhausted and len(items) >= min(20, expected)):
        fail_temu_task(hub_url, token, task, "insufficient_items")
        return {"ok": False, "action": "failed", "count": len(items), "expected": expected}
    body = {**_lease(task), "platform": "temu", "site": task["site"], "pageUrl": task["url"],
            "source": source, "complete": True, "exhausted": len(items) < expected, "items": items}
    try:
        receipt = _post(hub_url, token, "ingest", body)
    except _ReadTimeout:
        receipt = _post(hub_url, token, "ingest", body)
    if receipt.get("ok") is not True:
        raise RuntimeError("missing receipt")
    return {"ok": True, "action": "published", "count": len(items)}
