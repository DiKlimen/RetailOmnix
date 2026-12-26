"""RetailOmnix: single-owner, private receipt dashboard."""
import csv
import datetime as dt
import hmac
import io
import json
import logging
import os
import secrets
import threading
import time
from collections import defaultdict, deque
from contextlib import contextmanager
from decimal import Decimal
from pathlib import Path
from urllib.parse import quote

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
import lidl

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get("DATA_DIR", str(ROOT / "data"))).resolve()
PASSWORD = os.environ.get("APP_PASSWORD", "")
SECURE = os.environ.get("COOKIE_SECURE", "1") != "0"
MAX_IMPORT = 20 * 1024 * 1024
TTL = 12 * 3600
log = logging.getLogger("retailomnix")
app = FastAPI(title="RetailOmnix", docs_url=None, redoc_url=None, openapi_url=None)
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")
LOCK = threading.RLock()
WRITE_LOCK = threading.Lock()
sessions = {}
attempts = deque()
job = {"status": "idle", "loaded": 0, "skipped": 0, "message": ""}
SESSION_COOKIE = "retail_session"

@contextmanager
def db():
    conn = lidl.open_db(DATA)
    try:
        conn.execute("PRAGMA busy_timeout=10000")
        yield conn
    finally:
        conn.close()

@app.middleware("http")
async def privacy(request: Request, call_next):
    # No caching or referrer leaks; strict same-origin, no third-party JS.
    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        # Custom header cannot be sent by a cross-origin HTML form. CORS is disabled.
        if request.headers.get("x-retail-client") != "1":
            return JSONResponse({"detail": "Недопустимый запрос."}, 403)
        if request.headers.get("sec-fetch-site") == "cross-site":
            return JSONResponse({"detail": "Недопустимый источник."}, 403)
        try:
            if int(request.headers.get("content-length", "0")) > MAX_IMPORT:
                return JSONResponse({"detail": "Файл слишком большой (максимум 20 МБ)."}, 413)
        except ValueError:
            return JSONResponse({"detail": "Некорректный запрос."}, 400)
    response = await call_next(request)
    response.headers.update({
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    })
    return response

def authenticated(request):
    sid = request.cookies.get(SESSION_COOKIE, "")
    with LOCK:
        s = sessions.get(sid)
        if not s or s["expires"] < time.monotonic():
            sessions.pop(sid, None)
            raise HTTPException(401, "Войди в RetailOmnix.")
        return s

def mutation(request):
    s = authenticated(request)
    if not hmac.compare_digest(request.headers.get("x-csrf-token", ""), s["csrf"]):
        raise HTTPException(403, "Обнови страницу и повтори запрос.")
    return s

class Password(BaseModel):
    password: str = Field(max_length=1024)

@app.get("/")
def index():
    return FileResponse(ROOT / "static" / "index.html")

@app.get("/health")
def health():
    return {"ok": True}

@app.post("/api/login")
def login(data: Password, request: Request):
    if len(PASSWORD) < 16:
        raise HTTPException(503, "Администратор должен задать APP_PASSWORD длиной от 16 символов.")
    now = time.monotonic()
    with LOCK:
        while attempts and attempts[0] < now - 60:
            attempts.popleft()
        if len(attempts) >= 8:
            raise HTTPException(429, "Слишком много попыток. Подожди минуту.")
        attempts.append(now)
        if not hmac.compare_digest(data.password.encode(), PASSWORD.encode()):
            raise HTTPException(401, "Неверный пароль.")
        for sid in list(sessions):
            if sessions[sid]["expires"] < now:
                sessions.pop(sid)
        sessions.pop(request.cookies.get(SESSION_COOKIE, ""), None)
        sid = secrets.token_urlsafe(32)
        csrf = secrets.token_urlsafe(32)
        sessions[sid] = {"expires": now + TTL, "csrf": csrf}
        attempts.clear()
    response = JSONResponse({"csrf": csrf})
    response.set_cookie(SESSION_COOKIE, sid, max_age=TTL, httponly=True, secure=SECURE, samesite="strict", path="/")
    return response

@app.get("/api/session")
def session(request: Request):
    return {"csrf": authenticated(request)["csrf"]}

@app.post("/api/logout")
def logout(request: Request):
    mutation(request)
    with LOCK:
        sessions.pop(request.cookies.get(SESSION_COOKIE, ""), None)
    response = JSONResponse({"ok": True})
    response.delete_cookie(SESSION_COOKIE, path="/", secure=SECURE, httponly=True, samesite="strict")
    return response

