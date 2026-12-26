#!/usr/bin/env python3
"""Receipt parser and read-only Lidl Plus API helpers, adapted from v5.
Python 3.10+; no external dependencies. Read-only unofficial API.
"""
import base64
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from collections import defaultdict
import re
import sqlite3
import datetime
import hashlib
import http.client
import socket
import ssl
import time
from html.parser import HTMLParser
import json
from pathlib import Path
import secrets
import urllib.error
import urllib.parse
import urllib.request

AUTH = "https://accounts.lidl.com/connect/authorize"
TOKEN = "https://accounts.lidl.com/connect/token"
TICKETS = "https://tickets.lidlplus.com/api"
CLIENT_ID = "LidlPlusNativeClient"
REDIRECT = "com.lidlplus.app://callback"
COUNTRY = "DE"
LANGUAGE = "de"
APP_VERSION = "17.9.3"  # API version reported by the community reference (Sep 2026).
OUTPUT_BASE = Path(__file__).resolve().parent


class TestError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(NoRedirect())


def connection_diagnostic(error):
    """Report only technical codes/types; do not include secret URLs or bodies."""
    reason = error.reason if isinstance(error, urllib.error.URLError) else error
    name = type(reason).__name__
    if isinstance(reason, ssl.SSLCertVerificationError):
        return f"TLS certificate verification failed ({name}, verify_code={reason.verify_code})"
    if isinstance(reason, ssl.SSLError):
        return f"TLS error ({name})"
    if isinstance(reason, (TimeoutError, socket.timeout)):
        return f"Timeout ({name})"
    if isinstance(reason, socket.gaierror):
        return f"DNS error ({name}, errno={reason.errno})"
    if isinstance(reason, http.client.RemoteDisconnected):
        return f"Remote server closed the connection ({name})"
    if isinstance(reason, ConnectionResetError):
        return f"Connection reset ({name}, errno={reason.errno})"
    if isinstance(reason, ConnectionRefusedError):
        return f"Connection refused ({name}, errno={reason.errno})"
    if isinstance(reason, http.client.HTTPException):
        return f"HTTP protocol error ({name})"
    if isinstance(reason, OSError):
        return f"Network/OS error ({name}, errno={reason.errno}, winerror={getattr(reason, 'winerror', None)})"
    return f"Connection error ({name})"


OAUTH_ERRORS = {
    "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client",
    "unsupported_grant_type", "invalid_scope", "access_denied", "server_error",
    "temporarily_unavailable", "interaction_required", "login_required",
}


def http_json(url, headers, form=None):
    data = urllib.parse.urlencode(form).encode("utf-8") if form is not None else None
    method = "POST" if data is not None else "GET"
    target = urllib.parse.urlsplit(url)
    # Do not log full URLs, even for receipts, so that IDs remain private.
    endpoint = "/connect/token" if url == TOKEN else (
        "/api/v2/DE/tickets" if "/v2/" in target.path else "/api/v3/DE/tickets/[id]"
    )
    label = f"{method} {target.hostname}{endpoint}"
    print(f"Запрос: {label} (тайм-аут 45 с)", flush=True)
    started = time.monotonic()
    stage = "ожидание HTTP-заголовков"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with OPENER.open(request, timeout=45) as response:
            print(f"HTTP {response.status} за {time.monotonic()-started:.1f} с", flush=True)
            stage = "чтение ответа"
            raw = response.read()
        return json.loads(raw), raw
    except urllib.error.HTTPError as error:
        print(f"Диагностика: {label} -> HTTP {error.code}, {time.monotonic()-started:.1f} с", flush=True)
        if error.code == 400 and url == TOKEN:
            try:
                payload = json.loads(error.read(4096))
                err = payload.get("error") if isinstance(payload, dict) else None
                if isinstance(err, str) and err in OAUTH_ERRORS:
                    print(f"OAuth error: {err}", flush=True)
            except Exception:
                pass  # do not print the response body
        if error.code == 429:
            raise TestError("HTTP 429: сервер ограничил запросы. Остановка; попробуй позже.") from None
        if error.code in (401, 403):
            raise TestError(f"HTTP {error.code}: доступ отклонён. Остановка без повторных попыток.") from None
        raise TestError(f"HTTP {error.code}: запрос не принят сервером.") from None
    except (urllib.error.URLError, OSError, http.client.HTTPException) as error:
        print(f"Диагностика: {label} | {stage} | {time.monotonic()-started:.1f} с", flush=True)
        print(f"Причина: {connection_diagnostic(error)}", flush=True)
        raise TestError("Запрос завершился сетевой ошибкой. Повторных запросов не было.") from None
    except (ValueError, UnicodeError):
        raise TestError("Ответ сервера не является корректным JSON.") from None


