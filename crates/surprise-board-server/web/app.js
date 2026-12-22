(() => {
  "use strict";

  const PALETTE = [
    "#2563eb", "#0d9488", "#d97706", "#e11d48", "#7c3aed",
    "#059669", "#ea580c", "#0284c7", "#db2777", "#4f46e5",
    "#64748b",
  ];
  const MAX_POINTS = 1000;
  const DELTA_CAP = 1200;
  const CHART_H = 185;
  const PANE_TITLES = {
    appearance: "Appearance",
    charts: "Charts",
    sync: "Refresh",
  };

  function loadSavedColors() {
    try {
      const parsed = JSON.parse(localStorage.getItem("sb_run_colors") || "{}");
      return new Map(Object.entries(parsed));
    } catch {
      return new Map();
    }
  }

  function saveColors(map) {
    localStorage.setItem("sb_run_colors", JSON.stringify(Object.fromEntries(map)));
  }

  const state = {
    token: localStorage.getItem("sb_token") || "",
    themePref: localStorage.getItem("sb_theme_pref") || "light",
    resolvedTheme: "light",
    currentProject: "",
    runs: [],
    selectedRunIds: new Set(),
    runColorMap: loadSavedColors(),
    colorCursor: 0,
    xAxis: localStorage.getItem("sb_xaxis") || "step",
    cols: parseInt(localStorage.getItem("sb_cols") || "4", 10) || 4,
    refreshMs: (() => {
      const raw = localStorage.getItem("sb_refresh_ms");
      return raw === null ? 5000 : parseInt(raw, 10);
    })(),
    refreshTimer: null,
    metricFilter: "",
    collapsedSections: new Set(),
    metricsData: null,
    runSyncState: new Map(),
    chartSlots: new Map(),
    layoutSig: "",
    observer: null,
    syncGroup: uPlot.sync("sb-sync"),
    modalChart: null,
    modalMetricKey: null,
    drawerRunId: null,
    colorPopoverRunId: null,
    hoveredRunId: null,
    pinnedRunId: null,
    zoomRange: null,
    pointer: { x: 0, y: 0 },
  };

  const $ = (id) => document.getElementById(id);
  const mediaDark = window.matchMedia("(prefers-color-scheme: dark)");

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
      const entered = window.prompt("Enter SURPRISE_BOARD_TOKEN:");
      if (entered && entered.trim()) {
        state.token = entered.trim();
        localStorage.setItem("sb_token", state.token);
        return apiFetch(path, options);
      }
      throw new Error("Unauthorized");
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  function resolveTheme(pref) {
    if (pref === "system") return mediaDark.matches ? "dark" : "light";
    return pref === "dark" ? "dark" : "light";
  }

  function applyThemePref(pref) {
    state.themePref = pref;
    localStorage.setItem("sb_theme_pref", pref);
    const next = resolveTheme(pref);
    const changed = next !== state.resolvedTheme;
    state.resolvedTheme = next;
    document.documentElement.setAttribute("data-theme", next);
    syncSettingsControls();
    if (changed && state.metricsData) syncAllCharts(true);
  }

  function applyCols(cols) {
    state.cols = cols;
    localStorage.setItem("sb_cols", String(cols));
    document.querySelectorAll(".grid").forEach((g) => {
      g.className = `grid cols-${cols}`;
    });
    syncSettingsControls();
    requestAnimationFrame(resizeAllCharts);
  }

  function applyRefreshMs(ms) {
    state.refreshMs = ms;
    localStorage.setItem("sb_refresh_ms", String(ms));
    if (state.refreshTimer) {
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
    }
    if (ms > 0) {
      state.refreshTimer = setInterval(() => {
        if (!document.hidden) loadAll(false, false).catch(() => {});
      }, ms);
    }
    syncSettingsControls();
  }

  function syncSettingsControls() {
    document.querySelectorAll("#theme-group .seg").forEach((b) => {
      b.classList.toggle("active", b.dataset.themeOpt === state.themePref);
    });
    document.querySelectorAll("#xaxis-group .seg").forEach((b) => {
      b.classList.toggle("active", b.dataset.xaxis === state.xAxis);
    });
    document.querySelectorAll("#cols-group .seg").forEach((b) => {
      b.classList.toggle("active", parseInt(b.dataset.cols, 10) === state.cols);
    });
    document.querySelectorAll("#refresh-group .seg").forEach((b) => {
      b.classList.toggle("active", parseInt(b.dataset.refresh, 10) === state.refreshMs);
    });
  }

  function openSettings(pane = "appearance") {
    selectSettingsPane(pane);
    syncSettingsControls();
    $("settings-modal").classList.remove("hidden");
  }

  function closeSettings() {
    $("settings-modal").classList.add("hidden");
  }

  function selectSettingsPane(pane) {
    document.querySelectorAll(".settings-nav-item").forEach((b) => {
      b.classList.toggle("active", b.dataset.pane === pane);
    });
    document.querySelectorAll(".settings-pane").forEach((p) => {
      p.classList.toggle("active", p.dataset.pane === pane);
    });
    $("settings-pane-title").textContent = PANE_TITLES[pane] || "Settings";
  }

  function getRunColor(runId) {
    if (!state.runColorMap.has(runId)) {
      const color = PALETTE[state.colorCursor % PALETTE.length];
      state.colorCursor += 1;
      state.runColorMap.set(runId, color);
    }
    return state.runColorMap.get(runId);
  }

  function setRunColor(runId, color) {
    state.runColorMap.set(runId, color);
    saveColors(state.runColorMap);
    renderRunsList();
    if (state.metricsData) syncAllCharts(false);
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return "0s";
    if (sec < 60) return `${Math.round(sec)}s`;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    if (m < 60) return `${m}m ${s.toString().padStart(2, "0")}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${(m % 60).toString().padStart(2, "0")}m`;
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
      values: xs.map((x) => (map.has(x) ? map.get(x) : null)),
    }));
    return { xs, aligned };
  }

  function buildUPlotData(xs, aligned) {
    const data = [xs];
    const seriesCfg = [{ label: state.xAxis }];
    const meta = [];

    for (const item of aligned) {
      const color = getRunColor(item.runId);
      const run = state.runs.find((r) => r.run_id === item.runId);
      const label = run ? run.name : item.runId;
      const seriesIdx = data.length;
      data.push(item.values);
      seriesCfg.push({
        label,
        stroke: color,
        width: 1.7,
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

  function activeSpotlightRunId() {
    if (state.selectedRunIds.size < 2) return null;
    const candidate = state.hoveredRunId || state.pinnedRunId;
    return candidate && state.selectedRunIds.has(candidate) ? candidate : null;
  }

  function applySpotlightToPlot(plot, meta, activeId) {
    if (!plot) return;
    if (!activeId) {
      for (const m of meta) {
        if (plot.series[m.seriesIdx]) plot.series[m.seriesIdx].width = 1.7;
      }
      plot.setSeries(null, { focus: true });
      return;
    }
    const target = meta.find((m) => m.runId === activeId);
    for (const m of meta) {
      if (plot.series[m.seriesIdx]) {
        plot.series[m.seriesIdx].width = m.runId === activeId ? 2.25 : 1.35;
      }
    }
    if (target) {
      plot.setSeries(target.seriesIdx, { focus: true });
    } else {
      plot.setSeries(null, { focus: true });
    }
  }

  function applySpotlight() {
    const activeId = activeSpotlightRunId();
    for (const slot of state.chartSlots.values()) {
      if (slot.plot) applySpotlightToPlot(slot.plot, slot.meta, activeId);
    }
    if (state.modalChart) {
      applySpotlightToPlot(state.modalChart.plot, state.modalChart.ref.meta, activeId);
    }
    document.querySelectorAll("#runs-list .run-row").forEach((row) => {
      const id = row.dataset.runId;
      const isSelected = state.selectedRunIds.has(id);
      row.classList.toggle("dimmed", Boolean(activeId && isSelected && id !== activeId));
      row.classList.toggle("focused", Boolean(activeId && id === activeId));
      const pinBtn = row.querySelector(".run-focus");
      if (pinBtn) {
        const isPinned = state.pinnedRunId === id;
        pinBtn.classList.toggle("pinned", isPinned);
        pinBtn.style.color = isPinned ? getRunColor(id) : "";
      }
    });
  }

  function showTooltip(slotRef, idx) {
    const tip = $("tooltip");
    if (idx == null || !slotRef.data[0] || idx >= slotRef.data[0].length) {
      tip.classList.add("hidden");
      return;
    }
    const xVal = slotRef.data[0][idx];
    const axisLabel =
      state.xAxis === "wall_clock" ? "Time" : state.xAxis === "env_steps" ? "Env" : "Step";
    const activeId = activeSpotlightRunId();
    const rows = slotRef.meta
      .map((m) => {
        const v = slotRef.data[m.seriesIdx][idx];
        const cls = activeId && m.runId !== activeId ? "tt-row dimmed" : "tt-row";
        return `<div class="${cls}">
          <span class="tt-left"><span class="tt-dot" style="background:${m.color}"></span><span class="tt-name">${escapeHtml(m.label)}</span></span>
          <span class="tt-val">${formatNum(v)}</span>
        </div>`;
      })
      .join("");
    tip.innerHTML = `<div class="tt-x">${axisLabel} ${escapeHtml(formatAxisX(xVal))}</div>${rows}`;
    tip.classList.remove("hidden");

    const pad = 16;
    const rect = tip.getBoundingClientRect();
    let left = state.pointer.x + pad;
    let top = state.pointer.y + pad;
    if (left + rect.width > window.innerWidth - 12) left = state.pointer.x - rect.width - pad;
    if (top + rect.height > window.innerHeight - 12) top = state.pointer.y - rect.height - pad;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.max(8, top)}px`;
  }

  function hideTooltip() {
    $("tooltip").classList.add("hidden");
  }

  function openColorPopover(runId, anchorEl) {
    const pop = $("color-popover");
    if (state.colorPopoverRunId === runId && !pop.classList.contains("hidden")) {
      closeColorPopover();
      return;
    }
    state.colorPopoverRunId = runId;
    const current = getRunColor(runId);

    pop.innerHTML = "";
    for (const c of PALETTE) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "color-opt" + (c.toLowerCase() === current.toLowerCase() ? " active" : "");
      btn.style.background = c;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        setRunColor(runId, c);
        closeColorPopover();
      });
      pop.appendChild(btn);
    }

    const wrap = document.createElement("label");
    wrap.className = "color-custom-wrap";
    wrap.title = "Custom color";
    const inp = document.createElement("input");
    inp.type = "color";
    inp.value = current;
    inp.addEventListener("input", (e) => setRunColor(runId, e.target.value));
    inp.addEventListener("change", closeColorPopover);
    wrap.appendChild(inp);
    pop.appendChild(wrap);

    pop.classList.remove("hidden");
    const rect = anchorEl.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const left = Math.min(rect.right + 8, window.innerWidth - popRect.width - 12);
    const top = Math.min(rect.top - 6, window.innerHeight - popRect.height - 12);
    pop.style.left = `${Math.max(8, left)}px`;
    pop.style.top = `${Math.max(8, top)}px`;
  }

  function closeColorPopover() {
    $("color-popover").classList.add("hidden");
    state.colorPopoverRunId = null;
  }

  function updateCardLatest(slot) {
    if (!slot.valEl) return;
    if (slot.meta.length === 1) {
      const latest = lastValid(slot.data[slot.meta[0].seriesIdx] || []);
      slot.valEl.textContent = formatNum(latest);
    } else {
      slot.valEl.textContent = "";
    }
  }

  function makeChartOptions(width, height, seriesCfg, slotRef, isModal = false) {
    const cs = getComputedStyle(document.documentElement);
    const gridColor = cs.getPropertyValue("--grid").trim();
    const axisColor = cs.getPropertyValue("--axis").trim();

    return {
      width: Math.max(160, Math.floor(width)),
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
            const pad = (max - min) * 0.08;
            return [min - pad, max + pad];
          },
        },
      },
      axes: [
        {
          stroke: axisColor,
          grid: { stroke: gridColor, width: 1 },
          ticks: { show: false },
          font: '10.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif',
          values: (_, ticks) => ticks.map(formatAxisX),
          size: 24,
        },
        {
          stroke: axisColor,
          grid: { stroke: gridColor, width: 1 },
          ticks: { show: false },
          font: '10.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif',
          values: (_, ticks) => ticks.map(formatNum),
          size: 48,
        },
      ],
      focus: { alpha: 0.16 },
      cursor: {
        focus: { prox: 28 },
        sync: isModal ? undefined : { key: state.syncGroup.key, setSeries: true },
        drag: { x: true, y: false },
        points: { size: 5.5, width: 1.5 },
      },
      hooks: {
        setCursor: [
          (u) => {
            if (slotRef.hovered) showTooltip(slotRef, u.cursor.idx);
          },
        ],
        setSelect: [
          (u) => {
            if (isModal) return;
            if (u.select.width > 2) {
              const minX = u.posToVal(u.select.left, "x");
              const maxX = u.posToVal(u.select.left + u.select.width, "x");
              state.zoomRange = [minX, maxX];
              $("btn-reset-zoom").classList.remove("hidden");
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
    hideTooltip();
  }

  function ensureObserver() {
    if (state.observer) return state.observer;
    const root = $("charts-container");
    state.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const slot = state.chartSlots.get(entry.target.dataset.metricKey);
          if (!slot) continue;
          slot.visible = entry.isIntersecting;
          if (slot.visible && slot.dirty) mountOrUpdateSlot(slot, false);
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
      xs.length <= 2 ? "p" : "l",
      state.resolvedTheme,
    ].join("|");

    slot.data = data;
    slot.meta = meta;
    updateCardLatest(slot);

    if (slot.plot && !forceRecreate && slot.seriesSig === sig) {
      slot.plot.setData(data, !state.zoomRange);
      if (state.zoomRange) {
        slot.plot.setScale("x", { min: state.zoomRange[0], max: state.zoomRange[1] });
      }
      applySpotlightToPlot(slot.plot, slot.meta, activeSpotlightRunId());
      slot.dirty = false;
      return;
    }

    if (slot.plot) {
      slot.plot.destroy();
      slot.plot = null;
    }
    const width = slot.host.clientWidth || 260;
    const opts = makeChartOptions(width, CHART_H, seriesCfg, slot, false);
    slot.plot = new uPlot(opts, data, slot.host);
    slot.seriesSig = sig;
    applySpotlightToPlot(slot.plot, slot.meta, activeSpotlightRunId());
    slot.dirty = false;
  }

  function syncAllCharts(forceRecreate = false) {
    const selected = Array.from(state.selectedRunIds);
    const container = $("charts-container");

    if (!selected.length) {
      teardownAllCharts();
      container.innerHTML = `<div class="empty"><strong>No runs selected</strong><p>Choose a run on the left to view metrics.</p></div>`;
      return;
    }
    if (!state.metricsData || !state.metricsData.keys.length) {
      teardownAllCharts();
      container.innerHTML = `<div class="empty"><strong>Waiting for metrics</strong><p>Curves appear automatically once the first step is logged.</p></div>`;
      return;
    }

    const filter = state.metricFilter.trim().toLowerCase();
    const filteredKeys = state.metricsData.keys.filter((k) =>
      !filter || k.toLowerCase().includes(filter)
    );
    if (!filteredKeys.length) {
      teardownAllCharts();
      container.innerHTML = `<div class="empty"><strong>No matching metrics</strong></div>`;
      return;
    }

    const nextLayoutSig = filteredKeys.join("\n");
    if (nextLayoutSig !== state.layoutSig) {
      rebuildChartLayout(filteredKeys);
    }

    for (const slot of state.chartSlots.values()) {
      slot.dirty = true;
      if (slot.visible) mountOrUpdateSlot(slot, forceRecreate);
    }

    if (state.modalChart && state.modalMetricKey) updateModalChart();
  }

  function rebuildChartLayout(filteredKeys) {
    teardownAllCharts();
    const container = $("charts-container");
    container.innerHTML = "";
    const obs = ensureObserver();

    const priority = ["train", "eval", "tracking", "reward", "energy", "perf", "curriculum"];
    const groups = new Map();
    for (const key of filteredKeys) {
      const idx = key.indexOf("/");
      const grp = idx > 0 ? key.slice(0, idx) : "metrics";
      if (!groups.has(grp)) groups.set(grp, []);
      groups.get(grp).push(key);
    }
    const sortedGroups = Array.from(groups.keys()).sort((a, b) => {
      const ia = priority.indexOf(a);
      const ib = priority.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });

    const formatGroupTitle = (name) =>
      name ? name.charAt(0).toUpperCase() + name.slice(1) : "Metrics";

    for (const grpName of sortedGroups) {
      const keys = groups.get(grpName);
      const sec = document.createElement("section");
      sec.className = "section" + (state.collapsedSections.has(grpName) ? " collapsed" : "");

      const head = document.createElement("div");
      head.className = "section-head";
      head.innerHTML = `<span class="section-chevron"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></span><h2 class="section-title">${escapeHtml(formatGroupTitle(grpName))}</h2>`;
      head.addEventListener("click", () => {
        if (state.collapsedSections.has(grpName)) {
          state.collapsedSections.delete(grpName);
          sec.classList.remove("collapsed");
          setTimeout(() => {
            for (const k of keys) {
              const s = state.chartSlots.get(k);
              if (s && s.visible && s.dirty) mountOrUpdateSlot(s, false);
            }
            resizeAllCharts();
          }, 220);
        } else {
          state.collapsedSections.add(grpName);
          sec.classList.add("collapsed");
        }
      });

      const bodyWrap = document.createElement("div");
      bodyWrap.className = "section-body";
      const bodyInner = document.createElement("div");
      bodyInner.className = "section-body-inner";
      const grid = document.createElement("div");
      grid.className = `grid cols-${state.cols}`;

      bodyInner.appendChild(grid);
      bodyWrap.appendChild(bodyInner);
      sec.appendChild(head);
      sec.appendChild(bodyWrap);
      container.appendChild(sec);

      for (const metricKey of keys) {
        const card = document.createElement("article");
        card.className = "card";
        card.dataset.metricKey = metricKey;

        const shortTitle = metricKey.includes("/") ? metricKey.slice(metricKey.indexOf("/") + 1) : metricKey;
        const chead = document.createElement("div");
        chead.className = "card-head";
        chead.innerHTML = `<span class="card-title" title="${escapeHtml(metricKey)}">${escapeHtml(shortTitle)}</span>`
          + `<div class="card-right"><span class="card-val"></span><button type="button" class="card-expand" title="Expand">⤢</button></div>`;
        chead.querySelector(".card-expand").addEventListener("click", () => openChartModal(metricKey));

        const valEl = chead.querySelector(".card-val");
        const host = document.createElement("div");
        host.className = "chart-host";
        host.addEventListener("dblclick", resetZoom);

        card.appendChild(chead);
        card.appendChild(host);
        grid.appendChild(card);

        const slot = {
          metricKey,
          card,
          host,
          valEl,
          plot: null,
          visible: false,
          dirty: true,
          hovered: false,
          seriesSig: "",
          meta: [],
          data: [[]],
        };
        host.addEventListener("mouseenter", () => { slot.hovered = true; });
        host.addEventListener("mouseleave", () => { slot.hovered = false; hideTooltip(); });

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
      if (w > 40) slot.plot.setSize({ width: w, height: CHART_H });
    }
  }

  function resetZoom() {
    state.zoomRange = null;
    $("btn-reset-zoom").classList.add("hidden");
    for (const slot of state.chartSlots.values()) {
      if (slot.plot) slot.plot.setData(slot.data, true);
    }
  }

  function openChartModal(metricKey) {
    const modal = $("chart-modal");
    const body = $("modal-chart-body");
    $("modal-chart-title").textContent = metricKey;
    body.innerHTML = "";
    modal.classList.remove("hidden");
    state.modalMetricKey = metricKey;

    const host = document.createElement("div");
    body.appendChild(host);

    const selected = Array.from(state.selectedRunIds);
    const seriesByRun = (state.metricsData && state.metricsData.series[metricKey]) || {};
    const { xs, aligned } = alignSeries(selected, seriesByRun);
    const { data, seriesCfg, meta } = buildUPlotData(xs, aligned);
    const ref = { meta, data, hovered: false };
    host.addEventListener("mouseenter", () => { ref.hovered = true; });
    host.addEventListener("mouseleave", () => { ref.hovered = false; hideTooltip(); });

    const opts = makeChartOptions(body.clientWidth - 40 || 940, 460, seriesCfg, ref, true);
    state.modalChart = { plot: new uPlot(opts, data, host), ref };
  }

  function updateModalChart() {
    if (!state.modalChart || !state.modalMetricKey || !state.metricsData) return;
    openChartModal(state.modalMetricKey);
  }

  function closeChartModal() {
    $("chart-modal").classList.add("hidden");
    hideTooltip();
    if (state.modalChart) {
      state.modalChart.plot.destroy();
      state.modalChart = null;
      state.modalMetricKey = null;
    }
  }

  function openRunDrawer(run) {
    state.drawerRunId = run.run_id;
    $("drawer-title").textContent = run.name;
    $("drawer-meta").innerHTML = `
      <div class="meta-item"><span>Run ID</span><strong>${escapeHtml(run.run_id)}</strong></div>
      <div class="meta-item"><span>State</span><strong>${escapeHtml(run.state)}</strong></div>
      <div class="meta-item"><span>Step</span><strong>${run.last_step ?? 0}</strong></div>
      <div class="meta-item"><span>Wall Time</span><strong>${formatDuration(run.last_wall_s)}</strong></div>
    `;
    $("drawer-config").textContent = JSON.stringify(run.config || {}, null, 2);
    $("run-drawer").classList.remove("hidden");
  }

  function closeRunDrawer() {
    $("run-drawer").classList.add("hidden");
    state.drawerRunId = null;
  }

  function renderRunsList() {
    const list = $("runs-list");
    if (!state.runs.length) {
      list.innerHTML = `<div class="empty"><p>No runs yet</p></div>`;
      return;
    }

    const activeId = activeSpotlightRunId();
    list.innerHTML = "";
    for (const run of state.runs) {
      const selected = state.selectedRunIds.has(run.run_id);
      const color = getRunColor(run.run_id);
      const isPinned = state.pinnedRunId === run.run_id;
      const row = document.createElement("div");
      row.dataset.runId = run.run_id;
      row.className = "run-row"
        + (selected ? " selected" : "")
        + (activeId && selected && run.run_id !== activeId ? " dimmed" : "")
        + (activeId && run.run_id === activeId ? " focused" : "");

      const live = run.state === "running" ? `<span class="live-dot" title="Running"></span>` : "";
      const stepStr = run.last_step != null ? `step ${run.last_step}` : "starting";
      const wallStr = formatDuration(run.last_wall_s);
      const focusBtn = selected
        ? `<button type="button" class="run-focus${isPinned ? " pinned" : ""}" style="${isPinned ? `color:${color}` : ""}" title="Spotlight run"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3" fill="currentColor"/></svg></button>`
        : "";

      row.innerHTML = `
        <button type="button" class="run-swatch" style="background:${color}" title="Change color"></button>
        <div class="run-info">
          <div class="run-name-line">
            <span class="run-name" title="${escapeHtml(run.name)}">${escapeHtml(run.name)}</span>
            ${live}
          </div>
          <div class="run-sub">${stepStr} · ${wallStr}</div>
        </div>
        <div class="run-actions">
          ${focusBtn}
          <button type="button" class="run-more" title="Details">⋯</button>
        </div>`;

      row.addEventListener("mouseenter", () => {
        if (!state.selectedRunIds.has(run.run_id)) return;
        state.hoveredRunId = run.run_id;
        applySpotlight();
      });
      row.addEventListener("mouseleave", () => {
        if (state.hoveredRunId === run.run_id) {
          state.hoveredRunId = null;
          applySpotlight();
        }
      });

      const pinEl = row.querySelector(".run-focus");
      if (pinEl) {
        pinEl.addEventListener("click", (e) => {
          e.stopPropagation();
          state.pinnedRunId = state.pinnedRunId === run.run_id ? null : run.run_id;
          applySpotlight();
        });
      }

      row.querySelector(".run-swatch").addEventListener("click", (e) => {
        e.stopPropagation();
        openColorPopover(run.run_id, e.currentTarget);
      });

      row.addEventListener("click", (e) => {
        if (e.target.closest(".run-more") || e.target.closest(".run-swatch") || e.target.closest(".run-focus")) return;
        if (state.selectedRunIds.has(run.run_id)) {
          state.selectedRunIds.delete(run.run_id);
          if (state.pinnedRunId === run.run_id) state.pinnedRunId = null;
          if (state.hoveredRunId === run.run_id) state.hoveredRunId = null;
        } else {
          state.selectedRunIds.add(run.run_id);
        }
        renderRunsList();
        syncChartsData(false).catch(console.error);
      });

      row.querySelector(".run-more").addEventListener("click", (e) => {
        e.stopPropagation();
        openRunDrawer(run);
      });

      list.appendChild(row);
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
        if (byRun[runId]) state.metricsData.series[key][runId] = byRun[runId];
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
      if (!hasUpdate) continue;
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

  async function loadAll(autoSelect = false, forceFull = false) {
    const projects = await apiFetch("/api/v1/projects");
    const sel = $("project-select");

    if (projects.length > 1) {
      sel.classList.remove("hidden");
      const prev = state.currentProject;
      sel.innerHTML = `<option value="">All projects</option>` + projects
        .map((p) => `<option value="${escapeHtml(p.project)}">${escapeHtml(p.project)}</option>`)
        .join("");
      if (prev && projects.some((p) => p.project === prev)) {
        sel.value = prev;
      } else if (autoSelect) {
        state.currentProject = projects[0].project;
        sel.value = state.currentProject;
      }
    } else {
      sel.classList.add("hidden");
      state.currentProject = projects.length === 1 ? projects[0].project : "";
    }

    const hadNoRuns = state.runs.length === 0;
    const q = state.currentProject ? `?project=${encodeURIComponent(state.currentProject)}` : "";
    const runs = await apiFetch(`/api/v1/runs${q}`);
    state.runs = runs;

    if ((autoSelect || hadNoRuns) && state.selectedRunIds.size === 0 && runs.length > 0) {
      for (const r of runs.slice(0, 6)) state.selectedRunIds.add(r.run_id);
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
    await syncChartsData(forceFull);
  }

  function bindEvents() {
    window.addEventListener("mousemove", (e) => {
      state.pointer.x = e.clientX;
      state.pointer.y = e.clientY;
    });

    mediaDark.addEventListener("change", () => {
      if (state.themePref === "system") applyThemePref("system");
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest("#color-popover") && !e.target.closest(".run-swatch")) {
        closeColorPopover();
      }
    });

    $("btn-settings").addEventListener("click", () => openSettings("appearance"));
    $("btn-close-settings").addEventListener("click", closeSettings);
    $("settings-modal").addEventListener("click", (e) => {
      if (e.target === $("settings-modal")) closeSettings();
    });

    document.querySelectorAll(".settings-nav-item").forEach((btn) => {
      btn.addEventListener("click", () => selectSettingsPane(btn.dataset.pane));
    });

    document.querySelectorAll("#theme-group .seg").forEach((btn) => {
      btn.addEventListener("click", () => applyThemePref(btn.dataset.themeOpt));
    });

    document.querySelectorAll("#xaxis-group .seg").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.xAxis = btn.dataset.xaxis;
        localStorage.setItem("sb_xaxis", state.xAxis);
        state.zoomRange = null;
        $("btn-reset-zoom").classList.add("hidden");
        syncSettingsControls();
        syncChartsData(true).catch(console.error);
      });
    });

    document.querySelectorAll("#cols-group .seg").forEach((btn) => {
      btn.addEventListener("click", () => applyCols(parseInt(btn.dataset.cols, 10)));
    });

    document.querySelectorAll("#refresh-group .seg").forEach((btn) => {
      btn.addEventListener("click", () => applyRefreshMs(parseInt(btn.dataset.refresh, 10)));
    });

    $("project-select").addEventListener("change", (e) => {
      state.currentProject = e.target.value;
      state.selectedRunIds.clear();
      resetMetricCache();
      loadAll(true, true).catch(console.error);
    });

    $("metric-search").addEventListener("input", (e) => {
      state.metricFilter = e.target.value;
      if (state.metricsData) syncAllCharts(false);
    });

    $("btn-reset-zoom").addEventListener("click", resetZoom);
    $("btn-close-modal").addEventListener("click", closeChartModal);
    $("chart-modal").addEventListener("click", (e) => {
      if (e.target === $("chart-modal")) closeChartModal();
    });

    $("btn-close-drawer").addEventListener("click", closeRunDrawer);
    $("run-drawer").addEventListener("click", (e) => {
      if (e.target === $("run-drawer")) closeRunDrawer();
    });

    $("btn-delete-run").addEventListener("click", async () => {
      const id = state.drawerRunId;
      if (!id || !confirm("Delete this run and all its metrics?")) return;
      try {
        await apiFetch(`/api/v1/runs/${encodeURIComponent(id)}`, { method: "DELETE" });
        state.selectedRunIds.delete(id);
        state.runSyncState.delete(id);
        closeRunDrawer();
        await loadAll(false, false);
      } catch (err) {
        if (err.message !== "Unauthorized") alert(err.message);
      }
    });

    window.addEventListener("resize", resizeAllCharts);
    window.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        openSettings("appearance");
      } else if (e.key === "Escape") {
        if (state.pinnedRunId) {
          state.pinnedRunId = null;
          applySpotlight();
        }
        closeColorPopover();
        closeSettings();
        closeChartModal();
        closeRunDrawer();
      }
    });
  }

  applyThemePref(state.themePref);
  bindEvents();
  syncSettingsControls();
  loadAll(true, true).catch(console.error);
  applyRefreshMs(state.refreshMs);
})();