def rows(conn, sql, args=()):
    return [dict(r) for r in conn.execute(sql, args)]

def date_filter(start, end):
    try:
        a = dt.date.fromisoformat(start) if start else None
        b = dt.date.fromisoformat(end) if end else None
    except ValueError:
        raise HTTPException(400, "Неверная дата.") from None
    if a and b and a > b:
        raise HTTPException(400, "Начальная дата позже конечной.")
    return a, b

def date_where(start, end, alias="r"):
    a,b = date_filter(start,end)
    terms, params = [], []
    for value,op in [(a,">="),(b,"<=")]:
        if value:
            terms.append(f"substr({alias}.purchased_at,1,10) {op} ?")
            params.append(value.isoformat())
    return (" WHERE " + " AND ".join(terms) if terms else ""), params

@app.get("/api/dashboard")
def dashboard(request: Request, start: str = "", end: str = ""):
    authenticated(request)
    where,args = date_where(start,end)
    with db() as c:
        receipts = rows(c, "SELECT receipt_id,purchased_at,store_name,total_cents,status,delta_cents,points FROM receipts r"+where+" ORDER BY purchased_at DESC",args)
        purchases = rows(c,"SELECT i.*, r.status, r.purchased_at, r.store_name FROM items i JOIN receipts r USING(receipt_id)"+where+" ORDER BY r.purchased_at,i.line_id",args)
        adjustments = rows(c,"SELECT a.* FROM adjustments a JOIN receipts r USING(receipt_id)"+where,args)
    groups = defaultdict(list)
    months = defaultdict(lambda: {"total_cents":0,"receipts":0})
    for r in receipts:
        month = (r["purchased_at"] or "")[:7] or "unknown"
        months[month]["total_cents"] += r["total_cents"]
        months[month]["receipts"] += 1
    for p in purchases:
        if p["kind"] == "product" and p["art_id"]:
            groups[(p["art_id"],p["name"],p["quantity_unit"] or "unknown")].append(p)
    products = []
    for (article,name,unit), group in groups.items():
        trusted = [r for r in group if r["status"]=="ok" and Decimal(r["quantity"])>0 and r["net_unit_cents"] is not None]
        prices = [r["net_unit_cents"] for r in trusted]
        last = trusted[-1] if trusted else None
        products.append({"art_id":article,"name":name,"unit":unit,
            "quantity":str(sum((Decimal(r["quantity"]) for r in group),Decimal(0))),
            "receipts":len({r["receipt_id"] for r in group}),"lines":len(group),
            "spent_cents":sum(r["net_cents"] for r in group),
            "last_cents":last["net_unit_cents"] if last else None,
            "last_before_cents":last["unit_cents"] if last else None,
            "latest":last["purchased_at"] if last else None,
            "min_cents":min(prices) if prices else None,"max_cents":max(prices) if prices else None})
    products.sort(key=lambda p: (p["spent_cents"],p["name"]),reverse=True)
    stats = {"total_cents":sum(r["total_cents"] for r in receipts),"receipts":len(receipts),
        "reconciled":sum(r["status"]=="ok" for r in receipts),
        "review":sum(r["status"]!="ok" for r in receipts),
        "unique_codes":len({p["art_id"] for p in products}),"variants":len(products),"lines":len(purchases),
        "discount_cents":-sum(a["amount_cents"] for a in adjustments if a["kind"]=="discount" and a["amount_cents"]<0),
        "deposit_return_cents":-sum(a["amount_cents"] for a in adjustments if a["kind"]=="deposit_return" and a["amount_cents"]<0),
        "absolute_delta_cents":sum(abs(r["delta_cents"]) for r in receipts)}
    return {"stats":stats,"receipts":receipts,"products":products,"months":[{"month":m,**v} for m,v in sorted(months.items())]}

@app.get("/api/receipt")
def receipt(request: Request, id: str):
    authenticated(request)
    with db() as c:
        result=rows(c,"SELECT receipt_id,purchased_at,store_name,total_cents,calculated_cents,delta_cents,status,warnings,points FROM receipts WHERE receipt_id=?",(id,))
        if not result: raise HTTPException(404,"Чек не найден.")
        return {"receipt":result[0],"items":rows(c,"SELECT * FROM items WHERE receipt_id=? ORDER BY CAST(substr(line_id,instr(line_id,'line_')+5) AS INTEGER)",(id,)),
                "adjustments":rows(c,"SELECT * FROM adjustments WHERE receipt_id=?",(id,))}

