"""
test_app_summary_local.py - checks app_summary.py on the real UCI data with a FAKE database (nothing is saved):
the numbers match the website's code, every part is there, and the row can be stored as JSON.
Run: py test_app_summary_local.py   (about 30 seconds: it trains the model once)
"""

import json
import sys
from types import SimpleNamespace as NS

import requests

import app_summary as A
import sensor_ai
from ml_models import add_features, to_hourly, train_and_compare
from reports import build_report, now_local
from uci_loader import load_uci, uci_path

sys.stdout.reconfigure(encoding="utf-8")
ok = True


def check(name, cond):
    global ok
    ok &= bool(cond)
    print(f"{'ok  ' if cond else 'FAIL'} {name}")


path = uci_path(A.DATA_DIR)
if path is None:
    print("No UCI data file in ./data - cannot run this test.")
    raise SystemExit(1)
fact, _, _ = load_uci(path)
hourly = to_hourly(fact)
res = train_and_compare(add_features(hourly))
now = now_local().floor("h")
readings = sensor_ai.make_demo_readings(end="2026-12-19 10:00+00:00")  # fixed time: the sample noise changes with the hour
PIPE = {"conclusion": "success", "updated_at": "2026-12-04T00:10:00Z"}

s = A.build_summary(fact, hourly, res, now, 500, readings, sensor_ai.DEFAULT_DEVICES, sensor_demo=True, pipeline=PIPE)
text = json.dumps(s, ensure_ascii=False)
check("the summary is plain JSON (it can go in the database)", json.loads(text) == s)
check("every part is there", {"bill", "forecast", "sensor", "research", "pipeline", "report_preview", "updated_at"} <= set(s))
check("small enough for one row", len(text) < 50_000)

# ---- the numbers are the website's numbers
r = build_report(hourly, res["best_model"], "Daily", now=now, budget_egp=500, fact=fact, lang="en")
b = s["bill"]
check("bill: expected at month end = the website's", b["projected_egp"] == round(r["proj"]["projected_egp"]))
check("bill: used so far = the website's", b["used_egp"] == round(r["proj"]["used_egp"]))
check("bill: range around the expected bill", b["low_egp"] <= b["projected_egp"] <= b["high_egp"])
check("bill: over budget = expected - budget", b["over_budget_egp"] == round(r["proj"]["projected_egp"] - 500))
check("bill: the tier fits the expected kWh",
      (b["tiers"][b["tier_index"]]["upto"] is None or b["projected_kwh"] <= b["tiers"][b["tier_index"]]["upto"]) and
      (b["tier_index"] == 0 or b["projected_kwh"] > b["tiers"][b["tier_index"] - 1]["upto"]))
check("bill: one value per day so far", len(b["daily_kwh"]) == now.day)
check("bill: tips written", len(b["tips"]) >= 1 and all(t["kind"] in ("warn", "good", "info") for t in b["tips"]))
f = s["forecast"]
check("forecast: tomorrow = the website's", f["tomorrow_kwh"] == round(r["tomorrow_kwh"], 1))
check("forecast: 24 hours for tomorrow", len(f["hourly_kwh"]) == 24)
check("forecast: explained in words", f["headline"].startswith("The next 24 hours") and len(f["reasons"]) >= 2)
check("forecast: trend is a known word", f["trend"] in ("higher", "lower", "about the same"))

# ---- sensor AI
se = s["sensor"]
check("AI: available with sample readings", se["available"] and se["demo"])
check("AI: finds the sample devices", {u["device"] for u in se["usage"]} >= {"Lamp (12 V 21 W)", "Fan (12 V)"})
check("AI: home or away answered", se["occupancy"]["state"] in ("home", "away", "forgotten", "unknown"))
check("AI: maintenance spots the tired fan", any(m["device"] == "Fan (12 V)" and m["status"] == "check" for m in se["maintenance"]))
check("AI: the lamp left on at night is reported", any(a["kind"] in ("on at night", "unusual reading") for a in se["anomalies"]))
off = A.sensor_part(readings.head(5), sensor_ai.DEFAULT_DEVICES)
check("AI: too few readings -> a clear reason instead", not off["available"] and "Not enough" in off["reason"])
check("AI: a database error is passed on", A.sensor_part(readings, None, "Could not reach the database.")["reason"]
      == "Could not reach the database.")

# ---- research + pipeline
rs = s["research"]
check("appliances: shares add up to 100%", abs(sum(a["share"] for a in rs["appliances"]) - 1) < 0.01)
check("analytics: 24 hourly values and a busiest hour", len(rs["analytics"]["by_hour_kwh"]) == 24 and 0 <= rs["analytics"]["busiest_hour"] < 24)
check("anomalies: found on unseen hours, about 1%", 0 < rs["anomalies"]["found"] < rs["anomalies"]["checked_hours"] * 0.05)
check("model: best model named", rs["model"]["best"] in ("Random Forest", "XGBoost"))
check("pipeline: passed through", s["pipeline"] == PIPE)
check("report preview: the evening WhatsApp text", "AmperEC" in s["report_preview"])

# ---- saving (fake database)
sent = {}


def fake_post(url, json=None, headers=None, timeout=None):
    sent.update(url=url, json=json, headers=headers)
    return NS(status_code=201)


real_post = requests.post
requests.post = fake_post
try:
    good = A.save(s, cfg=("https://x.supabase.co", "sb_secret_test"))
    check("save: one row 'home' to app_summary", good[0] and sent["url"].endswith("/rest/v1/app_summary") and sent["json"]["id"] == "home")
    check("save: updates the row instead of adding a new one", "merge-duplicates" in sent["headers"]["Prefer"])
    requests.post = lambda *a, **k: NS(status_code=404)
    missing = A.save(s, cfg=("https://x.supabase.co", "k"))
    check("save: a missing table says which SQL to run", not missing[0] and "app_summary_setup.sql" in missing[1])
finally:
    requests.post = real_post
check("save: no keys -> a clear message", not A.save(s, cfg=None)[0] if A.store.supabase_config() is None else True)

print("\nRESULT:", "PASS" if ok else "FAIL")
raise SystemExit(0 if ok else 1)
