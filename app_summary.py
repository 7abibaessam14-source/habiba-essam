"""
app_summary.py - works out what the AmperEC phone app shows and saves it as ONE row in the Supabase table app_summary.

The phone app is plain JavaScript on GitHub Pages: it cannot run Python or the trained model. So GitHub Actions runs
this file every hour (.github/workflows/app_summary.yml) with the SAME code as the website, and the app only reads
the result ("pre-computed results"): the numbers on the phone and on the website always match.

  bill       month so far, expected at month end (+ range), last month, budget, price tier, CO2, tips
  forecast   today and tomorrow (kWh, EGP), the trend, and the explanation (explain.py)
  sensor     AI on the last 14 days of ESP32 readings (sensor_ai.py): devices, anomalies, maintenance, home or away
  research   short versions of Appliances, Analytics and Anomalies, and the model's scores
  pipeline   the last run of the weekly data pipeline (GitHub Actions)
  report     a preview of the evening report text

Table: app_summary_setup.sql. Keys (GitHub secrets, the same as the reports): SUPABASE_URL, SUPABASE_KEY.
Budget for the app: APP_BUDGET_EGP (default 500, like the website's Bill page).
Run by hand:  py app_summary.py --dry-run      (prints the summary, saves nothing)
"""

import argparse
import json
import math
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd
import requests

import sensor
import sensor_ai
import store
import weather
from billing import EGYPT_TIERS, co2_kg, daily_kwh, next_tier, price_of_next_kwh
from explain import explain_forecast
from ml_models import add_features, detect_anomalies, feature_importance, to_hourly, train_and_compare
from reports import appliance_kwh, as_whatsapp, build_report, now_local, today_series
from uci_loader import load_uci, uci_path

DATA_DIR = Path(__file__).parent / "data"
GITHUB_REPO = "7abibaessam14-source/habiba-essam"
ROW_ID = "home"
VOLTS = 12.0


def _num(x, digits=2):
    """A plain float for JSON (NaN / None -> None)."""
    if x is None:
        return None
    x = float(x)
    return None if math.isnan(x) or math.isinf(x) else round(x, digits)


def _iso(t):
    return pd.Timestamp(t).isoformat() if t is not None else None


# ---- the parts of the summary ---------------------------------------------------------------------------------
def bill_part(r, budget):
    proj = r["proj"]
    tiers = [{"upto": u, "price": p} for u, p in EGYPT_TIERS]
    kwh = proj["projected_kwh"]
    tier_index = next(i for i, (u, _) in enumerate(EGYPT_TIERS) if u is None or kwh <= u)
    nt = next_tier(kwh)
    daily = proj["daily"].fillna(0)
    return {
        "month": proj["month"].strftime("%B %Y"),
        "as_of": proj["as_of"].strftime("%d %b"),
        "remaining_days": proj["remaining_days"],
        "used_kwh": _num(proj["used_kwh"], 1), "used_egp": _num(proj["used_egp"], 0),
        "projected_kwh": _num(kwh, 1), "projected_egp": _num(proj["projected_egp"], 0),
        "low_egp": _num(proj["low_egp"], 0), "high_egp": _num(proj["high_egp"], 0),
        "prev_egp": _num(proj["prev_egp"], 0),
        "budget_egp": _num(budget, 0),
        "over_budget_egp": _num(proj["projected_egp"] - budget, 0) if budget else None,
        "tiers": tiers, "tier_index": tier_index,
        "price_now": _num(price_of_next_kwh(kwh), 2),
        "next_tier": {"at_kwh": nt[0], "price": nt[1]} if nt else None,
        "co2_kg": _num(co2_kg(kwh), 0),
        "daily_kwh": [_num(v, 2) for v in daily.tolist()],
        "tips": [{"kind": k, "text": t} for k, t in r["tips"]],
    }


def forecast_part(r, explanation):
    return {
        "today_kwh": _num(r["today_kwh"], 1), "today_egp": _num(r["today_egp"], 0),
        "tomorrow_kwh": _num(r["tomorrow_kwh"], 1), "tomorrow_egp": _num(r["tomorrow_egp"], 0),
        "change": _num(r["change"], 3), "trend": r["trend"],
        "headline": explanation["headline"], "reasons": explanation["reasons"],
        "hourly_kwh": [_num(v, 3) for v in r["forecast"].loc[r["tomorrow"]:].tolist()],
        "weather": r.get("weather_line"), "weather_tips": r.get("weather_tips", []),
    }