def build_login():
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(
        hashlib.sha256(verifier.encode("ascii")).digest()
    ).decode("ascii").rstrip("=")
    state = secrets.token_urlsafe(32)
    url = AUTH + "?" + urllib.parse.urlencode({
        "client_id": CLIENT_ID,
        "redirect_uri": REDIRECT,
        "response_type": "code",
        "scope": "openid profile offline_access lpprofile lpapis",
        "state": state,
        "nonce": secrets.token_urlsafe(32),
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "Country": COUNTRY,
        "language": "de-DE",
        "force": "false",
        "track": "false",
    })
    return url, verifier, state


def parse_callback(callback, state):
    parsed = urllib.parse.urlsplit(callback.strip().strip('"'))
    if (parsed.scheme, parsed.netloc, parsed.path) != ("com.lidlplus.app", "callback", ""):
        raise TestError("Нужен полный URL com.lidlplus.app://callback?code=...&state=...")
    params = urllib.parse.parse_qs(parsed.query)
    states = params.get("state", [])
    if len(states) != 1 or not secrets.compare_digest(states[0], state):
        raise TestError("State не совпадает. Запусти программу заново и используй свежую ссылку.")
    codes = params.get("code", [])
    if len(codes) != 1 or not codes[0] or params.get("error"):
        raise TestError("Код авторизации отсутствует. Проверь, что вход завершился успешно.")
    return codes[0]


def get_ticket(token, path):
    return http_json(TICKETS + path, {
        "Authorization": "Bearer " + token,
        "Accept": "application/json",
        "App-Version": APP_VERSION,
        "Operating-System": "Android",
        "App": "com.lidl.eci.lidlplus",
        "Accept-Language": LANGUAGE,
    })


def extract_list(payload):
    if isinstance(payload, list):
        records = payload
    elif isinstance(payload, dict):
        records = next((payload[k] for k in ("tickets", "items", "data", "results")
                        if isinstance(payload.get(k), list)), None)
    else:
        records = None
    if records is None:
        raise TestError("Неизвестный формат списка чеков.")
    return [r for r in records if isinstance(r, dict) and r.get("id")]



# ---------- Receipt parser ----------
MONEY_END = re.compile(r"([-+]?(?:\d{1,3}(?:\.\d{3})+|\d+),\d{2}|[-+]?\d+\.\d{2})\s*(?:[A-Z])?\s*$")
LINE_ID = re.compile(r"^purchase_list_line_(\d+)$")
WEIGHT_CONT = re.compile(r"^\d+(?:[,.]\d+)?\s*kg\s*[x×]\s*\d+(?:[,.]\d+)?\s*EUR\s*/\s*kg\s*$",re.I)
DEPOSIT_CONT = re.compile(r"^-?\d+(?:[,.]\d+)?\s*[x×]\s*\d+(?:[,.]\d+)?\s*$",re.I)
KNOWN_DISCOUNTS = {"preisvorteil","lidl plus rabatt","rabattaktion"}


def decimal_value(value):
    text = str(value).strip().replace("\u00a0", "").replace(" ", "")
    if "," in text:
        text = text.replace(".", "").replace(",", ".")
    result = Decimal(text)
    if not result.is_finite():
        raise ValueError("nonfinite number")
    return result


