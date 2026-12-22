(() => {
  "use strict";

  const PALETTE = [
    "#4f8cff", "#2dd4bf", "#f59e0b", "#f472b6", "#a78bfa",
    "#34d399", "#fb7185", "#38bdf8", "#facc15", "#c084fc",
    "#fb923c", "#60a5fa",
  ];
  const MAX_POINTS = 1000;
  const DELTA_CAP = 1200;

  const state = {
    token: localStorage.getItem("sb_token") || "",
    theme: localStorage.getItem("sb_theme") || "dark",
    projects: [],
    currentProject: "",
    runs: [],
    selectedRunIds: new Set(),
    runColorMap: new Map(),
    xAxis: "step",
    ema: 0.6,
    showRawShadow: true,
    cols: 3,
    activeTab: "charts",
    metricFilter: "",
    runFilter: "",
    configFilter: "",
    diffOnly: true,
    collapsedSections: new Set(),
    metricsData: null,
    runSyncState: new Map(),
    runDetails: new Map(),
    refreshMs: 5000,
    refreshTimer: null,
    chartSlots: new Map(),
    layoutSig: "",
    observer: null,
    syncGroup: uPlot.sync("sb-sync"),
    modalChart: null,
    modalMetricKey: null,
    zoomRange: null,
  };

  const $ = (id) => document.getElementById(id);

  function authHeaders(extra = {}) {
    const h = { ...extra };
    if (state.token) h["Authorization"] = `Bearer ${state.token}`;
    return h;
  }

  async function apiFetch(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: authHeaders(options.headers || {}),
    });
    if (res.status === 401) {
      openTokenModal();
      throw new Error("Unauthorized — bearer token required");
    }
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`HTTP ${res.status}: ${txt}`);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("sb_theme", theme);
    if (state.metricsData) syncAllCharts(true);
  }

  function getRunColor(runId) {
    if (!state.runColorMap.has(runId)) {
      const idx = state.runColorMap.size % PALETTE.length;
      state.runColorMap.set(runId, PALETTE[idx]);
    }
    return state.runColorMap.get(runId);
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return "0s";
    if (sec < 60) return `${sec.toFixed(0)}s`;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    if (m < 60) return `${m}m${s.toString().padStart(2, "0")}s`;
    const h = Math.floor(m / 60);
    const rm = m % 60;
    return `${h}h${rm.toString().padStart(2, "0")}m`;
  }

  function formatNum(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return "—";
    const abs = Math.abs(v);
    if (abs === 0) return "0";
    if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (abs >= 1e4) return `${(v / 1e3).toFixed(1)}k`;
    if (abs >= 100) return v.toFixed(1);
    if (abs >= 1) return v.toFixed(3);
    if (abs >= 1e-3) return v.toFixed(4);
    return v.toExponential(2);
  }

  function formatAxisX(val) {
    if (!Number.isFinite(val)) return "";
    if (state.xAxis === "wall_clock") return formatDuration(val);
    if (state.xAxis === "env_steps") {
      if (Math.abs(val) >= 1e6) return `${(val / 1e6).toFixed(1)}M`;
      if (Math.abs(val) >= 1e3) return `${(val / 1e3).toFixed(0)}k`;
    }
    return String(Math.round(val));
  }

  function applyEma(values, alpha) {
    if (alpha <= 0) return values.slice();
    const out = new Array(values.length);
    let last = null;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v === null || v === undefined || !Number.isFinite(v)) {
        out[i] = null;
        continue;
      }
      last = last === null ? v : alpha * last + (1 - alpha) * v;
      out[i] = last;
    }
    return out;
  }

  function hexToRgba(hex, alpha) {
    const clean = hex.replace("#", "");
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function alignSeries(runIds, seriesByRun) {
    const xSet = new Set();
    const maps = [];
    for (const runId of runIds) {
      const s = seriesByRun[runId];
      if (!s || !s.x.length) continue;
      const m = new Map();
      for (let i = 0; i < s.x.length; i++) {
        xSet.add(s.x[i]);
        m.set(s.x[i], s.y[i]);
      }
      maps.push({ runId, map: m });
    }
    const xs = Array.from(xSet).sort((a, b) => a - b);
    const aligned = maps.map(({ runId, map }) => ({
      runId,
      raw: xs.map((x) => (map.has(x) ? map.get(x) : null)),
    }));
    return { xs, aligned };
  }

  function buildUPlotData(xs, aligned) {
    const data = [xs];
    const seriesCfg = [
      {
        label: state.xAxis,
        value: (_, v) => (v == null ? "—" : formatAxisX(v)),
      },
    ];
    const meta = [];

    for (const item of aligned) {
      const color = getRunColor(item.runId);
      const run = state.runs.find((r) => r.run_id === item.runId);
      const label = run ? run.name : item.runId;

      if (state.ema > 0 && state.showRawShadow) {
        data.push(item.raw);
        seriesCfg.push({
          label: `${label} (raw)`,
          stroke: hexToRgba(color, 0.24),
          width: 1,
          spanGaps: true,
          points: { show: false },
        });
      }

      const smoothed = state.ema > 0 ? applyEma(item.raw, state.ema) : item.raw;
      const seriesIdx = data.length;
      data.push(smoothed);
      seriesCfg.push({
        label,
        stroke: color,
        width: 1.85,
        spanGaps: true,
        points: { show: xs.length <= 2, size: 5 },
      });
      meta.push({ runId: item.runId, label, color, seriesIdx });
    }
    return { data, seriesCfg, meta };
  }

  function lastValid(arr) {
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i] !== null && arr[i] !== undefined && Number.isFinite(arr[i])) {
        return arr[i];
      }
    }
    return null;
  }

  function updateLegend(legendEl, meta, data, idx) {
    legendEl.innerHTML = "";
    for (const m of meta) {
      const arr = data[m.seriesIdx] || [];
      const val = idx != null && arr[idx] != null ? arr[idx] : lastValid(arr);
      const span = document.createElement("span");
      span.className = "legend-item";
      span.innerHTML = `<span class="legend-swatch" style="background:${m.color}"></span>`
        + `<span class="legend-name" title="${escapeHtml(m.label)}">${escapeHtml(m.label)}</span>`
        + `<span class="legend-val">${formatNum(val)}</span>`;
      legendEl.appendChild(span);
    }
  }

  function makeChartOptions(width, height, seriesCfg, slotRef, isModal = false) {
    const cs = getComputedStyle(document.documentElement);
    const gridColor = cs.getPropertyValue("--chart-grid").trim() || "rgba(148,163,184,0.12)";
    const axisColor = cs.getPropertyValue("--chart-axis").trim() || "#7b8ca6";

    return {
      width: Math.max(200, Math.floor(width)),
      height,
      series: seriesCfg,
      scales: {
        x: {
          time: false,
          range: (_, min, max) => {
            if (!isModal && state.zoomRange) return state.zoomRange;
            if (min === max) return [min - 1, max + 1];
            return [min, max];
          },
        },
        y: {
          auto: true,
          range: (_, min, max) => {
            if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
            if (min === max) {
              const pad = Math.abs(min) * 0.1 || 1;
              return [min - pad, max + pad];
            }
            const pad = (max - min) * 0.06;
            return [min - pad, max + pad];
          },
        },
      },
      axes: [
        {
          stroke: axisColor,
          grid: { stroke: gridColor, width: 1 },
          ticks: { stroke: gridColor, size: 4 },
          font: "10.5px ui-monospace, Menlo, monospace",
          values: (_, ticks) => ticks.map(formatAxisX),
          size: 26,
        },
        {
          stroke: axisColor,
          grid: { stroke: gridColor, width: 1 },
          ticks: { stroke: gridColor, size: 4 },
          font: "10.5px ui-monospace, Menlo, monospace",
          values: (_, ticks) => ticks.map(formatNum),
          size: 56,
        },
      ],
      cursor: {
        sync: isModal ? undefined : { key: state.syncGroup.key },
        drag: { x: true, y: false },
      },
      hooks: {
        setCursor: [
          (u) => {
            updateLegend(slotRef.legendEl, slotRef.meta, slotRef.data, u.cursor.idx);
          },
        ],
        setSelect: [
          (u) => {
            if (isModal) return;
            if (u.select.width > 2) {
              const minX = u.posToVal(u.select.left, "x");
              const maxX = u.posToVal(u.select.left + u.select.width, "x");
              state.zoomRange = [minX, maxX];
              u.setSelect({ left: 0, width: 0, top: 0, height: 0 }, false);
              for (const entry of state.chartSlots.values()) {
                if (entry.plot) entry.plot.setScale("x", { min: minX, max: maxX });
              }
            }
          },
        ],
      },
    };
  }

  function teardownAllCharts() {
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    for (const slot of state.chartSlots.values()) {
      if (slot.plot) slot.plot.destroy();
    }
    state.chartSlots.clear();
    state.layoutSig = "";
  }

  function ensureObserver() {
    if (state.observer) return state.observer;
    const root = $("charts-container");
    state.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = entry.target.dataset.metricKey;
          const slot = state.chartSlots.get(key);
          if (!slot) continue;
          slot.visible = entry.isIntersecting;
          if (slot.visible && slot.dirty) {
            mountOrUpdateSlot(slot, false);
          }
        }
      },
      { root, rootMargin: "320px 0px" }
    );
    return state.observer;
  }

  function mountOrUpdateSlot(slot, forceRecreate) {
    if (!state.metricsData) return;
    const selected = Array.from(state.selectedRunIds);
    const seriesByRun = state.metricsData.series[slot.metricKey] || {};
    const { xs, aligned } = alignSeries(selected, seriesByRun);
    if (!xs.length) {
      if (slot.plot) {
        slot.plot.destroy();
        slot.plot = null;
      }
      slot.dirty = false;
      return;
    }

    const { data, seriesCfg, meta } = buildUPlotData(xs, aligned);
    const sig = [
      aligned.map((a) => `${a.runId}:${getRunColor(a.runId)}`).join(","),
      state.xAxis,
      state.ema > 0 && state.showRawShadow ? "1" : "0",
      xs.length <= 2 ? "p" : "l",
      state.theme,
    ].join("|");

    slot.data = data;
    slot.meta = meta;

    if (slot.plot && !forceRecreate && slot.seriesSig === sig) {
      slot.plot.setData(data, !state.zoomRange);
      if (state.zoomRange) {
        slot.plot.setScale("x", { min: state.zoomRange[0], max: state.zoomRange[1] });
      }
      updateLegend(slot.legendEl, slot.meta, slot.data, slot.plot.cursor.idx);
      slot.dirty = false;
      return;
    }

    if (slot.plot) {
      slot.plot.destroy();
      slot.plot = null;
    }
    const width = slot.host.clientWidth || 340;
    const opts = makeChartOptions(width, 205, seriesCfg, slot, false);
    slot.plot = new uPlot(opts, data, slot.host);
    slot.seriesSig = sig;
    updateLegend(slot.legendEl, slot.meta, slot.data, null);
    slot.dirty = false;
  }

  function syncAllCharts(forceRecreate = false) {
    const selected = Array.from(state.selectedRunIds);
    const container = $("charts-container");

    if (!selected.length) {
      teardownAllCharts();
      container.innerHTML = `<div class="empty-state"><h3>No runs selected</h3><p>Select one or more runs in the left sidebar to inspect training curves.</p></div>`;
      return;
    }
    if (!state.metricsData || !state.metricsData.keys.length) {
      teardownAllCharts();
      container.innerHTML = `<div class="empty-state"><h3>No metrics logged yet</h3><p>Metrics will appear here automatically as soon as training logs its first update.</p></div>`;
      return;
    }

    const filter = state.metricFilter.trim().toLowerCase();
    const filteredKeys = state.metricsData.keys.filter((k) =>
      !filter || k.toLowerCase().includes(filter)
    );
    if (!filteredKeys.length) {
      teardownAllCharts();
      container.innerHTML = `<div class="empty-state"><h3>No metrics match "${escapeHtml(state.metricFilter)}"</h3></div>`;
      return;
    }

    const nextLayoutSig = filteredKeys.join("\n");
    if (nextLayoutSig !== state.layoutSig) {
      rebuildChartLayout(filteredKeys);
    }

    for (const slot of state.chartSlots.values()) {
      slot.dirty = true;
      if (slot.visible) {
        mountOrUpdateSlot(slot, forceRecreate);
      }
    }

    if (state.modalChart && state.modalMetricKey) {
      updateModalChart();
    }
  }

  function rebuildChartLayout(filteredKeys) {
    teardownAllCharts();
    const container = $("charts-container");
    container.innerHTML = "";
    const obs = ensureObserver();

    const priorityOrder = ["train", "eval", "tracking", "reward", "energy", "perf", "curriculum"];
    const groups = new Map();
    for (const key of filteredKeys) {
      const idx = key.indexOf("/");
      const grp = idx > 0 ? key.slice(0, idx) : "metrics";
      if (!groups.has(grp)) groups.set(grp, []);
      groups.get(grp).push(key);
    }
    const sortedGroupNames = Array.from(groups.keys()).sort((a, b) => {
      const ia = priorityOrder.indexOf(a);
      const ib = priorityOrder.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });

    for (const grpName of sortedGroupNames) {
      const keys = groups.get(grpName);
      const sec = document.createElement("div");
      sec.className = "section-block" + (state.collapsedSections.has(grpName) ? " collapsed" : "");

      const head = document.createElement("div");
      head.className = "section-header";
      head.innerHTML = `<span class="section-chevron">▼</span><h3>${escapeHtml(grpName)}</h3><span class="muted-xs">(${keys.length})</span>`;
      head.addEventListener("click", () => {
        if (state.collapsedSections.has(grpName)) {
          state.collapsedSections.delete(grpName);
          sec.classList.remove("collapsed");
          requestAnimationFrame(() => {
            for (const k of keys) {
              const s = state.chartSlots.get(k);
              if (s && s.visible && s.dirty) mountOrUpdateSlot(s, false);
            }
            resizeAllCharts();
          });
        } else {
          state.collapsedSections.add(grpName);
          sec.classList.add("collapsed");
        }
      });

      const grid = document.createElement("div");
      grid.className = `charts-grid cols-${state.cols}`;

      sec.appendChild(head);
      sec.appendChild(grid);
      container.appendChild(sec);

      for (const metricKey of keys) {
        const card = document.createElement("div");
        card.className = "chart-card";
        card.dataset.metricKey = metricKey;

        const shortTitle = metricKey.includes("/") ? metricKey.slice(metricKey.indexOf("/") + 1) : metricKey;
        const chead = document.createElement("div");
        chead.className = "chart-head";
        chead.innerHTML = `<span class="chart-title" title="${escapeHtml(metricKey)}">${escapeHtml(shortTitle)}</span>`
          + `<div class="chart-actions"><button class="chart-btn" title="Expand chart">⤢</button></div>`;
        chead.querySelector(".chart-btn").addEventListener("click", () => openChartModal(metricKey));

        const host = document.createElement("div");
        host.className = "chart-host";
        host.addEventListener("dblclick", resetZoom);

        const legendEl = document.createElement("div");
        legendEl.className = "chart-legend";

        card.appendChild(chead);
        card.appendChild(host);
        card.appendChild(legendEl);
        grid.appendChild(card);

        const slot = {
          metricKey,
          card,
          host,
          legendEl,
          plot: null,
          visible: false,
          dirty: true,
          seriesSig: "",
          meta: [],
          data: [[]],
        };
        state.chartSlots.set(metricKey, slot);
        obs.observe(card);
      }
    }

    state.layoutSig = filteredKeys.join("\n");
  }

  function resizeAllCharts() {
    for (const slot of state.chartSlots.values()) {
      if (!slot.plot) continue;
      const w = slot.host.clientWidth;
      if (w > 40) slot.plot.setSize({ width: w, height: 205 });
    }
  }

  function resetZoom() {
    state.zoomRange = null;
    for (const slot of state.chartSlots.values()) {
      if (slot.plot) slot.plot.setData(slot.data, true);
    }
  }

  function openChartModal(metricKey) {
    const modal = $("chart-modal");
    const body = $("modal-chart-body");
    $("modal-chart-title").textContent = `${metricKey}  (${state.xAxis})`;
    body.innerHTML = "";
    modal.classList.remove("hidden");
    state.modalMetricKey = metricKey;

    const host = document.createElement("div");
    const legendEl = document.createElement("div");
    legendEl.className = "chart-legend";
    body.appendChild(host);
    body.appendChild(legendEl);

    const selected = Array.from(state.selectedRunIds);
    const seriesByRun = (state.metricsData && state.metricsData.series[metricKey]) || {};
    const { xs, aligned } = alignSeries(selected, seriesByRun);
    const { data, seriesCfg, meta } = buildUPlotData(xs, aligned);
    const ref = { legendEl, meta, data };
    const opts = makeChartOptions(body.clientWidth - 28 || 960, 480, seriesCfg, ref, true);
    state.modalChart = { plot: new uPlot(opts, data, host), ref };
    updateLegend(legendEl, meta, data, null);
  }

  function updateModalChart() {
    if (!state.modalChart || !state.modalMetricKey || !state.metricsData) return;
    const selected = Array.from(state.selectedRunIds);
    const seriesByRun = state.metricsData.series[state.modalMetricKey] || {};
    const { xs, aligned } = alignSeries(selected, seriesByRun);
    const { data, meta } = buildUPlotData(xs, aligned);
    state.modalChart.ref.data = data;
    state.modalChart.ref.meta = meta;
    if (data.length === state.modalChart.plot.series.length) {
      state.modalChart.plot.setData(data, true);
      updateLegend(state.modalChart.ref.legendEl, meta, data, state.modalChart.plot.cursor.idx);
    }
  }

  function closeChartModal() {
    $("chart-modal").classList.add("hidden");
    if (state.modalChart) {
      state.modalChart.plot.destroy();
      state.modalChart = null;
      state.modalMetricKey = null;
    }
  }

  function flattenObject(obj, prefix = "", out = {}) {
    if (obj === null || obj === undefined) return out;
    if (typeof obj !== "object" || Array.isArray(obj)) {
      out[prefix || "value"] = JSON.stringify(obj);
      return out;
    }
    const keys = Object.keys(obj).sort();
    for (const k of keys) {
      const next = prefix ? `${prefix}.${k}` : k;
      const v = obj[k];
      if (v && typeof v === "object" && !Array.isArray(v)) {
        flattenObject(v, next, out);
      } else {
        out[next] = typeof v === "string" ? v : JSON.stringify(v);
      }
    }
    return out;
  }

  function renderConfigDiff() {
    const wrap = $("config-container");
    const selectedRuns = state.runs.filter((r) => state.selectedRunIds.has(r.run_id));
    if (!selectedRuns.length) {
      wrap.innerHTML = `<div class="empty-state"><h3>Select runs to compare configs</h3></div>`;
      return;
    }

    const flattened = selectedRuns.map((r) => flattenObject(r.config || {}));
    const keySet = new Set();
    for (const f of flattened) Object.keys(f).forEach((k) => keySet.add(k));
    const filter = state.configFilter.trim().toLowerCase();

    const rows = [];
    for (const key of Array.from(keySet).sort()) {
      if (filter && !key.toLowerCase().includes(filter)) continue;
      const vals = flattened.map((f) => (key in f ? f[key] : "—"));
      const unique = new Set(vals);
      const isDiff = unique.size > 1;
      if (state.diffOnly && selectedRuns.length > 1 && !isDiff) continue;
      rows.push({ key, vals, isDiff });
    }

    if (!rows.length) {
      wrap.innerHTML = `<div class="empty-state"><h3>No config differences found</h3><p>Uncheck "Only show differing keys" to view all parameters.</p></div>`;
      return;
    }

    const headCells = selectedRuns
      .map((r) => `<th><span style="color:${getRunColor(r.run_id)}">●</span> ${escapeHtml(r.name)}</th>`)
      .join("");
    const bodyRows = rows
      .map((row) => {
        const cls = row.isDiff ? ' class="diff-row"' : "";
        const cells = row.vals.map((v) => `<td class="mono-cell">${escapeHtml(v)}</td>`).join("");
        return `<tr${cls}><td class="mono-cell">${escapeHtml(row.key)}</td>${cells}</tr>`;
      })
      .join("");

    wrap.innerHTML = `<table class="data-table"><thead><tr><th>Config Key</th>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table>`;
  }

  async function ensureRunDetails(runIds) {
    const tasks = runIds.map(async (id) => {
      const detail = await apiFetch(`/api/v1/runs/${encodeURIComponent(id)}`);
      state.runDetails.set(id, detail);
    });
    await Promise.all(tasks);
  }

  async function renderEvals() {
    const wrap = $("evals-container");
    const selected = state.runs.filter((r) => state.selectedRunIds.has(r.run_id));
    if (!selected.length) {
      wrap.innerHTML = `<div class="empty-state"><h3>Select runs to inspect evaluations</h3></div>`;
      return;
    }
    await ensureRunDetails(selected.map((r) => r.run_id));

    const rows = [];
    const metricCols = new Set();
    for (const run of selected) {
      const detail = state.runDetails.get(run.run_id);
      if (!detail || !detail.evals.length) continue;
      for (const ev of detail.evals) {
        Object.keys(ev.metrics || {}).forEach((k) => metricCols.add(k));
        rows.push({ run, ev });
      }
    }

    if (!rows.length) {
      wrap.innerHTML = `<div class="empty-state"><h3>No evaluation snapshots recorded yet</h3><p>Use <code>run.log_eval(step, metrics)</code> from the SDK to populate this table.</p></div>`;
      return;
    }

    const cols = Array.from(metricCols).sort();
    const maxByCol = {};
    for (const c of cols) {
      let best = -Infinity;
      for (const r of rows) {
        const v = r.ev.metrics[c];
        if (Number.isFinite(v) && v > best) best = v;
      }
      maxByCol[c] = best;
    }

    const headers = cols.map((c) => `<th>${escapeHtml(c)}</th>`).join("");
    const body = rows
      .map(({ run, ev }) => {
        const mCells = cols
          .map((c) => {
            const v = ev.metrics[c];
            const isBest = Number.isFinite(v) && v === maxByCol[c] && rows.length > 1;
            return `<td class="mono-cell ${isBest ? "best-val" : ""}">${formatNum(v)}</td>`;
          })
          .join("");
        return `<tr>
          <td><span style="color:${getRunColor(run.run_id)}">●</span> ${escapeHtml(run.name)}</td>
          <td class="mono-cell">${ev.step}</td>
          <td class="mono-cell">${formatDuration(ev.wall_s)}</td>
          ${mCells}
        </tr>`;
      })
      .join("");

    wrap.innerHTML = `<table class="data-table"><thead><tr><th>Run</th><th>Step</th><th>Wall</th>${headers}</tr></thead><tbody>${body}</tbody></table>`;
  }

  async function renderMedia() {
    const wrap = $("media-container");
    const selected = state.runs.filter((r) => state.selectedRunIds.has(r.run_id));
    if (!selected.length) {
      wrap.innerHTML = `<div class="empty-state"><h3>Select runs to inspect media</h3></div>`;
      return;
    }
    await ensureRunDetails(selected.map((r) => r.run_id));

    const items = [];
    for (const run of selected) {
      const detail = state.runDetails.get(run.run_id);
      if (!detail || !detail.media.length) continue;
      for (const m of detail.media) items.push({ run, m });
    }

    if (!items.length) {
      wrap.innerHTML = `<div class="empty-state"><h3>No videos or images uploaded yet</h3><p>Upload rollout <code>.mp4</code> videos via <code>run.upload_media(...)</code>.</p></div>`;
      return;
    }

    const tokenParam = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
    wrap.innerHTML = items
      .map(({ run, m }) => {
        const src = `${m.url}${tokenParam}`;
        const el = m.kind === "image"
          ? `<img src="${src}" alt="${escapeHtml(m.name)}" loading="lazy" />`
          : `<video src="${src}" controls loop playsinline preload="metadata"></video>`;
        return `<div class="media-card">
          <div class="media-card-head">
            <span><span style="color:${getRunColor(run.run_id)}">●</span> <strong>${escapeHtml(run.name)}</strong> · ${escapeHtml(m.name)}</span>
            <span class="mono muted-xs">step ${m.step}</span>
          </div>
          ${el}
        </div>`;
      })
      .join("");
  }

  function renderRunsList() {
    const list = $("runs-list");
    const filter = state.runFilter.trim().toLowerCase();
    const visible = state.runs.filter((r) => {
      if (!filter) return true;
      const hay = [r.name, r.run_id, r.group || "", ...(r.tags || [])].join(" ").toLowerCase();
      return hay.includes(filter);
    });
    $("run-count-label").textContent = `${visible.length} run${visible.length === 1 ? "" : "s"}`;

    if (!visible.length) {
      list.innerHTML = `<div class="empty-state"><p>No matching runs</p></div>`;
      return;
    }

    list.innerHTML = "";
    for (const run of visible) {
      const selected = state.selectedRunIds.has(run.run_id);
      const color = getRunColor(run.run_id);
      const item = document.createElement("div");
      item.className = "run-item" + (selected ? " selected" : "");

      const rew = run.summary["train/reward"];
      const stepStr = run.last_step != null ? `u=${run.last_step}` : "init";
      const wallStr = formatDuration(run.last_wall_s);
      const rewStr = rew !== undefined ? `rew=${formatNum(rew)}` : "";

      const tagsHtml = (run.tags || [])
        .slice(0, 4)
        .map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`)
        .join("");

      item.innerHTML = `
        <div class="run-color-bar" style="background:${color}"></div>
        <div class="run-meta">
          <div class="run-title-row">
            <span class="status-dot status-${run.state}" title="${run.state}"></span>
            <span class="run-name" title="${escapeHtml(run.name)} (${escapeHtml(run.run_id)})">${escapeHtml(run.name)}</span>
            <button class="run-edit-btn" title="Edit or delete run">✎</button>
          </div>
          <div class="run-sub">
            <span>${stepStr}</span>
            <span>${wallStr}</span>
            ${rewStr ? `<span>${rewStr}</span>` : ""}
          </div>
          ${tagsHtml ? `<div class="run-tags">${tagsHtml}</div>` : ""}
        </div>`;

      item.addEventListener("click", (e) => {
        if (e.target.closest(".run-edit-btn")) return;
        if (state.selectedRunIds.has(run.run_id)) {
          state.selectedRunIds.delete(run.run_id);
        } else {
          state.selectedRunIds.add(run.run_id);
        }
        renderRunsList();
        refreshActiveView(false).catch(console.error);
      });

      item.querySelector(".run-edit-btn").addEventListener("click", (e) => {
        e.stopPropagation();
        openEditRunModal(run);
      });

      list.appendChild(item);
    }
  }

  function resetMetricCache() {
    state.metricsData = null;
    state.runSyncState.clear();
  }

  function mergeFullResponse(resp, fetchedRunIds) {
    if (!state.metricsData || state.metricsData.x_axis !== resp.x_axis) {
      state.metricsData = { x_axis: resp.x_axis, keys: [], series: {} };
    }
    const keySet = new Set(state.metricsData.keys);
    for (const key of resp.keys) {
      keySet.add(key);
      if (!state.metricsData.series[key]) state.metricsData.series[key] = {};
      const byRun = resp.series[key] || {};
      for (const runId of fetchedRunIds) {
        if (byRun[runId]) {
          state.metricsData.series[key][runId] = byRun[runId];
        }
      }
    }
    state.metricsData.keys = Array.from(keySet).sort();

    for (const runId of fetchedRunIds) {
      let maxStep = null;
      let downsampled = false;
      let maxLen = 0;
      for (const key of resp.keys) {
        const s = resp.series[key] && resp.series[key][runId];
        if (!s || !s.steps.length) continue;
        const last = s.steps[s.steps.length - 1];
        if (maxStep === null || last > maxStep) maxStep = last;
        if (s.downsampled) downsampled = true;
        if (s.x.length > maxLen) maxLen = s.x.length;
      }
      const runMeta = state.runs.find((r) => r.run_id === runId);
      state.runSyncState.set(runId, {
        xAxis: resp.x_axis,
        lastStep: maxStep,
        updatedAt: runMeta ? runMeta.updated_at : 0,
        downsampled,
        pointCount: maxLen,
      });
    }
  }

  function mergeDeltaResponse(resp, runId) {
    if (!state.metricsData || state.metricsData.x_axis !== resp.x_axis) return;
    const keySet = new Set(state.metricsData.keys);
    let maxStep = state.runSyncState.get(runId)?.lastStep ?? null;
    let maxLen = state.runSyncState.get(runId)?.pointCount ?? 0;

    for (const key of resp.keys) {
      const delta = resp.series[key] && resp.series[key][runId];
      if (!delta || !delta.steps.length) continue;
      keySet.add(key);
      if (!state.metricsData.series[key]) state.metricsData.series[key] = {};
      const existing = state.metricsData.series[key][runId];
      if (!existing) {
        state.metricsData.series[key][runId] = delta;
        const last = delta.steps[delta.steps.length - 1];
        if (maxStep === null || last > maxStep) maxStep = last;
        if (delta.x.length > maxLen) maxLen = delta.x.length;
      } else {
        const prevLast = existing.steps.length ? existing.steps[existing.steps.length - 1] : -Infinity;
        for (let i = 0; i < delta.steps.length; i++) {
          if (delta.steps[i] > prevLast) {
            existing.x.push(delta.x[i]);
            existing.y.push(delta.y[i]);
            existing.steps.push(delta.steps[i]);
            existing.total_points += 1;
          }
        }
        const last = existing.steps[existing.steps.length - 1];
        if (maxStep === null || last > maxStep) maxStep = last;
        if (existing.x.length > maxLen) maxLen = existing.x.length;
      }
    }
    state.metricsData.keys = Array.from(keySet).sort();

    const runMeta = state.runs.find((r) => r.run_id === runId);
    state.runSyncState.set(runId, {
      xAxis: resp.x_axis,
      lastStep: maxStep,
      updatedAt: runMeta ? runMeta.updated_at : 0,
      downsampled: maxLen >= DELTA_CAP,
      pointCount: maxLen,
    });
  }

  async function syncChartsData(forceFull = false) {
    const selected = Array.from(state.selectedRunIds);
    if (!selected.length) {
      resetMetricCache();
      syncAllCharts(false);
      return;
    }

    if (forceFull || (state.metricsData && state.metricsData.x_axis !== state.xAxis)) {
      resetMetricCache();
    }

    const fullIds = [];
    const deltaRuns = [];

    for (const runId of selected) {
      const runMeta = state.runs.find((r) => r.run_id === runId);
      const synced = state.runSyncState.get(runId);

      if (!synced || synced.xAxis !== state.xAxis || synced.lastStep === null) {
        fullIds.push(runId);
        continue;
      }
      const hasUpdate =
        !runMeta ||
        runMeta.updated_at !== synced.updatedAt ||
        (runMeta.last_step != null && runMeta.last_step > synced.lastStep);
      if (!hasUpdate) {
        continue;
      }
      if (synced.downsampled || synced.pointCount >= DELTA_CAP) {
        fullIds.push(runId);
      } else {
        deltaRuns.push({ runId, afterStep: synced.lastStep });
      }
    }

    let changed = false;

    if (fullIds.length > 0) {
      const resp = await apiFetch("/api/v1/metrics/query", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          run_ids: fullIds,
          x_axis: state.xAxis,
          max_points: MAX_POINTS,
        }),
      });
      mergeFullResponse(resp, fullIds);
      changed = true;
    }

    if (deltaRuns.length > 0) {
      await Promise.all(
        deltaRuns.map(async ({ runId, afterStep }) => {
          const resp = await apiFetch("/api/v1/metrics/query", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              run_ids: [runId],
              x_axis: state.xAxis,
              max_points: 0,
              after_step: afterStep,
            }),
          });
          mergeDeltaResponse(resp, runId);
        })
      );
      changed = true;
    }

    if (changed || !state.layoutSig || state.chartSlots.size === 0 || forceFull) {
      syncAllCharts(false);
    }
  }

  async function loadHealth() {
    const pill = $("health-pill");
    const txt = $("health-text");
    try {
      const h = await fetch("/api/v1/health").then((r) => r.json());
      pill.className = "health-pill ok";
      txt.textContent = `${h.run_count} runs · ${formatNum(h.metric_point_count)} pts`;
    } catch {
      pill.className = "health-pill err";
      txt.textContent = "offline";
    }
  }

  async function loadProjectsAndRuns(autoSelectInitial = false, forceFull = false) {
    const projects = await apiFetch("/api/v1/projects");
    state.projects = projects;
    const sel = $("project-select");
    const prev = state.currentProject;

    sel.innerHTML = `<option value="">All Projects</option>` + projects
      .map((p) => `<option value="${escapeHtml(p.project)}">${escapeHtml(p.project)} (${p.run_count})</option>`)
      .join("");

    if (prev && projects.some((p) => p.project === prev)) {
      sel.value = prev;
    } else if (autoSelectInitial && projects.length > 0) {
      state.currentProject = projects[0].project;
      sel.value = state.currentProject;
    }

    const hadNoRuns = state.runs.length === 0;
    const q = state.currentProject ? `?project=${encodeURIComponent(state.currentProject)}` : "";
    const runs = await apiFetch(`/api/v1/runs${q}`);
    state.runs = runs;

    if ((autoSelectInitial || hadNoRuns) && state.selectedRunIds.size === 0 && runs.length > 0) {
      for (const r of runs.slice(0, 6)) {
        state.selectedRunIds.add(r.run_id);
      }
    } else {
      const valid = new Set(runs.map((r) => r.run_id));
      for (const id of Array.from(state.selectedRunIds)) {
        if (!valid.has(id)) {
          state.selectedRunIds.delete(id);
          state.runSyncState.delete(id);
        }
      }
    }

    renderRunsList();
    await refreshActiveView(forceFull);
  }

  async function refreshActiveView(forceFull = false) {
    if (state.activeTab === "charts") {
      await syncChartsData(forceFull);
    } else if (state.activeTab === "config") {
      renderConfigDiff();
    } else if (state.activeTab === "evals") {
      await renderEvals();
    } else if (state.activeTab === "media") {
      await renderMedia();
    }
  }

  function scheduleRefresh() {
    if (state.refreshTimer) clearInterval(state.refreshTimer);
    if (state.refreshMs > 0) {
      state.refreshTimer = setInterval(async () => {
        if (document.hidden) return;
        try {
          await loadHealth();
          await loadProjectsAndRuns(false, false);
        } catch (err) {
          console.warn("auto-refresh failed:", err);
        }
      }, state.refreshMs);
    }
  }

  function openTokenModal() {
    $("token-input").value = state.token;
    $("token-modal").classList.remove("hidden");
    $("token-input").focus();
  }

  function openEditRunModal(run) {
    $("edit-run-id").value = run.run_id;
    $("edit-run-name").value = run.name;
    $("edit-run-group").value = run.group || "";
    $("edit-run-tags").value = (run.tags || []).join(", ");
    $("edit-run-notes").value = run.notes || "";
    $("edit-run-modal").classList.remove("hidden");
  }

  function bindEvents() {
    $("btn-sidebar").addEventListener("click", () => {
      $("sidebar").classList.toggle("collapsed");
      setTimeout(resizeAllCharts, 20);
    });

    $("btn-theme").addEventListener("click", () => {
      applyTheme(state.theme === "dark" ? "light" : "dark");
    });

    $("project-select").addEventListener("change", (e) => {
      state.currentProject = e.target.value;
      state.selectedRunIds.clear();
      resetMetricCache();
      loadProjectsAndRuns(true, true).catch(console.error);
    });

    document.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".tab-view").forEach((v) => v.classList.remove("active"));
        btn.classList.add("active");
        state.activeTab = btn.dataset.tab;
        $(`view-${state.activeTab}`).classList.add("active");
        refreshActiveView(false).catch(console.error);
      });
    });

    $("run-search").addEventListener("input", (e) => {
      state.runFilter = e.target.value;
      renderRunsList();
    });

    $("btn-select-all").addEventListener("click", () => {
      state.runs.forEach((r) => state.selectedRunIds.add(r.run_id));
      renderRunsList();
      refreshActiveView(false).catch(console.error);
    });

    $("btn-select-none").addEventListener("click", () => {
      state.selectedRunIds.clear();
      renderRunsList();
      refreshActiveView(false).catch(console.error);
    });

    document.querySelectorAll("#xaxis-group .seg").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#xaxis-group .seg").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.xAxis = btn.dataset.xaxis;
        state.zoomRange = null;
        refreshActiveView(true).catch(console.error);
      });
    });

    document.querySelectorAll("#cols-group .seg").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#cols-group .seg").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.cols = parseInt(btn.dataset.cols, 10);
        document.querySelectorAll(".charts-grid").forEach((g) => {
          g.className = `charts-grid cols-${state.cols}`;
        });
        setTimeout(resizeAllCharts, 20);
      });
    });

    $("ema-slider").addEventListener("input", (e) => {
      state.ema = parseFloat(e.target.value);
      $("ema-val").textContent = state.ema.toFixed(2);
      if (state.metricsData) syncAllCharts(false);
    });

    $("chk-raw-shadow").addEventListener("change", (e) => {
      state.showRawShadow = e.target.checked;
      if (state.metricsData) syncAllCharts(false);
    });

    $("metric-search").addEventListener("input", (e) => {
      state.metricFilter = e.target.value;
      if (state.metricsData) syncAllCharts(false);
    });

    $("btn-reset-zoom").addEventListener("click", resetZoom);

    $("chk-diff-only").addEventListener("change", (e) => {
      state.diffOnly = e.target.checked;
      renderConfigDiff();
    });

    $("config-search").addEventListener("input", (e) => {
      state.configFilter = e.target.value;
      renderConfigDiff();
    });

    $("refresh-select").addEventListener("change", (e) => {
      state.refreshMs = parseInt(e.target.value, 10);
      scheduleRefresh();
    });

    $("btn-refresh").addEventListener("click", () => {
      loadHealth();
      loadProjectsAndRuns(false, true).catch(console.error);
    });

    $("btn-sync-play").addEventListener("click", () => {
      document.querySelectorAll("#media-container video").forEach((v) => v.play());
    });
    $("btn-sync-pause").addEventListener("click", () => {
      document.querySelectorAll("#media-container video").forEach((v) => v.pause());
    });
    $("btn-sync-restart").addEventListener("click", () => {
      document.querySelectorAll("#media-container video").forEach((v) => {
        v.currentTime = 0;
        v.play();
      });
    });

    $("btn-close-modal").addEventListener("click", closeChartModal);
    $("chart-modal").addEventListener("click", (e) => {
      if (e.target === $("chart-modal")) closeChartModal();
    });

    $("btn-token").addEventListener("click", openTokenModal);
    $("btn-close-token").addEventListener("click", () => $("token-modal").classList.add("hidden"));
    $("btn-clear-token").addEventListener("click", () => {
      state.token = "";
      localStorage.removeItem("sb_token");
      $("token-modal").classList.add("hidden");
    });
    $("btn-save-token").addEventListener("click", () => {
      state.token = $("token-input").value.trim();
      localStorage.setItem("sb_token", state.token);
      $("token-modal").classList.add("hidden");
      loadProjectsAndRuns(true, true).catch(console.error);
    });

    $("btn-close-edit").addEventListener("click", () => $("edit-run-modal").classList.add("hidden"));
    $("btn-save-run").addEventListener("click", async () => {
      const id = $("edit-run-id").value;
      const tags = $("edit-run-tags").value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const group = $("edit-run-group").value.trim();
      const notes = $("edit-run-notes").value.trim();
      try {
        await apiFetch(`/api/v1/runs/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: $("edit-run-name").value.trim(),
            group: group ? group : null,
            notes: notes ? notes : null,
            tags,
          }),
        });
        $("edit-run-modal").classList.add("hidden");
        await loadProjectsAndRuns(false, false);
        syncAllCharts(true);
      } catch (err) {
        alert(err.message);
      }
    });

    $("btn-delete-run").addEventListener("click", async () => {
      const id = $("edit-run-id").value;
      if (!confirm(`Permanently delete run "${id}" and all its metrics/media?`)) return;
      try {
        await apiFetch(`/api/v1/runs/${encodeURIComponent(id)}`, { method: "DELETE" });
        state.selectedRunIds.delete(id);
        state.runSyncState.delete(id);
        $("edit-run-modal").classList.add("hidden");
        await loadProjectsAndRuns(false, false);
      } catch (err) {
        alert(err.message);
      }
    });

    window.addEventListener("resize", () => {
      resizeAllCharts();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeChartModal();
        $("token-modal").classList.add("hidden");
        $("edit-run-modal").classList.add("hidden");
      }
    });
  }

  applyTheme(state.theme);
  bindEvents();
  loadHealth();
  loadProjectsAndRuns(true, true).catch(console.error);
  scheduleRefresh();
})();