def sensor_part(readings, devices, error=None, demo=False):
    """The AI on the ESP32 readings; {"available": False, "reason"} when there are too few."""
    if error or len(readings) < 30:
        return {"available": False, "reason": error or "Not enough sensor readings in the last 14 days yet."}
    rec = sensor_ai.recognize(readings, devices, volts=VOLTS)
    an = sensor_ai.anomalies(readings, devices, rec)
    occ = sensor_ai.occupancy(readings)
    usage = rec["usage"].sort_values("energy_wh", ascending=False) if len(rec["usage"]) else rec["usage"]
    events = rec["events"].sort_values("time", ascending=False).head(8)
    known = float((rec["events"]["device"] != "Unknown device").mean()) if len(rec["events"]) else None
    return {
        "available": True, "demo": demo,
        "devices_learned": devices is not sensor_ai.DEFAULT_DEVICES,
        "on_now": rec["on_now"],
        "usage": [{"device": u.device, "times_on": int(u.times_on), "hours_on": _num(u.hours_on, 2),
                   "energy_wh": _num(u.energy_wh, 1)} for u in usage.itertuples()],
        "events": [{"time": _iso(e.time), "device": e.device, "action": e.action, "change_a": _num(e.change_a, 2)}
                   for e in events.itertuples()],
        "matched_share": _num(known, 2),
        "anomalies": [{"time": _iso(a["time"]), "kind": a["kind"], "message": a["message"]} for a in an[:6]],
        "maintenance": [{k: m[k] for k in ("device", "days", "level_a", "status", "message")} for m in
                        sensor_ai.maintenance(readings, devices)],
        "occupancy": {"state": occ["state"], "message": occ["message"]},
    }


def research_part(fact, hourly, res, offset, now):
    """Short phone versions of the website's Appliances, Analytics and Anomalies pages."""
    month_start = now.normalize().replace(day=1)
    appl = appliance_kwh(fact, offset, month_start, now)
    total = sum(appl.values()) if appl else 0
    appliances = ([{"name": n, "kwh": _num(k, 1), "share": _num(k / total, 3)}
                   for n, k in sorted(appl.items(), key=lambda kv: -kv[1])] if appl and total > 0 else [])

    h = hourly.dropna()
    days = daily_kwh(h).dropna()
    last28 = days.tail(28)
    weekend = days[days.index.dayofweek >= 5].mean()
    weekday = days[days.index.dayofweek < 5].mean()
    by_hour = h.groupby(h.index.hour).mean()
    months = h.resample("MS").sum(min_count=24 * 20).dropna().tail(12)
    analytics = {
        "years": f"{h.index.min():%Y}-{h.index.max():%Y}",
        "avg_day_kwh": _num(last28.mean(), 1),
        "weekday_kwh": _num(weekday, 1), "weekend_kwh": _num(weekend, 1),
        "busiest_hour": int(by_hour.idxmax()), "quietest_hour": int(by_hour.idxmin()),
        "by_hour_kwh": [_num(v, 3) for v in by_hour.tolist()],
        "months": [{"month": f"{m:%b %Y}", "kwh": _num(v, 0)} for m, v in months.items()],
    }

    flagged = detect_anomalies(res["test"], res["best_model"])
    hits = flagged[flagged["is_anomaly"]].sort_values("z", key=lambda s: s.abs(), ascending=False)
    anomalies = {
        "checked_hours": int(len(flagged)), "found": int(len(hits)),
        "share": _num(len(hits) / len(flagged), 4) if len(flagged) else None,
        "top": [{"time": f"{t:%d %b %Y %H:00}", "kwh": _num(row.kwh, 2), "expected": _num(row.pred, 2)}
                for t, row in hits.head(5).iterrows()],
    }
    imp = feature_importance(res["best_model"])
    model = {"best": res["best_name"], "top_inputs": [{"name": n, "share": _num(v, 3)} for n, v in imp.head(4).items()]}
    for key in ("metrics", "scores"):
        if isinstance(res.get(key), dict):
            model["scores"] = json.loads(pd.Series(res[key]).to_json())
    return {"appliances": appliances, "analytics": analytics, "anomalies": anomalies, "model": model}


