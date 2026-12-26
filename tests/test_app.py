import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from fastapi.testclient import TestClient

TEMP = tempfile.TemporaryDirectory()
os.environ["DATA_DIR"] = TEMP.name
os.environ["APP_PASSWORD"] = "test-only-password-1234"
os.environ["COOKIE_SECURE"] = "0"
import app
import lidl

FIXTURE = {
    "id": "test-ticket-1", "date": "2026-01-03T11:00:00", "totalAmount": 3.5,
    "store": {"id": "test", "name": "Test shop"},
    "itemsLine": [
        {"codeInput": "X1", "name": "Test apple", "quantity": 2, "currentUnitPrice": 2,
         "originalAmount": 4, "discounts": [{"amount": .5, "description": "Test discount"}]}
    ]
}

class AppTest(unittest.TestCase):
    def setUp(self):
        with app.LOCK:
            app.sessions.clear(); app.attempts.clear()
            app.job.update(status="idle", loaded=0, skipped=0, message="")
        with app.db() as c:
            c.execute("DELETE FROM receipts"); c.commit()
        self.c = TestClient(app.app)
        self.headers = {"X-Retail-Client": "1"}

    def login(self):
        r=self.c.post("/api/login",json={"password":os.environ["APP_PASSWORD"]},headers=self.headers)
        self.assertEqual(r.status_code,200)
        self.headers["X-CSRF-Token"]=r.json()["csrf"]

    def test_auth_csrf(self):
        self.assertEqual(self.c.get("/api/dashboard").status_code,401)
        self.assertEqual(self.c.post("/api/login",json={"password":"bad"}).status_code,403)
        self.assertEqual(self.c.post("/api/login",json={"password":"bad"},headers=self.headers).status_code,401)
        self.login()
        self.assertEqual(self.c.post("/api/import",json=FIXTURE,headers={"X-Retail-Client":"1"}).status_code,403)
        self.assertEqual(self.c.get("/api/dashboard").status_code,200)
        self.assertEqual(self.c.post("/api/logout",headers=self.headers).status_code,200)
        self.assertEqual(self.c.get("/api/dashboard").status_code,401)

    def test_import_idempotence_and_history(self):
        self.login()
        for _ in range(2):
            r=self.c.post("/api/import",json=FIXTURE,headers=self.headers)
            self.assertEqual(r.json(),{"saved":1,"review":0,"failed":0})
        r=self.c.get("/api/dashboard").json()
        self.assertEqual(r["stats"]["receipts"],1)
        self.assertEqual(r["stats"]["total_cents"],350)
        self.assertEqual(r["stats"]["discount_cents"],50)
        self.assertEqual(r["products"][0]["last_cents"],175)
        self.assertEqual(self.c.get("/api/dashboard?start=2026-02-01").json()["stats"]["receipts"],0)
        self.assertEqual(self.c.get("/api/receipt",params={"id":"test-ticket-1"}).json()["items"][0]["net_cents"],350)
        self.assertEqual(len(self.c.get("/api/history",params={"art":"X1","name":"Test apple","unit":"piece"}).json()),1)
        self.assertIn("3.50",self.c.get("/api/export").text)
        self.assertEqual(self.c.get("/api/backup").json()["receipts"][0]["id"],"test-ticket-1")

    def test_oauth_state_and_one_use(self):
        self.login()
        r=self.c.post("/api/lidl/start",headers=self.headers)
        self.assertIn("code_challenge",r.json()["url"])
        r=self.c.post("/api/lidl/finish",json={"callback":"com.lidlplus.app://callback?code=x&state=y"},headers=self.headers)
        self.assertEqual(r.status_code,400)
        r=self.c.post("/api/lidl/finish",json={"callback":"com.lidlplus.app://callback?code=x&state=y"},headers=self.headers)
        self.assertEqual(r.status_code,400)

    def test_sync_api_mock(self):
        self.login()
        from urllib.parse import urlparse, parse_qs
        from time import sleep
        r=self.c.post("/api/lidl/start",headers=self.headers)
        state=parse_qs(urlparse(r.json()["url"]).query)["state"][0]
        def ticket(token,path):
            if "skip=0" in path: return [{"id":FIXTURE["id"],"date":FIXTURE["date"]}],b"[]"
            if "skip=" in path: return [],b"[]"
            import json
            return FIXTURE,json.dumps(FIXTURE).encode()
        with patch.object(app,"exchange",return_value="test-token"), patch.object(lidl,"get_ticket",side_effect=ticket):
            r=self.c.post("/api/lidl/finish",headers=self.headers,json={"callback":f"com.lidlplus.app://callback?code=test&state={state}","pause":0.5})
            self.assertEqual(r.status_code,200)
            for _ in range(80):
                j=self.c.get("/api/job").json()
                if j["status"]!="running": break
                sleep(.05)
            self.assertEqual(j["status"],"done")
            self.assertEqual(j["loaded"],1)
        self.assertEqual(self.c.get("/api/dashboard").json()["stats"]["total_cents"],350)

    def test_html_weight_and_deposit_return(self):
        attrs='data-art-id="W1" data-art-description="Test weighted" data-art-quantity="0,5" data-unit-price="4,00"'
        html=(f'<span id="purchase_list_line_1" {attrs}>Test weighted 2,00 A</span>'
              f'<span id="purchase_list_line_2" {attrs}>0,5 kg x 4,00 EUR/kg</span>'
              '<span id="purchase_list_line_3">Pfandrückgabe -0,50 B</span>'
              '<span id="purchase_list_line_4">-2 x 0,25</span>')
        parsed=lidl.parse_receipt({"totalAmount":"1,50","htmlPrintedReceipt":html})
        self.assertEqual(parsed["status"],"ok")
        self.assertEqual(len(parsed["items"]),1)
        self.assertEqual(parsed["items"][0]["quantity_unit"],"kg")
        self.assertEqual(parsed["adjustments"][0]["kind"],"deposit_return")
        self.assertEqual(parsed["delta_cents"],0)

    def test_bad_receipt_and_private_error(self):
        self.login()
        r=self.c.post("/api/import",json={"id":"wrong"},headers=self.headers)
        self.assertEqual(r.json()["failed"],1)
        r=self.c.post("/api/lidl/finish",json={"callback":"sensitive","limit":0},headers=self.headers)
        self.assertEqual(r.status_code,422)
        self.assertNotIn("sensitive",r.text)

if __name__=="__main__":
    unittest.main()