@app.get("/api/history")
def history(request: Request, art: str, name: str, unit: str, start: str="", end: str=""):
    authenticated(request)
    where,args=date_where(start,end)
    extra=where.replace(" WHERE "," AND ",1)
    with db() as c:
        return rows(c,"SELECT r.purchased_at,r.store_name,r.status,i.quantity,i.unit_cents,i.net_unit_cents,i.discount_cents,i.net_cents FROM items i JOIN receipts r USING(receipt_id) WHERE i.art_id=? AND i.name=? AND coalesce(i.quantity_unit,'unknown')=? AND i.kind='product'"+extra+" ORDER BY r.purchased_at",(art,name,unit,*args))

class SyncParams(BaseModel):
    callback: str = Field(max_length=16000)
    start: str = ""
    end: str = ""
    limit: int = Field(default=100,ge=1,le=500)
    pause: float = Field(default=1,ge=0.5,le=15)

@app.post("/api/lidl/start")
def start_oauth(request: Request):
    s=mutation(request)
    url,verifier,state=lidl.build_login()
    with LOCK:
        if job["status"]=="running": raise HTTPException(409,"Синхронизация уже идёт.")
        s["oauth"]=(verifier,state,time.monotonic()+600)
    return {"url":url}

def exchange(code,verifier):
    import base64
    basic=base64.b64encode((lidl.CLIENT_ID+":secret").encode()).decode()
    data,_=lidl.http_json(lidl.TOKEN,{"Accept":"application/json","Content-Type":"application/x-www-form-urlencoded","Authorization":"Basic "+basic},
          {"grant_type":"authorization_code","code":code,"redirect_uri":lidl.REDIRECT,"code_verifier":verifier})
    if not isinstance(data,dict) or not isinstance(data.get("access_token"),str):
        raise lidl.TestError("Сервер не вернул токен.")
    return data["access_token"]

def job_update(**kw):
    with LOCK: job.update(kw)

def sync_worker(code,verifier,start,end,limit,pause):
    loaded=skipped=offset=0
    seen=set()
    last_request=0
    try:
        with WRITE_LOCK:
            token=exchange(code,verifier)
            code=verifier=None
            def request(path):
                nonlocal last_request
                time.sleep(max(0,pause-(time.monotonic()-last_request)))
                try: return lidl.get_ticket(token,path)
                finally: last_request=time.monotonic()
            with db() as c:
                existing={r[0] for r in c.execute("SELECT receipt_id FROM receipts")}
                message="Синхронизация завершена."
                for _ in range(500):
                    job_update(message="Загрузка списка чеков…")
                    data,_=request(f"/v2/DE/tickets?skip={offset}&take=25")
                    records=lidl.extract_list(data)
                    if not records: break
                    if all(str(r["id"]) in seen for r in records):
                        message="Список повторяется. Полнота истории не подтверждена."
                        break
                    offset+=len(records)
                    for r in records:
                        rid=str(r["id"])
                        if rid in seen: continue
                        seen.add(rid)
                        date=lidl.parse_date(r.get("date"))
                        if date and ((start and date<start-dt.timedelta(days=1)) or (end and date>end+dt.timedelta(days=1))): continue
                        if rid in existing:
                            skipped+=1
                            continue
                        if loaded>=limit: break
                        job_update(message="Получение подробных чеков…",loaded=loaded,skipped=skipped)
                        detail,raw=request("/v3/DE/tickets/"+quote(rid,safe=""))
                        if not isinstance(detail,dict): raise lidl.TestError("Неизвестный формат чека.")
                        date=lidl.parse_date(detail.get("date"))
                        if date and ((start and date<start) or (end and date>end)): continue
                        lidl.store_receipt(c,DATA,detail,raw,rid)
                        existing.add(rid); loaded+=1
                        job_update(loaded=loaded,skipped=skipped)
                    if loaded>=limit:
                        message="Достигнут лимит новых чеков. Для продолжения запусти синхронизацию снова."
                        break
                else: message="Достигнут лимит страниц. Полнота истории не подтверждена."
            token=None
        job_update(status="done",loaded=loaded,skipped=skipped,message=message)
    except lidl.TestError as e:
        job_update(status="error",loaded=loaded,skipped=skipped,message=str(e))
    except Exception as e:
        log.error("Sync failed: %s",type(e).__name__)
        job_update(status="error",loaded=loaded,skipped=skipped,message="Ошибка обработки. Уже сохранённые чеки остались в базе.")