def pipeline_part(timeout=10):
    try:
        r = requests.get(f"https://api.github.com/repos/{GITHUB_REPO}/actions/workflows/pipeline.yml/runs",
                         params={"per_page": 1, "status": "completed"}, timeout=timeout)
        r.raise_for_status()
        run = r.json()["workflow_runs"][0]
        return {"conclusion": run["conclusion"], "updated_at": run["updated_at"]}
    except Exception:  # no internet / no runs yet: the app shows "unknown"
        return {"conclusion": None, "updated_at": None}


# ---- everything together ------------------------------------------------------------------------------------
def build_summary(fact, hourly, res, now, budget, readings, devices, sensor_error=None, sensor_demo=False,
                  weather_now=None, pipeline=None):
    model = res["best_model"]
    r = build_report(hourly, model, "Daily", now=now, budget_egp=budget, fact=fact, lang="en", weather=weather_now)
    full, fc, offset = today_series(hourly, model, now)
    # like the website's Forecast page: the next 24 hours from now, compared with the last 24 hours
    explanation = explain_forecast(full.loc[: now - pd.Timedelta(hours=1)], fc.iloc[:24], feature_importance(model))
    return {
        "version": 1,
        "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "as_of_local": f"{now:%Y-%m-%d %H:%M}",
        "bill": bill_part(r, budget),
        "forecast": forecast_part(r, explanation),
        "sensor": sensor_part(readings, devices, sensor_error, sensor_demo),
        "research": research_part(fact, hourly, res, offset, now),
        "pipeline": pipeline if pipeline is not None else pipeline_part(),
        "report_preview": as_whatsapp(r),
    }


def save(summary, cfg=None, timeout=20):
    """Upserts the one row; (ok, message). Uses the SECRET key (GitHub secret), so the table needs no write rule."""
    cfg = cfg or store.supabase_config()
    if not cfg:
        return False, "Supabase is not set up (SUPABASE_URL and SUPABASE_KEY)."
    url, key = cfg
    try:
        r = requests.post(f"{url}/rest/v1/app_summary",
                          json={"id": ROW_ID, "data": summary, "updated_at": summary["updated_at"]},
                          headers=store._headers(key, Prefer="resolution=merge-duplicates,return=minimal"), timeout=timeout)
    except requests.RequestException:
        return False, "Could not reach the database."
    if r.status_code == 404:
        return False, "The table app_summary does not exist yet: run app_summary_setup.sql in Supabase."
    return (True, "Saved.") if r.status_code in (200, 201, 204) else (False, f"The database answered HTTP {r.status_code}.")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="print the summary, save nothing")
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")

    path = uci_path(DATA_DIR)
    if path is None:
        print("No UCI data file in ./data")
        return 1
    fact, _, _ = load_uci(path)
    hourly = to_hourly(fact)
    res = train_and_compare(add_features(hourly))
    now = now_local().floor("h")
    budget = float(os.environ.get("APP_BUDGET_EGP") or 500)

    readings, err = sensor.fetch_readings(24 * 14)
    devices = sensor.load_devices() or sensor_ai.DEFAULT_DEVICES
    w = weather.fetch_tomorrow(weather.DEFAULT_CITY, today=now.date())
    summary = build_summary(fact, hourly, res, now, budget, readings, devices, err, weather_now=w)
    print(f"{now:%Y-%m-%d %H:%M} Cairo: model {res['best_name']}, bill {summary['bill']['projected_egp']} EGP, "
          f"tomorrow {summary['forecast']['tomorrow_kwh']} kWh, sensor AI "
          f"{'on' if summary['sensor']['available'] else 'off: ' + summary['sensor']['reason']}")
    if args.dry_run:
        print(json.dumps(summary, ensure_ascii=False, indent=1)[:4000])
        return 0
    ok, msg = save(summary)
    print(("ok   " if ok else "FAIL ") + "app_summary: " + msg)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
