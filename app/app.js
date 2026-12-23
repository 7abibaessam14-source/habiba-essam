/*
  AmperEC phone app (a web app you add to the home screen; works on iPhone and Android).
  Reads the ESP32 readings and the power save settings/log from Supabase, after signing in.
  Demo mode with made-up data: open the page with ?demo at the end of the address.
*/
(function () {
  "use strict";

  const CFG = window.AMPEREC_CONFIG || {};
  const DEVICE = CFG.device || "esp32-lab-1";
  const VOLTS = CFG.volts || 12;
  const OFFLINE_AFTER_S = 30;
  const DEMO = new URLSearchParams(location.search).has("demo");

  // main color + partner color for the logo; the same choices as the website, plus Blue
  const COLORS = {
    Teal: ["#3FE0D0", "#7CF29B"],
    Blue: ["#4DA3FF", "#7CE7FF"],
    Red: ["#FF5362", "#FF9AA4"],
    Lime: ["#D4FF3A", "#7EDB1F"],
    Gold: ["#FFC845", "#FF9A1F"],
    Violet: ["#BDA4FF", "#7AC8FF"],
  };
  const EVENT_TEXT = {
    warning: "Warning: lamp 2 will switch off soon",
    cancelled: "Cancelled",
    turned_off: "Lamp 2 switched off",
    would_turn_off: "Would switch lamp 2 off (no relay yet)",
    restored: "Lamp 2 switched back on",
  };

  const app = document.getElementById("app");
  let sb = null;
  let tab = "now";
  let timer = null;
  let data = { readings: [], settings: null, events: [], lamp: null, error: null };
  let lampSentAt = 0; // when this phone last sent a Lamp 2 command (for "Waiting for the ESP32…")
  let draft = null; // power save settings being edited
  let isAdmin = false; // only the owner (table app_admins) may change power save; new accounts only view
  let loginMode = "signin";
  let pushOn = false; // this phone has notifications turned on

  // ---------- small helpers ----------
  function store(k, v) {
    try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; }
  }
  function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
  function fmtTime(d) { return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); }
  function ago(s) {
    s = Math.max(0, Math.round(s));
    if (s < 60) return s + " s ago";
    if (s < 3600) return Math.floor(s / 60) + " min ago";
    if (s < 86400) return Math.floor(s / 3600) + " h ago";
    return Math.floor(s / 86400) + " days ago";
  }
  function toast(msg) {
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2600);
  }

  // Light mode needs darker accents so text in that color stays readable (the website's LIGHT_ACCENT, theme.py)
  const LIGHT_ACCENT = { Teal: "#0A706A", Blue: "#1F5FBF", Red: "#C81E33", Lime: "#4A7300", Gold: "#935C00", Violet: "#5B37D6" };
  const MODES = ["dark", "light", "auto"];
  const lightQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;
  function modeName() { const m = store("amperec_mode"); return MODES.includes(m) ? m : "dark"; }
  function isLight() { const m = modeName(); return m === "light" || (m === "auto" && !!lightQuery && lightQuery.matches); }
  function setColor(name) {
    const c = COLORS[name] || COLORS.Teal, light = isLight();
    document.documentElement.classList.toggle("light", light);
    document.documentElement.style.setProperty("--accent", light ? LIGHT_ACCENT[name] || c[0] : c[0]);
    document.documentElement.style.setProperty("--accent2", light ? LIGHT_ACCENT[name] || c[1] : c[1]);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = light ? "#F2EEE8" : "#0A0E1A";
    store("amperec_color", name);
  }
  function colorName() { const n = store("amperec_color"); return COLORS[n] ? n : "Teal"; }

  // the logo mark: A with a lightning bolt, a circuit E, and a C with a leaf; gradient main -> partner color
  let gid = 0;
  function mark(height) {
    const id = "g" + (gid++);
    return `<svg height="${height}" viewBox="0 0 280 150" aria-hidden="true">
      <defs><linearGradient id="${id}" x1="0" x2="1" y1="0" y2="0">
        <stop offset="0" stop-color="var(--accent)"/><stop offset="1" stop-color="var(--accent2)"/></linearGradient></defs>
      <g fill="none" stroke="url(#${id})" stroke-width="9" stroke-linecap="round" stroke-linejoin="round">
        <path d="M30 136 L72 16 L114 136"/>
        <path d="M58 62 L38 98 H62 L44 138" stroke-width="7"/>
        <path d="M96 92 C112 92 116 68 132 68"/>
        <path d="M178 22 H132 V128 H178 M132 75 H166"/>
        <path d="M262 44 A50 50 0 1 0 262 106"/>
      </g>
      <g fill="url(#${id})">
        <circle cx="178" cy="22" r="7"/><circle cx="178" cy="128" r="7"/><circle cx="166" cy="75" r="6"/><circle cx="262" cy="44" r="7"/><circle cx="262" cy="106" r="7"/>
        <path d="M218 98 C200 84 206 58 236 54 C240 80 230 96 218 98 Z"/>
        <circle cx="252" cy="62" r="3"/><circle cx="256" cy="74" r="3"/><circle cx="255" cy="86" r="3"/>
      </g>
      <path d="M218 98 L230 66" stroke="var(--ground)" stroke-width="3" stroke-linecap="round"/>
    </svg>`;
  }
  function wordmark(size) {
    return `<div><div class="word" style="font-size:${size}px"><span class="am">AMPER</span><span class="ec">EC</span></div>
      <div class="tag">SMART ELECTRICAL CONSUMPTION</div></div>`;
  }

  const ICONS = {
    now: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3L4 14h7l-1 7 9-11h-7l1-7z"/></svg>',
    alerts: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 01-3.4 0"/></svg>',
    save: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="18" height="10" rx="2"/><path d="M22 11v2"/><path d="M11 9l-2 3h3l-2 3"/></svg>',
    bill: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2z"/><path d="M9 8h6M9 12h6"/></svg>',
    insights: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></svg>',
    more: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>',
  };

  // ---------- data ----------
  function demoData() {
    const now = Date.now();
    const readings = [];
    for (let i = 720; i > 0; i--) {
      const t = now - i * 5000;
      const a = i > 420 ? 0.07 : i > 200 ? 3.52 : 1.76;
      readings.push({ created_at: new Date(t).toISOString(), current_a: a + 0.04 * Math.sin(i / 3), peak_a: a + 0.2,
                      threshold_a: 1, over_threshold: a > 1, rssi_dbm: -52 });
    }
    const ev = (m, e, a) => ({ created_at: new Date(now - m * 60000).toISOString(), event: e, current_a: a });
    const events = [ev(25, "warning", 3.5), ev(24, "turned_off", 3.5), ev(6, "restored", 1.8), ev(0.3, "warning", 3.5)];
    const settings = data.settings && data.settings._demo ? data.settings
      : { _demo: true, enabled: true, limit_a: 3, after_min: 10, warn_s: 60, lamp_w: 21, lamp2_manual: "auto" };
    // demo: the "ESP32" confirms a command 3 seconds after it was sent
    const prev = data.lamp && data.lamp._demo ? data.lamp : { _demo: true, created_at: new Date(now).toISOString(), lamp2_off: false };
    const lamp = { ...prev, created_at: new Date(now).toISOString() };
    if (settings.lamp2_manual !== "auto" && Date.now() - lampSentAt > 3000) lamp.lamp2_off = settings.lamp2_manual === "off";
    if (settings.lamp2_manual === "auto" && Date.now() - lampSentAt > 3000) lamp.lamp2_off = false;
    return { readings, events, settings, lamp, error: null };
  }

  async function load() {
    await Promise.all([loadWeather(), loadSummary()]);
    if (DEMO) { data = demoData(); return; }
    const since = (h) => new Date(Date.now() - h * 3600000).toISOString();
    try {
      const [r, s, e] = await Promise.all([
        sb.from("sensor_readings").select("created_at,current_a,peak_a,threshold_a,over_threshold,rssi_dbm")
          .eq("device_id", DEVICE).gte("created_at", since(1)).order("created_at", { ascending: true }).limit(2000),
        sb.from("power_save_settings").select("enabled,limit_a,after_min,warn_s,lamp_w,lamp2_manual").eq("device_id", DEVICE),
        sb.from("power_save_events").select("created_at,event,current_a")
          .eq("device_id", DEVICE).gte("created_at", since(24)).order("created_at", { ascending: true }).limit(500),
      ]);
      const err = r.error || s.error || e.error;
      // lamp 2 as the ESP32 last reported it (column lamp2_off); an error only means the column is not there yet
      let lamp = null;
      try {
        const l = await sb.from("sensor_readings").select("created_at,lamp2_off").eq("device_id", DEVICE)
          .order("created_at", { ascending: false }).limit(1);
        lamp = !l.error && l.data && l.data[0] ? l.data[0] : null;
      } catch (x) { lamp = null; }
      data = {
        readings: r.data || [],
        settings: (s.data && s.data[0]) || { enabled: false, limit_a: 3, after_min: 10, warn_s: 60, lamp_w: 21 },
        events: e.data || [],
        lamp,
        error: err ? (err.message || "Could not load the data.") : null,
      };
    } catch (x) {
      data.error = "No internet connection.";
    }
  }

  async function saveSettings(fields) {
    if (DEMO) { Object.assign(data.settings, fields); return null; }
    const { error } = await sb.from("power_save_settings")
      .upsert({ device_id: DEVICE, ...fields, updated_at: new Date().toISOString() }, { onConflict: "device_id" });
    return error ? error.message : null;
  }

  // same rules as powersave.status() on the website
  function powerState() {
    const s = data.settings || {};
    const last = data.events.length ? data.events[data.events.length - 1] : null;
    if (last && last.event === "turned_off") return { state: "turned_off", since: new Date(last.created_at) };
    if (!s.enabled) return { state: "off" };
    if (last && last.event === "warning") {
      const left = s.warn_s - (Date.now() - new Date(last.created_at).getTime()) / 1000;
      if (left > -15) return { state: "warning", left: Math.max(0, Math.round(left)), since: new Date(last.created_at) };
    }
    return { state: "watching" };
  }
  function savedWh() {
    let total = 0, off = null;
    for (const e of data.events) {
      const t = new Date(e.created_at).getTime();
      if (e.event === "turned_off" && off === null) off = t;
      else if (e.event === "restored" && off !== null) { total += t - off; off = null; }
    }
    if (off !== null) total += Date.now() - off;
    return (data.settings ? data.settings.lamp_w : 21) * total / 3600000;
  }
  // groups of readings above the limit, newest first
  function overEpisodes() {
    const out = [];
    let cur = null;
    for (const r of data.readings) {
      if (r.over_threshold) {
        if (!cur) { cur = { start: r.created_at, peak: r.current_a, limit: r.threshold_a }; out.push(cur); }
        cur.peak = Math.max(cur.peak, r.current_a);
        cur.end = r.created_at;
      } else cur = null;
    }
    return out.reverse();
  }

  // ---------- screens ----------
  function chart(readings) {
    if (readings.length < 2) return '<div class="empty small">Not enough readings yet.</div>';
    const W = 320, H = 120, P = 4;
    const t0 = new Date(readings[0].created_at).getTime(), t1 = new Date(readings[readings.length - 1].created_at).getTime();
    const limit = readings[readings.length - 1].threshold_a || 1;
    const max = Math.max(limit * 1.3, ...readings.map((r) => r.current_a)) * 1.1;
    const x = (t) => P + (W - 2 * P) * (t - t0) / Math.max(t1 - t0, 1);
    const y = (a) => H - P - (H - 2 * P) * a / max;
    const pts = readings.map((r) => x(new Date(r.created_at).getTime()).toFixed(1) + "," + y(r.current_a).toFixed(1)).join(" ");
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="Current over the last hour">
      <line x1="0" x2="${W}" y1="${y(limit)}" y2="${y(limit)}" stroke="var(--danger)" stroke-dasharray="4 4" stroke-width="1"/>
      <polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-linejoin="round"/></svg>
      <div class="row small muted"><span>${fmtTime(new Date(t0))}</span><span>limit ${limit.toFixed(1)} A</span><span>${fmtTime(new Date(t1))}</span></div>`;
  }

  function warningCard(ps) {
    return `<div class="card alertcard"><div class="t">Lamp 2 switches off in ${ps.left} s</div>
      <div class="lbl" style="margin:4px 0 ${isAdmin ? 12 : 0}px">Power save: current above ${data.settings.limit_a} A for ${data.settings.after_min} min</div>
      ${isAdmin ? '<button class="btn" data-act="cancel">Cancel</button>' : ""}</div>`;
  }
  function restoreButton() {
    return isAdmin ? '<button class="btn" data-act="restore" style="margin-top:12px">Turn lamp 2 back on</button>' : "";
  }

  function screenNow() {
    const r = data.readings, last = r[r.length - 1];
    const ps = powerState();
    let html = `<div class="head"><div class="brand">${mark(34)}${wordmark(17)}</div></div>`;
    if (data.error) html += `<div class="card alertcard"><div class="t">${esc(data.error)}</div></div>`;
    html += assistantCard();
    if (ps.state === "warning") html += warningCard(ps);
    if (!last) {
      return html + `<div class="card empty">No readings in the last hour.<br>Turn on the ESP32: it sends one reading every 5 seconds.</div>` + weatherCard();
    }
    const age = (Date.now() - new Date(last.created_at).getTime()) / 1000;
    const online = age <= OFFLINE_AFTER_S;
    const peak = Math.max(...r.map((x) => x.peak_a));
    const alerts = r.filter((x) => x.over_threshold).length;
    html += `<div class="card row"><span><span class="dot" style="background:${online ? "var(--ok)" : "var(--danger)"}"></span>${esc(DEVICE)} ${online ? "online" : "offline"}</span>
      <span class="pill">${ago(age)}</span></div>`;
    if (online && last.over_threshold) html += `<div class="card alertcard"><div class="t">Current above the limit (${last.current_a.toFixed(2)} A &gt; ${last.threshold_a.toFixed(2)} A)</div></div>`;
    html += `<div class="card center"><div class="lbl">Current now</div><div class="big">${last.current_a.toFixed(2)} A</div>
      <div class="lbl">about ${(last.current_a * VOLTS).toFixed(1)} W at ${VOLTS} V</div></div>
      <div class="card"><div class="lbl" style="margin-bottom:8px">Last hour</div>${chart(r)}</div>
      <div class="grid2"><div class="card"><div class="lbl">Peak</div><div class="mid">${peak.toFixed(2)} A</div></div>
      <div class="card"><div class="lbl">Readings above limit</div><div class="mid">${alerts}</div></div></div>
      <div style="height:12px"></div>${weatherCard()}`;
    return html;
  }

  function screenAlerts() {
    const ps = powerState();
    let html = `<div class="head"><h1>Alerts</h1></div>`;
    if (ps.state === "warning") html += warningCard(ps);
    html += notifyCard();
    if (ps.state === "turned_off") {
      html += `<div class="card alertcard"><div class="t">Lamp 2 is off (power save, ${fmtTime(ps.since)})</div>${restoreButton()}</div>`;
    }
    const items = [];
    for (const e of data.events) items.push({ t: new Date(e.created_at), title: EVENT_TEXT[e.event] || e.event, sub: `Power save · ${(e.current_a || 0).toFixed(2)} A` });
    for (const o of overEpisodes()) items.push({ t: new Date(o.start), title: `Current above ${o.limit.toFixed(1)} A`, sub: `Peak ${o.peak.toFixed(2)} A · until ${fmtTime(new Date(o.end))}` });
    items.sort((a, b) => b.t - a.t);
    if (!items.length) return html + `<div class="card empty">No alerts in the last 24 hours.</div>`;
    return html + items.slice(0, 60).map((i) => `<div class="card"><div class="row"><span>${esc(i.title)}</span><span class="small muted">${fmtTime(i.t)}</span></div>
      <div class="lbl" style="margin-top:3px">${esc(i.sub)}</div></div>`).join("");
  }

  function stepper(key, value, unit, step, digits) {
    return `<div class="stepper"><button data-step="${key}" data-d="-${step}" aria-label="Less">−</button>
      <span>${Number(value).toFixed(digits)} ${unit}</span><button data-step="${key}" data-d="${step}" aria-label="More">+</button></div>`;
  }

  function screenSave() {
    if (!draft) draft = { ...(data.settings || {}) };
    const ps = powerState();
    const times = data.events.filter((e) => e.event === "turned_off").length;
    let html = `<div class="head"><h1>Power save</h1></div>`;
    if (ps.state === "warning") html += warningCard(ps);
    if (ps.state === "turned_off") {
      html += `<div class="card alertcard"><div class="t">Lamp 2 is off since ${fmtTime(ps.since)}</div>${restoreButton()}</div>`;
    }
    if (!isAdmin) {
      const s = data.settings || {};
      return html + `<div class="card"><div class="field"><span>Power save mode</span><span class="pill">${s.enabled ? "On" : "Off"}</span></div>
        <div class="field"><span class="lbl">Switch off above</span><span>${Number(s.limit_a).toFixed(1)} A</span></div>
        <div class="field"><span class="lbl">For more than</span><span>${Number(s.after_min).toFixed(0)} min</span></div>
        <div class="field"><span class="lbl">Warning first</span><span>${Number(s.warn_s).toFixed(0)} s</span></div></div>
        <p class="small muted center" style="margin:0 0 12px">Only the owner can change power save.</p>
        <div class="grid2" style="margin-bottom:12px"><div class="card"><div class="lbl">Saved (24 h)</div><div class="mid" style="color:var(--accent)">${savedWh().toFixed(1)} Wh</div></div>
        <div class="card"><div class="lbl">Times off (24 h)</div><div class="mid">${times}</div></div></div>
        ${lampCard()}${colorCard()}${cityCard()}${DEMO ? "" : '<button class="btn ghost" data-act="logout">Sign out</button>'}`;
    }
    html += `<div class="card"><div class="field"><span>Power save mode</span>
        <button class="switch ${draft.enabled ? "on" : ""}" data-act="toggle" aria-label="Power save mode" aria-pressed="${!!draft.enabled}"></button></div>
      <div class="field"><span class="lbl">Switch off above</span>${stepper("limit_a", draft.limit_a, "A", 0.5, 1)}</div>
      <div class="field"><span class="lbl">For more than</span>${stepper("after_min", draft.after_min, "min", 1, 0)}</div>
      <div class="field"><span class="lbl">Warning first</span>${stepper("warn_s", draft.warn_s, "s", 10, 0)}</div>
      <div class="field"><span class="lbl">Lamp 2 power</span>${stepper("lamp_w", draft.lamp_w, "W", 1, 0)}</div></div>
      <button class="btn" data-act="save" style="margin-bottom:12px">Save</button>
      <div class="grid2" style="margin-bottom:12px"><div class="card"><div class="lbl">Saved (24 h)</div><div class="mid" style="color:var(--accent)">${savedWh().toFixed(1)} Wh</div></div>
      <div class="card"><div class="lbl">Times off (24 h)</div><div class="mid">${times}</div></div></div>
      ${lampCard()}${colorCard()}${cityCard()}
      ${DEMO ? "" : '<button class="btn ghost" data-act="logout">Sign out</button>'}`;
    return html;
  }
  // ---------- tomorrow's weather (Open-Meteo, free, no key) - same rules as weather.py on the website ----------
  const CITIES = {
    "Cairo": [30.0444, 31.2357], "Giza": [30.0131, 31.2089], "Alexandria": [31.2001, 29.9187], "Port Said": [31.2653, 32.3019],
    "Ismailia": [30.5965, 32.2715], "Suez": [29.9668, 32.5498], "Mansoura": [31.0409, 31.3785], "Tanta": [30.7865, 31.0004],
    "Zagazig": [30.5877, 31.5020], "Asyut": [27.1809, 31.1837], "Luxor": [25.6872, 32.6396], "Aswan": [24.0889, 32.8998],
    "Hurghada": [27.2579, 33.8116], "Sharm El Sheikh": [27.9158, 34.3299],
  };
  const SKY = [[[0], "☀️", "clear sky"], [[1, 2], "🌤️", "partly cloudy"], [[3], "☁️", "cloudy"], [[45, 48], "☁️", "fog"],
    [[51, 53, 55, 56, 57], "🌦️", "drizzle"], [[61, 63, 65, 66, 67, 80, 81, 82], "🌧️", "rain"], [[71, 73, 75, 77, 85, 86], "❄️", "snow"],
    [[95, 96, 99], "⛈️", "thunderstorm"]];
  let wx = null, wxKey = "", wxTried = 0;
  function cityName() { const c = store("amperec_city"); return CITIES[c] ? c : "Cairo"; }
  function cairoDate(offsetDays) {
    return new Date(Date.now() + offsetDays * 86400000).toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  }
  async function loadWeather(force) {
    const city = cityName(), key = city + cairoDate(0);
    if (DEMO) { wx = { city, tmax: 38, tmin: 26, rain: 5, code: 0 }; return; }
    if (!force && key === wxKey && (wx || Date.now() - wxTried < 600000)) return; // once per day and city; retry after 10 min
    wxKey = key; wxTried = Date.now();
    try {
      const [lat, lon] = CITIES[city];
      const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&timezone=Africa%2FCairo&forecast_days=3` +
        "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code");
      const d = (await r.json()).daily, i = d.time.indexOf(cairoDate(1));
      wx = i < 0 ? null : { city, tmax: d.temperature_2m_max[i], tmin: d.temperature_2m_min[i],
                            rain: d.precipitation_probability_max ? d.precipitation_probability_max[i] : null, code: d.weather_code[i] };
    } catch (e) { wx = null; }
  }
  // the weather right now (for "weather now?" in Ask AmperEC); fetched when asked, at most every 15 minutes
  const WEATHER_WORDS = ["weather", "tomorrow", "hot", "cold", "temperature", "الطقس", "الجو", "بكرة", "بكره", "حر", "برد", "درجة الحرارة"];
  let wxNow = null, wxNowAt = 0;
  async function loadWeatherNow() {
    const city = cityName();
    if (DEMO) { wxNow = { city, temp: 31, feels: 33, code: 1 }; return; }
    if (wxNow && wxNow.city === city && Date.now() - wxNowAt < 900000) return;
    try {
      const [lat, lon] = CITIES[city];
      const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&timezone=Africa%2FCairo` +
        "&current=temperature_2m,apparent_temperature,weather_code");
      const c = (await r.json()).current;
      wxNow = { city, temp: c.temperature_2m, feels: c.apparent_temperature, code: c.weather_code };
      wxNowAt = Date.now();
    } catch (e) { wxNow = null; }
  }
  function wxBand(w) {
    if (w.tmax >= 35) return "very_hot";
    if (w.tmax >= 30) return "hot";
    if (w.tmin < 10) return "cold";
    if (w.tmax < 22) return "cool";
    return "mild";
  }
  function wxTips(w) {
    const hi = Math.round(w.tmax) + "°C", lo = Math.round(w.tmin) + "°C";
    const t = {
      very_hot: [`Very hot tomorrow (${hi}): set the AC to 24-25°C, not 18. Every degree warmer uses less electricity.`,
                 "Close the curtains on sunny windows in the afternoon to keep the heat out.",
                 "Run the washing machine, iron and water heater early in the morning or at night, not at midday."],
      hot: [`Warm tomorrow (${hi}): try the fan first; if you need the AC, keep it at 25°C with doors and windows closed.`,
            "Switch the AC off in empty rooms."],
      mild: [`Pleasant weather tomorrow (${hi}): open the windows and give the AC a day off.`,
             "Dry clothes in the sun and use daylight instead of lamps."],
      cool: [`Cool tomorrow (${lo} to ${hi}): no AC needed.`,
             "Turn the water heater on only about an hour before you need hot water, not all day."],
      cold: [`Cold night tomorrow (${lo}): use a blanket instead of running a heater all night.`,
             "If you use a heater, heat one room and keep its door closed.",
             "Turn the water heater on only about an hour before you need hot water."],
    }[wxBand(w)].slice();
    if (w.rain >= 50) t.push("Rain is likely: unplug any devices that are outdoors.");
    return t.slice(0, 3);
  }
  function weatherCard() {
    if (!wx) return "";
    const s = SKY.find((x) => x[0].includes(wx.code)) || [[], "🌡️", ""];
    return `<div class="card"><div class="row"><span class="lbl">Tomorrow in ${esc(wx.city)}</span><span class="pill">${s[1]} ${s[2]}</span></div>
      <div class="mid" style="margin:4px 0 8px">${Math.round(wx.tmax)}° <span class="muted" style="font-size:16px">/ ${Math.round(wx.tmin)}°C</span>
      ${wx.rain >= 30 ? `<span class="small muted">· ${wx.rain}% rain</span>` : ""}</div>
      ${wxTips(wx).map((t) => `<div class="small" style="margin:6px 0;display:flex;gap:8px"><span>💡</span><span>${esc(t)}</span></div>`).join("")}</div>`;
  }
  function cityCard() {
    return `<div class="card"><div class="field"><span class="lbl">City for the weather tips</span>
      <select id="citysel" style="background:var(--panel2);border:0;border-radius:10px;padding:8px 10px;font-size:15px">
      ${Object.keys(CITIES).map((c) => `<option ${c === cityName() ? "selected" : ""}>${c}</option>`).join("")}</select></div></div>`;
  }

  // ---------- phone notifications ----------
  function pushSupport() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      const ios = /iPhone|iPad/.test(navigator.userAgent);
      return ios && !navigator.standalone ? "add" : "no";
    }
    return "yes";
  }
  function notifyCard() {
    if (DEMO) return "";
    const sup = pushSupport();
    let body;
    if (sup === "add") body = '<div class="lbl">On iPhone, notifications work only from the app on your home screen: Safari → Share → Add to Home Screen, then open AmperEC from there (iOS 16.4 or newer).</div>';
    else if (sup === "no") body = '<div class="lbl">This browser cannot show notifications.</div>';
    else if (Notification.permission === "denied") body = '<div class="lbl">Notifications are blocked. Allow them in your phone settings for AmperEC.</div>';
    else body = `<div class="row"><div><div>${pushOn ? "Notifications are on" : "Get alerts on this phone"}</div>
        <div class="lbl">Current above the limit and power save warnings</div></div>
        <button class="switch ${pushOn ? "on" : ""}" data-act="push" aria-label="Notifications" aria-pressed="${pushOn}"></button></div>`;
    return `<div class="card"><div class="lbl" style="margin-bottom:8px">Notifications</div>${body}</div>`;
  }
  function b64ToBytes(s) {
    const pad = "=".repeat((4 - (s.length % 4)) % 4);
    const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }
  async function checkPush() {
    pushOn = false;
    if (DEMO || pushSupport() !== "yes" || Notification.permission !== "granted") return;
    try { const reg = await navigator.serviceWorker.ready; pushOn = !!(await reg.pushManager.getSubscription()); } catch (e) { pushOn = false; }
  }
  async function togglePush() {
    const reg = await navigator.serviceWorker.ready;
    if (pushOn) {
      const sub = await reg.pushManager.getSubscription();
      if (sub) { await sb.from("push_subscriptions").delete().eq("endpoint", sub.endpoint); await sub.unsubscribe(); }
      pushOn = false;
      return "Notifications turned off on this phone.";
    }
    if ((await Notification.requestPermission()) !== "granted") return "Notifications were not allowed.";
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(CFG.vapidPublicKey) });
    const j = sub.toJSON();
    const { error } = await sb.from("push_subscriptions").upsert({ endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth }, { onConflict: "endpoint" });
    if (error) { await sub.unsubscribe(); return "Could not save: " + error.message; }
    pushOn = true;
    return "Notifications are on.";
  }

  // same rules as powersave.lamp_check() on the website: ok / waiting / not_confirmed / unknown
  function lampCheck(mode) {
    const l = data.lamp;
    if (!l || l.lamp2_off === null || l.lamp2_off === undefined) return { check: "unknown" };
    const age = (Date.now() - new Date(l.created_at).getTime()) / 1000;
    if (age > 30) return { check: "unknown" };
    const off = !!l.lamp2_off;
    if ((mode !== "on" && mode !== "off") || off === (mode === "off")) return { check: "ok", off, age };
    return { check: Date.now() - lampSentAt < 30000 ? "waiting" : "not_confirmed", off, age };
  }
  function lampStateLine(mode) {
    const s = lampCheck(mode);
    if (s.check === "unknown") return `<div class="lbl small" style="margin-top:8px">Lamp 2 state: unknown (ESP32 offline or not reporting yet)</div>`;
    const now = s.off ? "OFF" : "ON";
    if (s.check === "ok") return `<div class="row" style="margin-top:10px"><span><span class="dot" style="background:${s.off ? "var(--danger)" : "var(--ok)"}"></span>Lamp 2 is ${now}</span><span class="pill">confirmed ${ago(s.age)}</span></div>`;
    if (s.check === "waiting") return `<div class="row" style="margin-top:10px"><span>⏳ Waiting for the ESP32…</span><span class="pill">still ${now}</span></div>`;
    return `<div class="lbl small" style="margin-top:10px;color:var(--danger)">The ESP32 has not switched lamp 2 yet (still ${now}). Check its Wi-Fi.</div>`;
  }
  function lampCard() {
    const mode = (data.settings && data.settings.lamp2_manual) || "auto";
    const names = { auto: "Auto", on: "On", off: "Off" };
    if (!isAdmin) return `<div class="card"><div class="row"><span>Lamp 2</span><span class="pill">${names[mode]}</span></div>${lampStateLine(mode)}</div>`;
    return `<div class="card"><div class="lbl" style="margin-bottom:8px">Lamp 2 by hand</div>
      <div class="seg" style="margin:0">${["auto", "on", "off"].map((m) =>
        `<button data-lamp="${m}" class="${m === mode ? "sel" : ""}">${m === "on" ? "💡 " : m === "off" ? "⏻ " : ""}${names[m]}</button>`).join("")}</div>
      ${lampStateLine(mode)}
      <div class="lbl small" style="margin-top:8px">Auto = power save decides. The ESP32 switches within a few seconds and confirms it here.</div></div>`;
  }
  async function setLamp(mode) {
    const err = await saveSettings({ lamp2_manual: mode });
    if (!err && data.settings) { data.settings.lamp2_manual = mode; lampSentAt = Date.now(); }
    return err;
  }

  // ---------- voice assistant: ask by voice (or by typing), it answers out loud ----------
  let answer = null, listening = false;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  function voiceLang() { return store("amperec_voice") === "ar" ? "ar" : "en"; }
  function assistantCard() {
    const ar = voiceLang() === "ar";
    return `<div class="card"><div class="row"><span class="lbl">${ar ? "اسأل AmperEC" : "Ask AmperEC"}</span>
      <button class="pill" data-act="voicelang" style="border:0;cursor:pointer">${ar ? "العربية" : "English"}</button></div>
      <div style="display:flex;gap:8px;margin-top:10px">
        ${SR ? `<button class="btn" data-act="mic" style="width:auto;padding:10px 16px" aria-label="Speak">${listening ? "…" : "🎤"}</button>` : ""}
        <input id="ask" placeholder="${ar ? "مثلًا: كام التيار دلوقتي؟" : "e.g. How much current now?"}" dir="auto"
          style="flex:1;min-width:0;padding:10px 12px;border-radius:12px;border:1px solid var(--line);background:var(--panel);font-size:16px">
        <button class="btn ghost" data-act="ask" style="width:auto;padding:10px 14px">${ar ? "اسأل" : "Ask"}</button>
        ${DEMO ? "" : `<button class="btn ghost" data-act="photo" style="width:auto;padding:10px 12px" aria-label="${ar ? "صورة العداد" : "Meter photo"}">📷</button>`}</div>
      ${answer ? `<div style="margin-top:12px" dir="auto"><div class="lbl small">${esc(answer.q)}</div><div style="margin-top:4px">${esc(answer.a)}</div></div>` : ""}
      ${SR ? "" : `<div class="lbl small" style="margin-top:8px">${ar ? "المتصفح ده مش بيدعم الصوت؛ اكتب سؤالك." : "Voice is not supported in this browser; type your question."}</div>`}</div>`;
  }
  function has(q, words) { return words.some((w) => q.includes(w)); }
  async function reply(qRaw) {
    const q = qRaw.toLowerCase(), ar = voiceLang() === "ar";
    const r = data.readings, last = r[r.length - 1];
    const online = last && (Date.now() - new Date(last.created_at).getTime()) / 1000 <= OFFLINE_AFTER_S;
    if (has(q, ["turn off", "switch off", "اطفي", "اقفل", "طفي"]) && has(q, ["lamp", "light", "لمبة", "النور", "اللمبه"])) {
      if (!isAdmin) return ar ? "بس صاحب المشروع يقدر يتحكم في اللمبة." : "Only the owner can switch the lamp.";
      const e = await setLamp("off");
      return e ? (ar ? "معرفتش أبعت الأمر." : "I could not send that.") : (ar ? "تمام، هطفي لمبة 2 خلال ثواني. هتلاقي التأكيد في تاب Power save." : "OK, lamp 2 switches off within a few seconds. The Power save tab shows when it is confirmed.");
    }
    if (has(q, ["turn on", "switch on", "ولع", "شغل", "افتح"]) && has(q, ["lamp", "light", "لمبة", "النور", "اللمبه"])) {
      if (!isAdmin) return ar ? "بس صاحب المشروع يقدر يتحكم في اللمبة." : "Only the owner can switch the lamp.";
      const e = await setLamp("on");
      return e ? (ar ? "معرفتش أبعت الأمر." : "I could not send that.") : (ar ? "تمام، هولّع لمبة 2 خلال ثواني. هتلاقي التأكيد في تاب Power save." : "OK, lamp 2 switches on within a few seconds. The Power save tab shows when it is confirmed.");
    }
    if (has(q, WEATHER_WORDS)) {
      // "tomorrow" -> tomorrow's forecast; anything else ("weather now", "is it hot?") -> the weather right now
      if (has(q, ["tomorrow", "بكرة", "بكره"])) {
        if (!wx) return ar ? "معرفتش أجيب طقس بكرة دلوقتي." : "I could not get tomorrow's weather right now.";
        const t = wxTips(wx)[0];  // the tips are in English: the Arabic answer gives its own short tip
        const tAr = wx.tmax >= 30 ? "خلي التكييف على 24 أو 25 درجة." : wx.tmax < 22 ? "مش محتاج تكييف بكرة." : "افتح الشبابيك وريّح التكييف.";
        return ar ? `بكرة في ${wx.city} العظمى ${Math.round(wx.tmax)} والصغرى ${Math.round(wx.tmin)} درجة. ${tAr}`
                  : `Tomorrow in ${wx.city}: high ${Math.round(wx.tmax)}, low ${Math.round(wx.tmin)} degrees. ${t}`;
      }
      await loadWeatherNow();
      if (!wxNow) return ar ? "معرفتش أجيب الطقس دلوقتي." : "I could not get the weather right now.";
      const sky = (SKY.find((x) => x[0].includes(wxNow.code)) || [[], "", ""])[2];
      const tip = wxNow.temp >= 30 ? (ar ? " لو شغال تكييف، خليه على 24 أو 25 درجة." : " If the AC is on, keep it at 24-25°C.")
                : wxNow.temp <= 15 ? (ar ? " الجو برد: شغّل السخان قبل ما تحتاجه بساعة بس." : " It is cold: turn the water heater on only an hour before you need it.") : "";
      const later = wx ? (ar ? ` بكرة العظمى ${Math.round(wx.tmax)} والصغرى ${Math.round(wx.tmin)}.` : ` Tomorrow: high ${Math.round(wx.tmax)}, low ${Math.round(wx.tmin)}.`) : "";
      return ar ? `دلوقتي في ${wxNow.city} ${Math.round(wxNow.temp)} درجة (الإحساس ${Math.round(wxNow.feels)}).${tip}${later}`
                : `Now in ${wxNow.city}: ${Math.round(wxNow.temp)}°C, feels like ${Math.round(wxNow.feels)}°C${sky ? ", " + sky : ""}.${tip}${later}`;
    }
    if (has(q, ["power save", "saving", "توفير", "التوفير"])) {
      const s = powerState().state;
      const en = { off: "Power save is off.", watching: "Power save is on and watching.", warning: "Power save is about to switch lamp 2 off.", turned_off: "Power save has switched lamp 2 off." };
      const a = { off: "وضع التوفير مقفول.", watching: "وضع التوفير شغال ومراقب.", warning: "وضع التوفير هيطفي لمبة 2 حالًا.", turned_off: "وضع التوفير طفى لمبة 2." };
      return (ar ? a : en)[s] + (ar ? ` وفّرت ${savedWh().toFixed(1)} وات ساعة النهارده.` : ` Saved ${savedWh().toFixed(1)} watt hours in the last day.`);
    }
    if (has(q, ["alert", "warning", "تنبيه", "تنبيهات", "مشكلة"])) {
      const n = r.filter((x) => x.over_threshold).length;
      return ar ? `في آخر ساعة فيه ${n} قراءة فوق الحد.` : `${n} readings were above the limit in the last hour.`;
    }
    if (has(q, ["online", "offline", "connected", "esp", "متصل", "شغال"]) && !has(q, ["current", "تيار"])) {
      return online ? (ar ? "الجهاز متصل وبيبعت قراءات." : "The device is online and sending readings.")
                    : (ar ? "الجهاز مش متصل دلوقتي." : "The device is offline right now.");
    }
    if (has(q, ["hour", "used", "energy", "consum", "استهلك", "استهلاك", "ساعة"])) {
      if (!r.length) return ar ? "مفيش قراءات في آخر ساعة." : "There are no readings in the last hour.";
      const wh = r.reduce((s, x) => s + x.current_a, 0) / r.length * VOLTS;
      return ar ? `في آخر ساعة استهلكت حوالي ${wh.toFixed(0)} وات ساعة.` : `In the last hour you used about ${wh.toFixed(0)} watt hours.`;
    }
    if (has(q, ["current", "now", "watt", "power", "how much", "تيار", "دلوقتي", "الآن", "كام", "وات"])) {
      if (!last) return ar ? "مفيش قراءات لسه." : "There are no readings yet.";
      return ar ? `التيار دلوقتي ${last.current_a.toFixed(2)} أمبير، يعني حوالي ${(last.current_a * VOLTS).toFixed(0)} وات.`
                : `Right now the current is ${last.current_a.toFixed(2)} amps, about ${(last.current_a * VOLTS).toFixed(0)} watts.`;
    }
    return ar ? "ممكن تسألني: كام التيار دلوقتي؟ استهلكت كام؟ الطقس دلوقتي أو بكرة؟ وضع التوفير؟ أو قول: اطفي اللمبة."
              : "You can ask: how much current now? how much did I use? the weather now or tomorrow? power save? or say: turn off the lamp.";
  }
  function speak(text) {
    try {
      if (!("speechSynthesis" in window)) return;
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = voiceLang() === "ar" ? "ar-EG" : "en-US";
      speechSynthesis.speak(u);
    } catch (e) { /* no voice: the answer is still shown */ }
  }
  // the smart answer: the Supabase Edge Function "ask" (Groq, same AI as the website's Meter assistant). The Groq key
  // stays in Supabase, never in the app. Lamp commands stay here (they need the owner's rights), and when the function
  // cannot be reached the simple answers above are used, so the card always answers.
  const LAMP_WORDS = ["lamp", "light", "لمبة", "النور", "اللمبه"];
  let chat = [];
  async function smartReply(q) {
    // lamp commands and weather questions are answered here: the app has the live weather, the smart AI does not
    if (DEMO || !sb || has(q.toLowerCase(), LAMP_WORDS) || has(q.toLowerCase(), WEATHER_WORDS)) return null;
    try {
      const { data: d, error } = await sb.functions.invoke("ask", { body: { question: q, lang: voiceLang(), history: chat.slice(-6) } });
      if (error || !d || !d.answer) return null;
      chat.push({ role: "user", content: q }, { role: "assistant", content: d.answer });
      return d.answer;
    } catch (e) { return null; }
  }
  async function ask(q) {
    q = (q || "").trim();
    if (!q) return;
    answer = { q, a: "…" };
    render();
    answer = { q, a: (await smartReply(q)) || (await reply(q)) };
    render();
    speak(answer.a);
  }
  async function readPhoto(file) {
    const ar = voiceLang() === "ar";
    answer = { q: ar ? "📷 صورة العداد" : "📷 Meter photo", a: "…" };
    render();
    try {
      const img = await createImageBitmap(file);
      const s = Math.min(1, 1280 / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      const photo = c.toDataURL("image/jpeg", 0.85).split(",")[1];
      const { data: d, error } = await sb.functions.invoke("ask", { body: { photo, lang: voiceLang() } });
      if (error || !d) throw new Error("no answer");
      const a = d.reading != null ? `${ar ? "القراءة" : "Reading"}: ${d.reading} kWh. ${d.answer}` : d.answer;
      answer.a = a;
    } catch (e) {
      answer.a = ar ? "معرفتش أقرا الصورة دلوقتي. جرّب تاني أو استخدم صفحة مساعد العداد في الموقع." : "I could not read the photo right now. Try again, or use the Meter assistant page on the website.";
    }
    render();
    speak(answer.a);
  }
  function listen() {
    const rec = new SR();
    rec.lang = voiceLang() === "ar" ? "ar-EG" : "en-US";
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    listening = true; render();
    rec.onresult = (e) => { listening = false; ask(e.results[0][0].transcript); };
    rec.onerror = (e) => { listening = false; render(); toast(e.error === "not-allowed" ? "Allow the microphone for AmperEC." : "I did not catch that. Try again or type."); };
    rec.onend = () => { if (listening) { listening = false; render(); } };
    rec.start();
  }

  // ---------- Bill, Insights and More: numbers worked out every hour by app_summary.py (GitHub Actions) ----------
  // The app cannot run Python or the trained model, so it shows the results the job saved in the table app_summary:
  // the same code as the website, so the numbers match.
  let summary = null, summaryAt = 0, summaryErr = null, userEmail = "";
  async function loadSummary(force) {
    if (DEMO) { summary = demoSummary(); summaryErr = null; return; }
    if (!force && Date.now() - summaryAt < 300000) return; // the job runs once an hour: every 5 minutes is plenty
    summaryAt = Date.now();
    try {
      const { data: d, error } = await sb.from("app_summary").select("data,updated_at").eq("id", "home").maybeSingle();
      if (error) summaryErr = /does not exist|relation|schema cache/i.test(error.message) ? "The app_summary table is not set up yet (app_summary_setup.sql)." : error.message;
      else if (!d) summaryErr = "No numbers yet: the hourly job has not run.";
      else { summary = d.data; summaryErr = null; }
    } catch (e) { summaryErr = "No internet connection."; }
  }
  function demoSummary() {
    const now = new Date().toISOString();
    return {
      updated_at: now,
      bill: { month: "December 2026", as_of: "05 Dec", remaining_days: 26, used_kwh: 160, used_egp: 152, projected_kwh: 981.3,
        projected_egp: 1898, low_egp: 1816, high_egp: 1985, prev_egp: 1745, budget_egp: 500, over_budget_egp: 1398,
        tiers: [[50, 0.68], [100, 0.98], [200, 1.15], [350, 1.73], [650, 2.14], [1000, 2.41], [null, 2.74]].map(([u, p]) => ({ upto: u, price: p })),
        tier_index: 5, price_now: 2.41, next_tier: { at_kwh: 1000, price: 2.74 }, co2_kg: 442, daily_kwh: [29.3, 39.1, 24.7, 28.5, 38.5],
        tips: [{ kind: "warn", text: "Your use on 05 Dec was 24% higher than your usual day (38.5 kWh vs 31.0 kWh)." },
               { kind: "warn", text: "You are close to the next price tier: after 1,000 kWh each kWh costs 2.74 EGP." },
               { kind: "info", text: "Your busiest hour is around 20:00. Moving washing or water heating away from that hour spreads the load." }] },
      forecast: { today_kwh: 38.5, today_egp: 74, tomorrow_kwh: 36.3, tomorrow_egp: 70, change: -0.057, trend: "lower",
        headline: "The next 24 hours should use 33.9 kWh, 23% more than the last 24 hours (27.6 kWh).",
        reasons: ["It is mostly a weekend day (Sunday). In this home weekend days use 23% more than weekdays on average.",
                  "The same 24 hours last week used 27.5 kWh.", "The busiest hour should be around 20:00 (2.70 kWh in that hour).",
                  "The model relies most on the use one hour before and the time of day (50% and 10% of its decisions)."],
        hourly_kwh: [1.0, 0.6, 0.5, 0.4, 0.4, 0.5, 0.7, 0.9, 1.5, 1.6, 1.8, 2.1, 2.3, 2.1, 2.0, 1.8, 1.8, 2.0, 2.3, 2.6, 2.7, 2.3, 1.5, 0.8] },
      sensor: { available: true, demo: true, on_now: ["Lamp (12 V 21 W)"],
        usage: [{ device: "Lamp (12 V 21 W)", times_on: 15, hours_on: 78, energy_wh: 1638 }, { device: "Fan (12 V)", times_on: 28, hours_on: 84, energy_wh: 252 },
                { device: "LED strip", times_on: 14, hours_on: 42, energy_wh: 226.8 }],
        anomalies: [{ time: now, kind: "on at night", message: "1.75 A was on at 03:00 at night for 60 min. Left on by mistake?" }],
        maintenance: [{ device: "Fan (12 V)", days: 14, level_a: 0.27, status: "check", message: "Draws 34% more current per month than when it started. A tired motor or a failing part? Check or clean it." },
                      { device: "Lamp (12 V 21 W)", days: 14, level_a: 1.75, status: "ok", message: "Its current is steady." }],
        occupancy: { state: "home", message: "Someone is probably home: a device was switched 12 min ago." } },
      research: { appliances: [{ name: "Other (not sub-metered)", kwh: 74.1, share: 0.555 }, { name: "Water heater & AC", kwh: 47.7, share: 0.358 },
                               { name: "Laundry", kwh: 8.3, share: 0.062 }, { name: "Kitchen", kwh: 3.3, share: 0.025 }],
        analytics: { years: "2006-2010", avg_day_kwh: 28.7, weekday_kwh: 24.8, weekend_kwh: 29.6, busiest_hour: 20, quietest_hour: 4,
          by_hour_kwh: [0.66, 0.54, 0.48, 0.45, 0.44, 0.45, 0.79, 1.5, 1.46, 1.33, 1.26, 1.25, 1.21, 1.15, 1.08, 0.99, 0.95, 1.06, 1.33, 1.73, 1.9, 1.88, 1.41, 0.9],
          months: [{ month: "Sep 2010", kwh: 607 }, { month: "Oct 2010", kwh: 866 }, { month: "Nov 2010", kwh: 743 }] },
        anomalies: { checked_hours: 6688, found: 65, share: 0.0097, top: [{ time: "21 Feb 2010 11:00", kwh: 5.09, expected: 1.4 }, { time: "20 Nov 2010 18:00", kwh: 5.63, expected: 2.19 }] },
        model: { best: "XGBoost", top_inputs: [{ name: "lag_1", share: 0.5 }, { name: "hour", share: 0.1 }] } },
      pipeline: { conclusion: "success", updated_at: now },
      report_preview: "⚡ *AmperEC – Daily report*\nToday: *38.5 kWh* ≈ 74 EGP\n📉 Tomorrow: 36.3 kWh, LOWER than today by 6%\n🧾 December: expected 1,898 EGP",
    };
  }
  function n0(x) { return x == null ? "—" : Math.round(x).toLocaleString("en-US"); }
  function n1(x) { return x == null ? "—" : Number(x).toFixed(1); }
  function pct(x) { return x == null ? "—" : Math.round(x * 100) + "%"; }
  function updatedLine() {
    if (!summary || !summary.updated_at) return "";
    const s = (Date.now() - new Date(summary.updated_at).getTime()) / 1000;
    return `<p class="small muted center" style="margin:4px 0 12px">Updated ${ago(s)} · worked out by the same code as the website${s > 3 * 3600 ? " · the hourly job may be late" : ""}</p>`;
  }
  function noSummary() {
    return `<div class="card empty">${esc(summaryErr || "Loading…")}</div>`;
  }
  function bars(values, opts) {
    const v = (values || []).map((x) => Number(x) || 0);
    if (!v.length) return "";
    const W = 320, H = 90, gap = 2, bw = (W - gap * (v.length - 1)) / v.length, max = Math.max(...v, 1e-9);
    const hi = opts && opts.highlight;
    return `<svg class="bars" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${v.map((x, i) =>
      `<rect x="${(i * (bw + gap)).toFixed(1)}" y="${(H - H * x / max).toFixed(1)}" width="${bw.toFixed(1)}" height="${(H * x / max).toFixed(1)}" rx="2"
        fill="var(--accent)" opacity="${hi == null || hi === i ? 1 : 0.45}"/>`).join("")}</svg>
      ${opts && opts.labels ? `<div class="row small muted">${opts.labels.map((l) => `<span>${esc(l)}</span>`).join("")}</div>` : ""}`;
  }
  const TIP_ICON = { warn: "⚠️", good: "✅", info: "💡" };
  const INPUT_WORDS = { hour: "the time of day", dayofweek: "the day of the week", month: "the month", is_weekend: "weekend or not",
    lag_1: "the use one hour before", lag_2: "the use two hours before", lag_24: "the same hour yesterday", lag_168: "the same hour last week",
    roll_mean_24: "the last 24 hours' average", roll_std_24: "how much use changed lately", temp: "the temperature" };  // like explain.py

  function screenBill() {
    let html = `<div class="head"><h1>Bill</h1></div>`;
    if (!summary) return html + noSummary();
    const b = summary.bill;
    html += `<div class="card center"><div class="lbl">${esc(b.month)} · expected at month end</div>
      <div class="big" style="font-size:46px">${n0(b.projected_egp)} <span style="font-size:20px">EGP</span></div>
      <div class="lbl">between ${n0(b.low_egp)} and ${n0(b.high_egp)} EGP · about ${n0(b.projected_kwh)} kWh</div></div>`;
    if (b.budget_egp) {
      html += b.over_budget_egp > 0
        ? `<div class="card alertcard"><div class="t">${n0(b.over_budget_egp)} EGP over your budget</div><div class="lbl">Budget ${n0(b.budget_egp)} EGP a month</div></div>`
        : `<div class="card"><div style="color:var(--ok);font-weight:600">On track: ${n0(-b.over_budget_egp)} EGP under your budget</div><div class="lbl">Budget ${n0(b.budget_egp)} EGP a month</div></div>`;
    }
    html += `<div class="grid2" style="margin-bottom:12px"><div class="card"><div class="lbl">So far (to ${esc(b.as_of)})</div><div class="mid">${n0(b.used_egp)} EGP</div><div class="lbl">${n0(b.used_kwh)} kWh</div></div>
      <div class="card"><div class="lbl">Last month</div><div class="mid">${b.prev_egp == null ? "—" : n0(b.prev_egp) + " EGP"}</div><div class="lbl">${b.remaining_days} days left this month</div></div></div>`;
    html += `<div class="card"><div class="lbl" style="margin-bottom:8px">Price tier (EGP per kWh)</div><div class="tiers">${b.tiers.map((t, i) =>
      `<div class="${i === b.tier_index ? "on" : ""}"><b>${t.price.toFixed(2)}</b><span>${t.upto == null ? ">1000" : "≤" + t.upto}</span></div>`).join("")}</div>
      <div class="lbl" style="margin-top:8px">Each extra kWh now costs ${Number(b.price_now).toFixed(2)} EGP${b.next_tier ? ` · after ${n0(b.next_tier.at_kwh)} kWh it is ${Number(b.next_tier.price).toFixed(2)} EGP` : ""}.</div></div>`;
    html += `<div class="card"><div class="lbl" style="margin-bottom:8px">kWh per day this month</div>${bars(b.daily_kwh)}</div>`;
    html += `<div class="card row"><span>🌍 Carbon this month</span><span class="mid">${n0(b.co2_kg)} kg CO₂</span></div>`;
    if (b.tips && b.tips.length) html += `<div class="card"><div class="lbl" style="margin-bottom:4px">Tips</div>${b.tips.map((t) =>
      `<div class="small" style="margin:8px 0;display:flex;gap:8px"><span>${TIP_ICON[t.kind] || "💡"}</span><span>${esc(t.text)}</span></div>`).join("")}</div>`;
    html += `<p class="small muted center" style="margin:0">Estimate with the Egyptian tiers (Aug 2026). Real bills can add fees.</p>`;
    return html + updatedLine();
  }

  const OCC_ICON = { home: "🏠", away: "🚪", forgotten: "💡", unknown: "❔" };
  function screenInsights() {
    let html = `<div class="head"><h1>Insights</h1></div>`;
    if (!summary) return html + noSummary();
    const f = summary.forecast, s = summary.sensor;
    const word = { higher: "higher than today", lower: "lower than today", "about the same": "about the same as today" }[f.trend] || "";
    html += `<div class="card"><div class="lbl">Tomorrow (forecast)</div><div class="mid">${n1(f.tomorrow_kwh)} kWh <span class="muted" style="font-size:16px">≈ ${n0(f.tomorrow_egp)} EGP</span></div>
      <div class="lbl">${esc(word)} (${f.change > 0 ? "+" : ""}${pct(f.change)}) · today ${n1(f.today_kwh)} kWh</div>
      <div style="margin:10px 0 4px">${bars(f.hourly_kwh, { labels: ["00:00", "12:00", "23:00"] })}</div>
      <div class="small" style="margin-top:10px;font-weight:500">${esc(f.headline)}</div>
      ${(f.reasons || []).map((r) => `<div class="small muted" style="margin:6px 0;display:flex;gap:8px"><span>•</span><span>${esc(r)}</span></div>`).join("")}</div>`;
    html += `<div class="head" style="margin:20px 0 10px"><h1 style="font-size:19px">Smart analysis (AI)</h1>${s && s.demo ? '<span class="pill">sample data</span>' : ""}</div>`;
    if (!s || !s.available) return html + `<div class="card empty">${esc((s && s.reason) || "No sensor readings yet.")}</div>` + updatedLine();
    html += `<div class="card"><div class="row"><span>${OCC_ICON[s.occupancy.state] || "❔"} Home or away</span><span class="pill">${esc(s.occupancy.state)}</span></div>
      <div class="lbl" style="margin-top:6px">${esc(s.occupancy.message)}</div></div>`;
    html += `<div class="card"><div class="lbl">On now: ${s.on_now.length ? esc(s.on_now.join(", ")) : "nothing recognised"}</div>
      ${s.usage.map((u) => `<div class="field"><span>${esc(u.device)}</span><span class="small muted">${u.times_on}× · ${n1(u.hours_on)} h · ${n0(u.energy_wh)} Wh</span></div>`).join("")}
      <div class="lbl small" style="margin-top:6px">Device recognition from the size of each current jump (last 14 days).</div></div>`;
    html += `<div class="card"><div class="lbl" style="margin-bottom:4px">Maintenance</div>${s.maintenance.length ? s.maintenance.map((m) =>
      `<div class="small" style="margin:8px 0;display:flex;gap:8px"><span>${{ ok: "✅", check: "🛠️", learning: "⏳" }[m.status] || "•"}</span><span><b>${esc(m.device)}</b> · ${esc(m.message)}</span></div>`).join("")
      : '<div class="small muted">Not enough use yet.</div>'}</div>`;
    html += `<div class="card"><div class="lbl" style="margin-bottom:4px">Anomalies</div>${s.anomalies.length ? s.anomalies.slice(0, 4).map((a) =>
      `<div class="small" style="margin:8px 0;display:flex;gap:8px"><span>⚠️</span><span><b>${esc(a.kind)}</b> · ${esc(a.message)}</span></div>`).join("")
      : '<div class="small" style="color:var(--ok)">Nothing unusual found.</div>'}</div>`;
    return html + updatedLine();
  }

  // ---------- More: accessibility, reports, the research pages, the pipeline and the project ----------
  const A11Y = [["big", "🔠 Bigger text"], ["contrast", "🌓 Stronger colors"], ["simple", "✨ Simple view"], ["read", "🔊 Read aloud"]];
  function a11yOn() { try { const v = JSON.parse(store("amperec_a11y") || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
  function applyA11y() { const on = a11yOn(); A11Y.forEach(([k]) => document.documentElement.classList.toggle("a11y-" + k, on.includes(k))); }
  function a11yCard() {
    const on = a11yOn();
    return `<div class="card"><div class="lbl" style="margin-bottom:10px">Accessibility (this phone)</div><div class="chips">${A11Y.map(([k, n]) =>
      `<button class="chip ${on.includes(k) ? "sel" : ""}" data-a11y="${k}" aria-pressed="${on.includes(k)}">${n}</button>`).join("")}</div>
      <div class="lbl small" style="margin-top:8px">Read aloud adds a 🔊 button to every card.</div></div>`;
  }
  function addSpeakers() {
    if (!a11yOn().includes("read")) return;
    app.querySelectorAll(".screen .card").forEach((c) => {
      if (c.querySelector("input,select,textarea,.say")) return;
      const b = document.createElement("button");
      b.className = "say"; b.dataset.say = "1"; b.textContent = "🔊"; b.setAttribute("aria-label", "Read aloud");
      c.classList.add("has-say"); c.appendChild(b);
    });
  }

  const FREQS = ["Daily", "Weekly", "Monthly"], CHANNELS = ["Gmail", "WhatsApp", "SMS"];
  let rep = null, repLoaded = false, repSaved = false;
  async function loadReport() {
    if (repLoaded) return;
    repLoaded = true;
    rep = { frequency: "Daily", channels: [], phone: "", whatsapp_apikey: "", language: "en", city: cityName() };
    if (DEMO || !userEmail) return;
    try {
      const { data: d } = await sb.from("report_subscriptions").select("data").eq("username", "app:" + userEmail.toLowerCase()).maybeSingle();
      if (d && d.data) { rep = { ...rep, ...d.data }; repSaved = true; }
    } catch (e) { /* keep the empty choice */ }
  }
  function reportCard() {
    if (!rep) return "";
    const ch = rep.channels || [];
    const seg = (key, items, names) => `<div class="seg" style="margin:6px 0 10px">${items.map((v, i) =>
      `<button data-rep="${key}" data-v="${v}" class="${rep[key] === v ? "sel" : ""}">${names ? names[i] : v}</button>`).join("")}</div>`;
    return `<div class="card"><div class="lbl">Energy report by Gmail, WhatsApp or SMS</div>
      ${seg("frequency", FREQS)}
      <div class="chips" style="margin-bottom:10px">${CHANNELS.map((c) => `<button class="chip ${ch.includes(c) ? "sel" : ""}" data-repch="${c}">${c}</button>`).join("")}</div>
      ${seg("language", ["en", "ar"], ["English", "العربية"])}
      <div class="lbl">Gmail: ${esc(userEmail || "your sign-in email")}</div>
      <input class="txt" id="rep_phone" type="tel" placeholder="Phone with country code (+20…)" value="${esc(rep.phone || "")}" style="margin-top:8px">
      <input class="txt" id="rep_wakey" type="password" placeholder="WhatsApp key (CallMeBot)" value="${esc(rep.whatsapp_apikey || "")}" style="margin-top:8px">
      <div class="lbl small" style="margin-top:6px">Sent every evening at about 8 PM (Cairo). Weekly: Saturdays. Monthly: the 1st.</div>
      <div class="grid2" style="margin-top:10px"><button class="btn" data-act="repsave">Save</button><button class="btn ghost" data-act="repdel" ${repSaved ? "" : "disabled"}>Stop reports</button></div>
      ${summary && summary.report_preview ? `<div class="lbl" style="margin-top:12px">Preview (WhatsApp)</div><pre class="preview">${esc(summary.report_preview)}</pre>` : ""}</div>`;
  }
  async function saveReport(remove) {
    const ph = document.getElementById("rep_phone"), wk = document.getElementById("rep_wakey");
    if (ph) rep.phone = ph.value.trim();
    if (wk) rep.whatsapp_apikey = wk.value.trim();
    if (!remove) {
      if (!rep.channels.length) return "Pick at least one: Gmail, WhatsApp or SMS.";
      if ((rep.channels.includes("WhatsApp") || rep.channels.includes("SMS")) && !/^\+\d{8,15}$/.test(rep.phone)) return "Write the phone with the country code, like +201001234567.";
      if (rep.channels.includes("WhatsApp") && !rep.whatsapp_apikey) return "WhatsApp needs your CallMeBot key.";
    }
    if (DEMO) { repSaved = !remove; return remove ? "Reports stopped (demo)." : "Saved (demo)."; }
    const username = "app:" + userEmail.toLowerCase();
    const budget = summary && summary.bill ? summary.bill.budget_egp : null;
    const q = remove ? sb.from("report_subscriptions").delete().eq("username", username)
      : sb.from("report_subscriptions").upsert({ username, data: { ...rep, email: userEmail, budget, city: rep.city || cityName() }, saved: new Date().toISOString() }, { onConflict: "username" });
    const { error } = await q;
    if (error) return "Not saved: " + error.message;
    repSaved = !remove;
    return remove ? "Reports stopped." : `Saved: ${rep.frequency.toLowerCase()} report by ${rep.channels.join(", ")}.`;
  }

  function screenMore() {
    let html = `<div class="head"><h1>More</h1></div>` + colorCard() + a11yCard() + reportCard();
    if (!summary) return html + noSummary() + aboutCard();
    const r = summary.research, a = r.analytics;
    html += `<div class="head" style="margin:20px 0 10px"><h1 style="font-size:19px">Research data (UCI home, ${esc(a.years)})</h1></div>`;
    if (r.appliances.length) html += `<div class="card"><div class="lbl" style="margin-bottom:6px">Where the energy goes this month</div>${r.appliances.map((x) =>
      `<div style="margin:8px 0"><div class="row small"><span>${esc(x.name)}</span><span>${pct(x.share)} · ${n1(x.kwh)} kWh</span></div>
       <div class="meter"><div style="width:${Math.round(x.share * 100)}%"></div></div></div>`).join("")}</div>`;
    html += `<div class="card"><div class="lbl" style="margin-bottom:6px">Analytics</div>
      <div class="grid3"><div><div class="mid">${n1(a.avg_day_kwh)}</div><div class="lbl small">kWh a day</div></div>
      <div><div class="mid">${n1(a.weekday_kwh)}</div><div class="lbl small">weekday</div></div><div><div class="mid">${n1(a.weekend_kwh)}</div><div class="lbl small">weekend</div></div></div>
      <div class="lbl" style="margin:10px 0 6px">Average use by hour · busiest ${String(a.busiest_hour).padStart(2, "0")}:00</div>
      ${bars(a.by_hour_kwh, { highlight: a.busiest_hour, labels: ["00:00", "12:00", "23:00"] })}
      ${a.months.length ? `<div class="lbl" style="margin-top:10px">Last months: ${a.months.slice(-3).map((m) => `${esc(m.month)} ${n0(m.kwh)} kWh`).join(" · ")}</div>` : ""}</div>`;
    const an = r.anomalies;
    html += `<div class="card"><div class="lbl">Anomalies (hours the model did not expect)</div>
      <div class="mid" style="margin:4px 0">${n0(an.found)} <span class="muted" style="font-size:15px">of ${n0(an.checked_hours)} unseen hours (${(an.share * 100).toFixed(1)}%)</span></div>
      ${an.top.slice(0, 3).map((t) => `<div class="small muted" style="margin:4px 0">${esc(t.time)}: ${t.kwh} kWh, expected ${t.expected}</div>`).join("")}</div>`;
    html += `<div class="card"><div class="lbl">Forecast model</div><div class="mid" style="margin:4px 0">${esc(r.model.best)}</div>
      <div class="lbl small">Relies most on: ${r.model.top_inputs.map((t) => `${esc(INPUT_WORDS[t.name] || t.name)} ${pct(t.share)}`).join(", ")}</div></div>`;
    if (isAdmin) {
      const p = summary.pipeline || {};
      const okp = p.conclusion === "success";
      html += `<div class="card row"><span>Data pipeline (weekly)</span><span class="pill" style="color:${p.conclusion ? (okp ? "var(--ok)" : "var(--danger)") : "var(--ink2)"}">
        ${p.conclusion ? (okp ? "✅ last run OK" : "❌ " + esc(p.conclusion)) : "unknown"}${p.updated_at ? " · " + new Date(p.updated_at).toLocaleDateString([], { day: "numeric", month: "short" }) : ""}</span></div>`;
    }
    return html + aboutCard() + updatedLine();
  }
  function aboutCard() {
    return `<div class="card"><div class="lbl" style="margin-bottom:6px">About AmperEC</div>
      <div class="small" style="line-height:1.5">Smart electrical consumption: an ESP32 + ACS712 sensor measures the current, the cloud
      (Supabase) keeps the readings, machine learning (Random Forest / XGBoost) forecasts use and the bill, and AI finds devices,
      anomalies and maintenance needs. Graduation project by Habiba Essam, supervised by Dr. Ahmed Hagag.</div>
      <div class="lbl small" style="margin-top:8px">The full website: smart-energy-habiba.streamlit.app</div></div>`;
  }

  function colorCard() {
    const m = modeName();
    return `<div class="card"><div class="lbl" style="margin-bottom:8px">Appearance</div>
      <div class="seg" style="margin-bottom:12px">${[["dark", "🌙 Dark"], ["light", "☀️ Light"], ["auto", "Auto"]].map(([k, n]) =>
        `<button data-theme="${k}" class="${m === k ? "sel" : ""}">${n}</button>`).join("")}</div>
      <div class="lbl" style="margin-bottom:10px">App color${m === "auto" ? " · Auto follows the phone's light / dark setting" : ""}</div><div class="swatches">
      ${Object.keys(COLORS).map((n) => `<button class="swatch ${n === colorName() ? "sel" : ""}" data-color="${n}" aria-label="${n}" style="background:${COLORS[n][0]}"></button>`).join("")}
      </div></div>`;
  }

  const SCREENS = { now: () => screenNow(), bill: () => screenBill(), insights: () => screenInsights(), alerts: () => screenAlerts(),
                    save: () => screenSave(), more: () => screenMore() };
  function render() {
    const body = (SCREENS[tab] || SCREENS.now)();
    app.innerHTML = `${DEMO ? '<div class="demo">DEMO</div>' : ""}<div class="screen">${body}</div>
      <nav class="tabs"><div class="in">
      ${[["now", "Now"], ["bill", "Bill"], ["insights", "Insights"], ["alerts", "Alerts"], ["save", "Power save"], ["more", "More"]].map(([k, n]) =>
        `<button class="${tab === k ? "sel" : ""}" data-tab="${k}">${ICONS[k]}<span>${n}</span></button>`).join("")}
      </div></nav>`;
    addSpeakers();
  }

  async function refresh() {
    await load();
    if (document.querySelector(".login")) return; // signed out meanwhile
    const el = document.activeElement;
    if ((el && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) || listening) return; // do not interrupt a list, typing or listening
    if (window.speechSynthesis && window.speechSynthesis.speaking) return; // do not cut off a card that is being read aloud
    render();
  }

  // ---------- actions ----------
  app.addEventListener("click", async (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    if (b.dataset.tab) { tab = b.dataset.tab; if (tab !== "save") draft = null; render(); window.scrollTo(0, 0); return; }
    if (b.dataset.color) { setColor(b.dataset.color); render(); return; }
    if (b.dataset.theme) { store("amperec_mode", b.dataset.theme); setColor(colorName()); render(); return; }
    if (b.dataset.a11y) {
      const on = a11yOn(), k = b.dataset.a11y;
      store("amperec_a11y", JSON.stringify(on.includes(k) ? on.filter((x) => x !== k) : [...on, k]));
      applyA11y(); render(); return;
    }
    if (b.dataset.say) {
      const card = b.closest(".card");
      if (window.speechSynthesis && window.speechSynthesis.speaking) { window.speechSynthesis.cancel(); return; }
      const copy = card.cloneNode(true);
      copy.querySelectorAll(".say, svg").forEach((n) => n.remove());
      speak(copy.innerText.replace(/\s+/g, " ").trim());
      return;
    }
    if (b.dataset.rep) { rep[b.dataset.rep] = b.dataset.v; render(); return; }
    if (b.dataset.repch) {
      const c = b.dataset.repch;
      rep.channels = rep.channels.includes(c) ? rep.channels.filter((x) => x !== c) : [...rep.channels, c];
      render(); return;
    }
    if (b.dataset.step) {
      const k = b.dataset.step, lim = { limit_a: [0.5, 30], after_min: [1, 1440], warn_s: [10, 600], lamp_w: [1, 5000] }[k];
      draft[k] = Math.min(lim[1], Math.max(lim[0], Math.round((Number(draft[k]) + Number(b.dataset.d)) * 10) / 10));
      render();
      return;
    }
    if (b.dataset.lamp) {
      const err = await setLamp(b.dataset.lamp);
      toast(err ? "Not sent: " + err : "Sent. Waiting for the ESP32 to confirm…");
      render();
      return;
    }
    const act = b.dataset.act;
    if (act === "mic") { listen(); return; }
    if (act === "photo") { photoInput.value = ""; photoInput.click(); return; }
    if (act === "ask") { ask((document.getElementById("ask") || {}).value); return; }
    if (act === "voicelang") { store("amperec_voice", voiceLang() === "ar" ? "en" : "ar"); answer = null; render(); return; }
    if (act === "toggle") { draft.enabled = !draft.enabled; render(); return; }
    if (act === "save") {
      const err = await saveSettings({ enabled: !!draft.enabled, limit_a: draft.limit_a, after_min: draft.after_min, warn_s: draft.warn_s, lamp_w: draft.lamp_w });
      toast(err ? "Not saved: " + err : "Saved. The ESP32 picks it up within a few seconds.");
      draft = null; await refresh();
    }
    if (act === "cancel") {
      const until = new Date(Date.now() + (data.settings.after_min || 10) * 60000).toISOString();
      if (DEMO) data.events.push({ created_at: new Date().toISOString(), event: "cancelled", current_a: 3.5 });
      const err = DEMO ? null : await saveSettings({ snooze_until: until });
      toast(err ? "Not cancelled: " + err : "Cancelled.");
      if (!DEMO) await refresh(); else render();
    }
    if (act === "restore") {
      const err = await saveSettings({ restore_at: new Date().toISOString() });
      toast(err ? "Failed: " + err : "Lamp 2 switches on within a few seconds.");
      if (!DEMO) await refresh();
    }
    if (act === "push") {
      try { toast(await togglePush()); } catch (e) { toast("Notifications failed: " + (e.message || e)); }
      render();
    }
    if (act === "repsave" || act === "repdel") { toast(await saveReport(act === "repdel")); render(); return; }
    if (act === "logout") { await sb.auth.signOut(); repLoaded = false; summary = null; summaryAt = 0; showLogin(); }
  });

  app.addEventListener("keydown", (ev) => {
    if (ev.target.id === "ask" && ev.key === "Enter") { ev.preventDefault(); ask(ev.target.value); }
  });

  app.addEventListener("change", async (ev) => {
    if (ev.target.id !== "citysel") return;
    store("amperec_city", ev.target.value);
    await loadWeather(true);
    render();
    toast(wx ? `Weather tips for ${wx.city}.` : "Could not get the weather right now.");
  });

  // ---------- sign in ----------
  function showLogin(msg) {
    clearInterval(timer);
    const up = loginMode === "signup";
    app.innerHTML = `<div class="login">
      <div class="center" style="margin-bottom:28px">${mark(96)}<div style="display:flex;justify-content:center;margin-top:14px">${wordmark(26)}</div></div>
      <div class="seg"><button type="button" data-mode="signin" class="${up ? "" : "sel"}">Sign in</button>
        <button type="button" data-mode="signup" class="${up ? "sel" : ""}">Create account</button></div>
      <form id="lf"><input id="em" type="email" autocomplete="username" placeholder="Email" required>
      <input id="pw" type="password" autocomplete="${up ? "new-password" : "current-password"}" placeholder="${up ? "Password (at least 8 characters)" : "Password"}" minlength="${up ? 8 : 1}" required>
      ${up ? '<input id="pw2" type="password" autocomplete="new-password" placeholder="Password again" required>' : ""}
      <div class="err" id="er">${msg ? esc(msg) : ""}</div><button class="btn" type="submit">${up ? "Create account" : "Sign in"}</button></form>
      <p class="small muted center" style="margin-top:18px">${up ? "New accounts can view the readings and alerts. Only the owner can change power save." : "Use the email and password of your AmperEC account."}</p></div>`;
    app.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => { loginMode = b.dataset.mode; showLogin(); }));
    document.getElementById("lf").addEventListener("submit", async (e) => {
      e.preventDefault();
      const er = document.getElementById("er");
      const email = document.getElementById("em").value.trim(), pw = document.getElementById("pw").value;
      if (up) {
        if (pw.length < 8) { er.textContent = "The password needs at least 8 characters."; return; }
        if (pw !== document.getElementById("pw2").value) { er.textContent = "The two passwords are not the same."; return; }
        er.textContent = "Creating your account…";
        const { data: d, error } = await sb.auth.signUp({ email, password: pw });
        if (error) { er.textContent = /registered|exists/i.test(error.message) ? "This email already has an account. Sign in instead." : error.message; return; }
        if (!d.session) { loginMode = "signin"; showLogin("Account created. Check your email to confirm it, then sign in."); return; }
        start();
        return;
      }
      er.textContent = "Signing in…";
      const { error } = await sb.auth.signInWithPassword({ email, password: pw });
      if (error) { er.textContent = /confirm/i.test(error.message) ? "Confirm your email first (check your inbox)." : "Wrong email or password."; return; }
      start();
    });
  }

  async function start() {
    app.innerHTML = '<div class="login"><div class="center muted">Loading…</div></div>';
    isAdmin = DEMO && !new URLSearchParams(location.search).has("viewer"); // ?demo&viewer shows the view-only screens
    if (!DEMO) {
      try { const { data: a } = await sb.rpc("is_app_admin"); isAdmin = a === true; } catch (e) { isAdmin = false; }
      try { const { data: u } = await sb.auth.getUser(); userEmail = (u && u.user && u.user.email) || ""; } catch (e) { userEmail = ""; }
    }
    await Promise.all([load(), checkPush(), loadReport()]);
    const want = new URLSearchParams(location.search).get("tab");
    if (want && SCREENS[want]) tab = want; // opened from a notification (alerts) or a link
    render();
    clearInterval(timer);
    timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
  }

  // the meter-photo picker lives outside #app: the screen is redrawn every 5 s and must not remove it while it is open
  const photoInput = document.createElement("input");
  photoInput.type = "file"; photoInput.accept = "image/*"; photoInput.hidden = true;
  photoInput.addEventListener("change", () => { const f = photoInput.files && photoInput.files[0]; if (f) readPhoto(f); });
  document.body.appendChild(photoInput);

  setColor(colorName());
  applyA11y();
  // Auto: follow the phone when it switches between light and dark
  if (lightQuery) {
    const follow = () => { if (modeName() === "auto") { setColor(colorName()); if (!document.querySelector(".login")) render(); } };
    if (lightQuery.addEventListener) lightQuery.addEventListener("change", follow); else if (lightQuery.addListener) lightQuery.addListener(follow);
  }
  if (DEMO) { start(); }
  else if (!window.supabase || !CFG.url || !CFG.key) {
    app.innerHTML = '<div class="login"><div class="err">The app is not set up (config.js) or there is no internet.</div></div>';
  } else {
    sb = window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true } });
    sb.auth.getSession().then(({ data: d }) => (d.session ? start() : showLogin()));
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !document.querySelector(".login")) refresh(); });

  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
})();