def cents(value):
    return int((decimal_value(value) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def euros(value):
    return "" if value is None else format(Decimal(value) / 100, ".2f")


def quantity(value):
    d = decimal_value(value)
    if not d:
        raise ValueError("zero quantity")
    return format(d, "f")


def price_each(total_cents, qty):
    if not qty or Decimal(qty) == 0:
        return None
    return int((Decimal(total_cents) / Decimal(qty)).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


class PurchaseLines(HTMLParser):
    """Only parse purchase_list_line spans, including text-only discounts.

    The same row id is repeated across individual text spans. Group these before
    interpreting quantities or prices. Do not group different lines by article id.
    """
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.groups = defaultdict(list)
        self.stack = []

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        ident = values.get("id", "")
        if tag.lower() == "span" and LINE_ID.fullmatch(ident):
            node = {"attrs": values, "text": []}
            self.groups[ident].append(node)
            self.stack.append((tag, node))
        elif tag not in {"area","base","br","col","embed","hr","img","input","link","meta","param","source","track","wbr"}:
            self.stack.append((tag, None))

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                break

    def handle_data(self, data):
        # Append to nearest tracked span, avoiding duplicate text in nested elements.
        for _, node in reversed(self.stack):
            if node is not None:
                node["text"].append(data)
                break


def make_item(line, art, name, qty, unit, gross, tax, warnings, qty_unit=None):
    name = str(name or "").strip()
    art = str(art or "").strip() or None
    if not art:
        warnings.append(f"{line}: нет артикула.")
    kind = "deposit" if name.casefold().startswith(("pfand", "leergut")) else "product"
    return dict(line_id=line, art_id=art, name=name, quantity=qty, unit_cents=unit,
                gross_cents=gross, tax_type=str(tax or ""), kind=kind,
                quantity_unit=qty_unit or ("piece" if Decimal(qty)==Decimal(qty).to_integral_value() else "unknown"))


def make_adjustment(line, text, amount, promo=None, linked=None, method="unallocated", kind="other"):
    return dict(line_id=line, description=text, amount_cents=amount,
                promotion_id=promo, linked_line=linked, attribution=method, kind=kind)


def parse_html(text):
    p=PurchaseLines();p.feed(text);p.close()
    items,adjustments,warnings=[],[],[]
    previous_product=None
    previous_article=None
    previous_deposit_return=None
    for line,nodes in sorted(p.groups.items(),key=lambda pair:int(LINE_ID.fullmatch(pair[0]).group(1))):
        text="".join("".join(node["text"]) for node in nodes).strip()
        attrs=[node["attrs"] for node in nodes]
        article_attrs=[a for a in attrs if a.get("data-art-id") or a.get("data-art-description")]
        promo=next((a.get("data-promotion-id") for a in attrs if a.get("data-promotion-id")),None)
        match=MONEY_END.search(text)
        if article_attrs:
            a=article_attrs[0]
            try:
                qty=quantity(a.get("data-art-quantity") or "1")
                unit=cents(a["data-unit-price"])
                expected=cents(Decimal(unit)/100*Decimal(qty))
            except (InvalidOperation,ValueError,KeyError):
                warnings.append(f"{line}: не удалось разобрать количество или цену.")
                previous_product=previous_article=previous_deposit_return=None
                continue
            if WEIGHT_CONT.fullmatch(text):
                # The HTML has two distinct row ids for a single weighed item.
                # Only classify as a continuation when the prior actual article
                # matches article number, description, weight and unit price.
                if (previous_article is not None
                    and previous_article["art_id"]==str(a.get("data-art-id") or "").strip()
                    and previous_article["name"]==str(a.get("data-art-description") or "").strip()
                    and Decimal(previous_article["quantity"])==Decimal(qty)
                    and previous_article["unit_cents"]==unit
                    and int(LINE_ID.fullmatch(line).group(1))==int(LINE_ID.fullmatch(previous_article["line_id"]).group(1))+1):
                    previous_article["quantity_unit"]="kg"
                else:
                    warnings.append(f"{line}: весовая строка без совпадающей основной позиции.")
                previous_article=None
                previous_deposit_return=None
                continue
            gross=cents(match.group(1)) if match else expected
            if gross!=expected:
                warnings.append(f"{line}: напечатанная сумма отличается от цены × количество.")
            if not match:
                warnings.append(f"{line}: сумма рассчитана из цены и количества.")
            item=make_item(line,a.get("data-art-id"),a.get("data-art-description"),qty,unit,gross,a.get("data-tax-type"),warnings)
            items.append(item)
            previous_article=item
            previous_product=item if item["kind"]=="product" else None
            previous_deposit_return=None
        elif DEPOSIT_CONT.fullmatch(text) and previous_deposit_return is not None:
            # E.g. "-14 x 0,25" explains the preceding -3,50 EUR deposit return.
            # Ignore it only if its arithmetic exactly matches the return.
            left,right=re.split(r"[x×]",text,maxsplit=1)
            try:
                explained=cents(-abs(decimal_value(left.strip())*decimal_value(right.strip())))
            except (InvalidOperation,ValueError):
                explained=None
            if explained!=previous_deposit_return["amount_cents"]:
                warnings.append(f"{line}: детализация возврата Pfand не совпала с суммой.")
            previous_product=previous_article=previous_deposit_return=None
        elif match:
            amount=cents(match.group(1));desc=text[:match.start()].strip()
            if desc.casefold().startswith(("pfandrückgabe","pfand-rückgabe","leergutrückgabe")):
                adjustment=make_adjustment(line,desc,amount,promo,None,"deposit_return","deposit_return")
                adjustments.append(adjustment)
                previous_deposit_return=adjustment
                previous_product=previous_article=None
                continue
            discount=(desc.casefold() in KNOWN_DISCOUNTS or bool(promo)
                       or any("discount" in a.get("class","").split() for a in attrs))
            adjacent=(discount and previous_product is not None and amount<0
                      and desc.casefold() in KNOWN_DISCOUNTS)
            adjustments.append(make_adjustment(line,desc,amount,promo,
                previous_product["line_id"] if adjacent else None,
                "adjacent_heuristic" if adjacent else "unallocated",
                "discount" if discount else "other"))
            if not adjacent:
                previous_product=None
            previous_article=previous_deposit_return=None
        elif not text or text in {"EUR","€"}:
            pass
        else:
            warnings.append(f"{line}: нераспознанная строка покупки.")
            previous_product=previous_article=previous_deposit_return=None
    if not items:
        warnings.append("Не найдено товарных строк HTML.")
    return items,adjustments,warnings


def parse_native(rows):
    items, adjustments, warnings = [], [], []
    for i, row in enumerate(rows,1):
        line=f"native_{i}"
        if not isinstance(row,dict):
            warnings.append(f"{line}: неизвестный формат.")
            continue
        try:
            qty=quantity(row.get("quantity") or "1")
            unit=cents(row["currentUnitPrice"])
            gross=cents(row["originalAmount"]) if row.get("originalAmount") is not None else cents(Decimal(unit)/100*Decimal(qty))
        except (ValueError,InvalidOperation,KeyError):
            warnings.append(f"{line}: не удалось разобрать цену.")
            continue
        items.append(make_item(line,row.get("codeInput"),row.get("name"),qty,unit,gross,row.get("taxGroupName"),warnings,"kg" if row.get("isWeight") is True else "piece"))
        for j,discount in enumerate(row.get("discounts") or [],1):
            try:
                value=-abs(cents(discount["amount"]))
                adjustments.append(make_adjustment(f"{line}_discount_{j}",str(discount.get("description") or ""),value,None,line,"native_item","discount"))
            except (TypeError,KeyError,ValueError,InvalidOperation,AttributeError):
                warnings.append(f"{line}: неизвестный формат скидки.")
        # Older receipt deposit shapes vary. Don't invent totals or quantities.
        if row.get("deposit") not in (None, {}, []):
            warnings.append(f"{line}: вложенный Pfand требует проверки в исходном JSON.")
    if not items:
        warnings.append("Не найдено товарных строк NATIVE.")
    return items, adjustments, warnings


def parse_receipt(d):
    if not isinstance(d,dict):
        raise TestError("Неизвестный формат подробного чека.")
    try:
        total=cents(d["totalAmount"])
    except (KeyError,ValueError,InvalidOperation):
        raise TestError("Нет читаемой итоговой суммы чека.") from None
    if isinstance(d.get("itemsLine"),list) and d["itemsLine"]:
        items,adj,warnings=parse_native(d["itemsLine"])
    elif isinstance(d.get("htmlPrintedReceipt"),str):
        items,adj,warnings=parse_html(d["htmlPrintedReceipt"])
    else:
        items,adj,warnings=[],[],["Неизвестный формат товаров."]
    linked=defaultdict(int)
    for a in adj:
        if a["linked_line"] is not None:
            linked[a["linked_line"]]+=a["amount_cents"]
    for item in items:
        change=linked[item["line_id"]]
        item["discount_cents"]=-change
        item["net_cents"]=item["gross_cents"]+change
        item["net_unit_cents"]=item["unit_cents"] if change==0 else price_each(item["net_cents"],item["quantity"])
    calculated=sum(i["gross_cents"] for i in items)+sum(a["amount_cents"] for a in adj)
    delta=calculated-total
    if delta:
        warnings.append(f"Сумма строк не совпала с итогом: разница {euros(delta)} EUR.")
    if any(a["attribution"]=="unallocated" for a in adj):
        warnings.append("Есть нераспределённые корректировки; цена товара не включает общую скидку.")
    return {"items":items,"adjustments":adj,"warnings":warnings,"total_cents":total,
            "calculated_cents":calculated,"delta_cents":delta,
            "status":"ok" if not warnings and items else "review"}


# ---------- Local database ----------
SCHEMA = """
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS receipts(
 receipt_id TEXT PRIMARY KEY, country TEXT NOT NULL, purchased_at TEXT,
 store_id TEXT, store_name TEXT, total_cents INTEGER NOT NULL,
 calculated_cents INTEGER NOT NULL, delta_cents INTEGER NOT NULL,
 points INTEGER, points_date TEXT, points_available INTEGER,
 status TEXT NOT NULL, warnings TEXT NOT NULL, raw_file TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS items(
 receipt_id TEXT NOT NULL REFERENCES receipts(receipt_id) ON DELETE CASCADE,
 line_id TEXT NOT NULL, art_id TEXT, name TEXT, quantity TEXT,
 unit_cents INTEGER, gross_cents INTEGER, tax_type TEXT, kind TEXT,
 discount_cents INTEGER, net_cents INTEGER, net_unit_cents INTEGER, quantity_unit TEXT,
 PRIMARY KEY(receipt_id,line_id)
);
CREATE INDEX IF NOT EXISTS items_article ON items(art_id);
CREATE TABLE IF NOT EXISTS adjustments(
 receipt_id TEXT NOT NULL REFERENCES receipts(receipt_id) ON DELETE CASCADE,
 line_id TEXT NOT NULL, description TEXT, amount_cents INTEGER,
 promotion_id TEXT, linked_line TEXT, attribution TEXT, kind TEXT,
 PRIMARY KEY(receipt_id,line_id)
);
"""


def open_db(folder):
    folder.mkdir(parents=True,exist_ok=True)
    (folder/"raw").mkdir(exist_ok=True)
    conn=sqlite3.connect(folder/"lidl_receipts.sqlite3")
    conn.row_factory=sqlite3.Row
    conn.executescript(SCHEMA)
    if "quantity_unit" not in {r[1] for r in conn.execute("PRAGMA table_info(items)")}:
        conn.execute("ALTER TABLE items ADD COLUMN quantity_unit TEXT")
    if "kind" not in {r[1] for r in conn.execute("PRAGMA table_info(adjustments)")}:
        conn.execute("ALTER TABLE adjustments ADD COLUMN kind TEXT")
    conn.commit()
    return conn


def store_receipt(conn,folder,d,raw,expected_id=None):
    if not isinstance(d,dict) or not d.get("id"):
        raise TestError("У чека отсутствует ID.")
    rid=str(d["id"])
    if expected_id is not None and rid!=str(expected_id):
        raise TestError("ID ответа не совпал с запрошенным чеком.")
    key=hashlib.sha256(rid.encode("utf-8")).hexdigest()
    raw_path=folder/"raw"/f"{key}.json"
    parsed=parse_receipt(d)
    if not raw_path.exists() or raw_path.read_bytes()!=raw:
        tmp=raw_path.with_suffix(".tmp")
        tmp.write_bytes(raw)
        tmp.replace(raw_path)
    store=d.get("store") if isinstance(d.get("store"),dict) else {}
    points=d.get("collectingModel") if isinstance(d.get("collectingModel"),dict) else {}
    with conn:
        conn.execute("DELETE FROM receipts WHERE receipt_id=?",(rid,))
        conn.execute("""INSERT INTO receipts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
           (rid,COUNTRY,str(d.get("date") or ""),store.get("id"),store.get("name"),
            parsed["total_cents"],parsed["calculated_cents"],parsed["delta_cents"],
            points.get("points"),points.get("pointsDate"),points.get("arePointsAvailable"),
            parsed["status"],json.dumps(parsed["warnings"],ensure_ascii=False),str(raw_path.relative_to(folder))))
        for item in parsed["items"]:
            conn.execute("""INSERT INTO items (receipt_id,line_id,art_id,name,quantity,unit_cents,gross_cents,tax_type,kind,discount_cents,net_cents,net_unit_cents,quantity_unit) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (rid, *(item[k] for k in ("line_id","art_id","name","quantity","unit_cents","gross_cents",
                 "tax_type","kind","discount_cents","net_cents","net_unit_cents","quantity_unit"))))
        for a in parsed["adjustments"]:
            conn.execute("INSERT INTO adjustments (receipt_id,line_id,description,amount_cents,promotion_id,linked_line,attribution,kind) VALUES (?,?,?,?,?,?,?,?)",
                (rid,*(a[k] for k in ("line_id","description","amount_cents","promotion_id","linked_line","attribution","kind"))))
    return parsed


def parse_date(value):
    if not value:
        return None
    try:
        return datetime.date.fromisoformat(str(value)[:10])
    except ValueError:
        return None


