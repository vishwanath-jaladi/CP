(() => {
  "use strict";

  const POLL_MS = 3000;
  const $ = (id) => document.getElementById(id);

  const state = {
    latest: null,
    capsules: [],
    range: "1h",
    metric: "temperature",
    chart: null,
    simTimer: null,
    sim: { t: 24, h: 55, l: 60, s: 20 },
  };

  /* ---------- helpers ---------- */
  async function api(url, options) {
    const res = await fetch(url, options);
    let body = null;
    try { body = await res.json(); } catch (_) { /* non-JSON response */ }
    if (!res.ok) throw new Error((body && body.error) || `HTTP ${res.status}`);
    return body;
  }

  const postJSON = (url, data) =>
    api(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const walk = (v, step, lo, hi) => clamp(v + (Math.random() - 0.5) * 2 * step, lo, hi);
  const hasData = () => state.latest && state.latest.id !== null;
  const fmtTime = (iso, withDate) => {
    const d = new Date(iso);
    return withDate
      ? d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
      : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  };

  /* ---------- live metrics ---------- */
  function setOnline(online) {
    $("conn-pill").className = `pill ${online ? "pill-online" : "pill-offline"}`;
    $("conn-text").textContent = online ? "Online" : "Offline";
  }

  function renderLive() {
    const d = state.latest;
    if (!hasData()) {
      ["m-temp", "m-hum", "m-light", "m-sound"].forEach((id) => ($(id).textContent = "--"));
      $("m-light-pct").textContent = "";
      $("updated").textContent = "Waiting for data…";
      return;
    }
    $("m-temp").textContent = d.temperature.toFixed(1);
    $("m-hum").textContent = d.humidity.toFixed(1);
    $("m-light").textContent = d.light >= 50 ? "Bright" : "Dark";
    $("m-light-pct").textContent = `${d.light}%`;
    $("m-sound").textContent = d.sound;
    $("updated").textContent = `Last reading: ${fmtTime(d.timestamp, true)}`;
  }

  /* ---------- time capsule comparison ---------- */
  const METRICS = [
    { key: "temperature", name: "Temperature", fmt: (v) => `${v.toFixed(1)} °C`, digits: 1, unit: "°C", up: "warmer", down: "cooler" },
    { key: "humidity", name: "Humidity", fmt: (v) => `${v.toFixed(1)} %`, digits: 0, unit: "%", up: "more humid", down: "drier" },
    { key: "light", name: "Light", fmt: (v) => `${v >= 50 ? "Bright" : "Dark"} · ${v}%`, digits: 0, unit: "%", up: "brighter", down: "darker" },
    { key: "sound", name: "Sound", fmt: (v) => `${v} %`, digits: 0, unit: "%", up: "louder", down: "quieter" },
  ];

  function deltaBadge(metric, now, then) {
    const diff = now - then;
    const rounded = Number(diff.toFixed(metric.digits));
    const badge = document.createElement("span");
    if (rounded === 0) {
      badge.className = "delta delta-same";
      badge.textContent = "no change";
      return badge;
    }
    badge.className = `delta ${rounded > 0 ? "delta-up" : "delta-down"}`;
    const sign = rounded > 0 ? "+" : "-";
    const word = rounded > 0 ? metric.up : metric.down;
    badge.textContent = `${sign}${Math.abs(rounded).toFixed(metric.digits)}${metric.unit} ${word}`;
    return badge;
  }

  function renderComparison() {
    const body = $("cmp-body");
    body.replaceChildren();
    const capsule = state.capsules.find((c) => String(c.id) === $("capsule-select").value);
    if (!capsule) {
      const tr = body.insertRow();
      const td = tr.insertCell();
      td.colSpan = 4;
      td.className = "empty";
      td.textContent = "Seal a moment to start comparing.";
      $("cmp-note").textContent = "";
      return;
    }
    METRICS.forEach((m) => {
      const tr = body.insertRow();
      tr.insertCell().textContent = m.name;
      tr.insertCell().textContent = hasData() ? m.fmt(state.latest[m.key]) : "--";
      tr.insertCell().textContent = m.fmt(capsule[m.key]);
      const cell = tr.insertCell();
      if (hasData()) cell.appendChild(deltaBadge(m, state.latest[m.key], capsule[m.key]));
      else cell.textContent = "--";
    });
    const when = fmtTime(capsule.created_at, true);
    $("cmp-note").textContent = capsule.note ? `Sealed ${when} — “${capsule.note}”` : `Sealed ${when}`;
  }

  async function loadCapsules(selectId) {
    try {
      state.capsules = await api("/api/capsules");
    } catch (_) {
      return;
    }
    const select = $("capsule-select");
    const previous = selectId ?? select.value;
    select.replaceChildren();
    if (!state.capsules.length) {
      select.disabled = true;
      select.add(new Option("No capsules yet", ""));
    } else {
      select.disabled = false;
      state.capsules.forEach((c) =>
        select.add(new Option(`${c.label} — ${fmtTime(c.created_at, true)}`, String(c.id)))
      );
      const keep = state.capsules.some((c) => String(c.id) === String(previous));
      select.value = keep ? String(previous) : String(state.capsules[0].id);
    }
    renderComparison();
    refreshChart();
  }

  async function sealMoment(event) {
    event.preventDefault();
    const msg = $("seal-msg");
    const btn = event.submitter || event.target.querySelector("button");
    msg.className = "form-msg";
    btn.disabled = true;
    try {
      const saved = await postJSON("/api/capsules", {
        label: $("seal-label").value,
        note: $("seal-note").value,
      });
      event.target.reset();
      msg.textContent = `Sealed “${saved.label}”.`;
      await loadCapsules(saved.id);
    } catch (err) {
      msg.className = "form-msg error";
      msg.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------- trend chart (single-metric gradient area + capsule baseline) ---------- */
  const CHART_META = {
    temperature: { label: "Temperature", unit: "°C", color: "#D97706", fill: "rgba(217, 119, 6, 0.14)", step: false },
    humidity:    { label: "Humidity",    unit: "%",  color: "#0D9488", fill: "rgba(13, 148, 136, 0.14)", step: false },
    light:       { label: "Light",       unit: "%",  color: "#EAB308", fill: "rgba(234, 179, 8, 0.16)",  step: true  },
    sound:       { label: "Sound",       unit: "%",  color: "#4F46E5", fill: "rgba(79, 70, 229, 0.14)",  step: false },
  };

  function initChart() {
    if (typeof Chart === "undefined") {
      $("trend-chart").hidden = true;
      $("chart-fallback").hidden = false;
      return;
    }
    const isMobile = window.innerWidth < 600;
    Chart.defaults.font.family = "Inter, system-ui, sans-serif";
    Chart.defaults.color = "#64748B";

    state.chart = new Chart($("trend-chart"), {
      type: "line",
      data: {
        labels: [],
        datasets: [
          {
            label: "Live",
            data: [],
            borderColor: "#D97706",
            backgroundColor: "rgba(217, 119, 6, 0.14)",
            borderWidth: 2.5,
            fill: true,
            tension: 0.35,
            pointRadius: 0,
            pointHoverRadius: 5,
          },
          {
            label: "Selected Capsule",
            data: [],
            borderColor: "#94A3B8",
            borderWidth: 1.5,
            borderDash: [5, 5],
            fill: false,
            pointRadius: 0,
            pointHoverRadius: 0,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "#0F172A",
            padding: 10,
            cornerRadius: 8,
            callbacks: {
              label: (ctx) => {
                const meta = CHART_META[state.metric];
                return `${ctx.dataset.label}: ${ctx.parsed.y}${meta.unit}`;
              },
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            border: { display: false },
            ticks: {
              maxTicksLimit: isMobile ? 4 : 7,
              maxRotation: 0,
              font: { size: isMobile ? 10 : 12 },
            },
          },
          y: {
            border: { display: false },
            grid: { color: "#F1F5F9" },
            ticks: {
              maxTicksLimit: 5,
              font: { size: isMobile ? 10 : 12 },
              callback: (v) => `${v}${CHART_META[state.metric].unit}`,
            },
          },
        },
      },
    });
  }

  async function refreshChart() {
    if (!state.chart) return;
    let rows;
    try {
      rows = await api(`/api/history?range=${state.range}`);
    } catch (_) {
      return;
    }
    const meta = CHART_META[state.metric];
    const withDate = state.range !== "1h";
    const values = rows.map((r) => r[state.metric]);
    const capsule = state.capsules.find((c) => String(c.id) === $("capsule-select").value);

    const statsEl = $("trend-stats");
    if (statsEl) {
      if (values.length) {
        const min = Math.min(...values);
        const max = Math.max(...values);
        const avg = values.reduce((a, b) => a + b, 0) / values.length;
        const d = state.metric === "temperature" || state.metric === "humidity" ? 1 : 0;
        statsEl.innerHTML =
          `<span>Min: <strong>${min.toFixed(d)}${meta.unit}</strong></span>` +
          `<span>Avg: <strong>${avg.toFixed(d)}${meta.unit}</strong></span>` +
          `<span>Max: <strong>${max.toFixed(d)}${meta.unit}</strong></span>` +
          (capsule ? `<span>Capsule: <strong>${Number(capsule[state.metric]).toFixed(d)}${meta.unit}</strong></span>` : "");
      } else {
        statsEl.textContent = "";
      }
    }

    const chart = state.chart;
    const ds = chart.data.datasets[0];
    ds.label = meta.label;
    ds.data = values;
    ds.borderColor = meta.color;
    ds.backgroundColor = meta.fill;
    ds.stepped = meta.step ? "before" : false;
    ds.tension = meta.step ? 0 : 0.35;

    chart.data.datasets[1].data = capsule ? values.map(() => capsule[state.metric]) : [];
    chart.data.labels = rows.map((r) => fmtTime(r.timestamp, withDate));

    if (state.metric === "temperature") {
      delete chart.options.scales.y.min;
      delete chart.options.scales.y.max;
    } else {
      chart.options.scales.y.min = 0;
      chart.options.scales.y.max = 100;
    }
    chart.update("none");
  }

  function setRange(range) {
    state.range = range;
    document.querySelectorAll(".filter").forEach((b) => b.classList.toggle("active", b.dataset.range === range));
    refreshChart();
  }

  function setMetric(metric) {
    state.metric = metric;
    document.querySelectorAll(".mtab").forEach((b) => b.classList.toggle("active", b.dataset.metric === metric));
    refreshChart();
  }

  /* ---------- simulator ---------- */
  async function sendSimulated() {
    const s = state.sim;
    s.t = walk(s.t, 0.4, 15, 35);
    s.h = walk(s.h, 1.5, 25, 85);
    s.l = walk(s.l, 6, 0, 100);
    s.s = walk(s.s, 8, 0, 100);
    try {
      await postJSON("/api/readings", {
        temperature: Math.round(s.t * 10) / 10,
        humidity: Math.round(s.h * 10) / 10,
        light: Math.round(s.l),
        sound: Math.round(s.s),
      });
      await tick();
    } catch (_) { /* server unreachable; the next tick will retry */ }
  }

  function toggleSimulation(on) {
    clearInterval(state.simTimer);
    state.simTimer = null;
    if (on) {
      sendSimulated();
      state.simTimer = setInterval(sendSimulated, POLL_MS);
    }
  }

  /* ---------- polling ---------- */
  async function refreshLive() {
    try {
      state.latest = await api("/api/latest");
      setOnline(Boolean(state.latest.esp32_online));
    } catch (_) {
      state.latest = null;
      setOnline(false);
    }
    renderLive();
    renderComparison();
  }

  async function tick() {
    await refreshLive();
    await refreshChart();
  }

  /* ---------- init ---------- */
  function init() {
    $("seal-form").addEventListener("submit", sealMoment);
    $("capsule-select").addEventListener("change", () => {
      renderComparison();
      refreshChart();
    });
    $("sim-toggle").addEventListener("change", (e) => toggleSimulation(e.target.checked));
    document.querySelectorAll(".filter").forEach((b) => b.addEventListener("click", () => setRange(b.dataset.range)));
    document.querySelectorAll(".mtab").forEach((b) => b.addEventListener("click", () => setMetric(b.dataset.metric)));

    initChart();
    loadCapsules();
    tick();
    setInterval(tick, POLL_MS);
  }

  init();
})();