@app.post("/api/lidl/finish")
def finish(data: SyncParams, request: Request):
    s=mutation(request)
    start,end=date_filter(data.start,data.end)
    with LOCK:
        if job["status"]=="running": raise HTTPException(409,"Синхронизация уже идёт.")
        pending=s.pop("oauth",None)
        if not pending or pending[2]<time.monotonic():
            raise HTTPException(400,"Ссылка устарела. Начни вход заново.")
        verifier,state,_=pending
        try: code=lidl.parse_callback(data.callback,state)
        except lidl.TestError as e: raise HTTPException(400,str(e)) from None
        job.update(status="running",loaded=0,skipped=0,message="Обмен кода авторизации…")
        threading.Thread(target=sync_worker,args=(code,verifier,start,end,data.limit,data.pause),daemon=True).start()
    return {"ok":True}

@app.get("/api/job")
def job_status(request: Request):
    authenticated(request)
    with LOCK: return dict(job)

@app.post("/api/import")
async def import_json(request: Request):
    mutation(request)
    raw=bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw)>MAX_IMPORT: raise HTTPException(413,"Максимум 20 МБ.")
    try: payload=json.loads(raw)
    except (ValueError,UnicodeError): raise HTTPException(400,"Некорректный JSON.") from None
    records=payload.get("receipts") if isinstance(payload,dict) and isinstance(payload.get("receipts"),list) else payload
    if isinstance(records,dict): records=[records]
    if not isinstance(records,list) or not 1<=len(records)<=1000:
        raise HTTPException(400,"Нужен исходный JSON чека или массив не более 1000 чеков.")
    from starlette.concurrency import run_in_threadpool
    def save():
        if not WRITE_LOCK.acquire(blocking=False): raise HTTPException(409,"Дождись завершения синхронизации.")
        saved=reviews=failed=0
        try:
            with db() as c:
                for r in records:
                    try:
                        if not isinstance(r,dict) or not r.get("id") or not ("htmlPrintedReceipt" in r or "itemsLine" in r):
                            raise ValueError("not a receipt")
                        raw=json.dumps(r,ensure_ascii=False,allow_nan=False).encode()
                        parsed=lidl.store_receipt(c,DATA,r,raw)
                        saved+=1; reviews+=parsed["status"]!="ok"
                    except Exception as e:
                        log.warning("Import rejected receipt: %s",type(e).__name__)
                        failed+=1
        finally: WRITE_LOCK.release()
        return {"saved":saved,"review":reviews,"failed":failed}
    return await run_in_threadpool(save)

@app.get("/api/export")
def export(request: Request):
    authenticated(request)
    with db() as c:
        records=rows(c,"SELECT * FROM receipts ORDER BY purchased_at DESC")
    f=io.StringIO()
    w=csv.writer(f,delimiter=";")
    w.writerow(["date","store","total_eur","status","difference_eur"])
    for r in records:
        def safe(v):
            v=str(v or "")
            return "'"+v if v.lstrip().startswith(("=","+","-","@","\t","\r")) else v
        w.writerow([safe(r["purchased_at"]),safe(r["store_name"]),lidl.euros(r["total_cents"]),r["status"],lidl.euros(r["delta_cents"])])
    return Response("\ufeff"+f.getvalue(),media_type="text/csv",headers={"Content-Disposition":"attachment; filename=receipts.csv"})

@app.get("/api/backup")
def backup(request: Request):
    authenticated(request)
    def stream():
        yield '{"receipts":['
        first=True
        with WRITE_LOCK,db() as c:
            for (relative,) in c.execute("SELECT raw_file FROM receipts ORDER BY purchased_at"):
                p=(DATA/relative).resolve()
                if not p.is_relative_to((DATA/"raw").resolve()) or not p.is_file(): continue
                try: raw=json.dumps(json.loads(p.read_bytes()),ensure_ascii=False)
                except (ValueError,OSError): continue
                yield ("" if first else ",")+raw
                first=False
        yield ']}'
    return StreamingResponse(stream(),media_type="application/json",headers={"Content-Disposition":"attachment; filename=retailomnix-backup.json"})

from fastapi.exceptions import RequestValidationError
@app.exception_handler(RequestValidationError)
async def validation_error(request, exc):
    return JSONResponse({"detail":"Проверь параметры запроса."},status_code=422)
