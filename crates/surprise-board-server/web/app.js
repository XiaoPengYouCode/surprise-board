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
  const REFRESH_COOLDOWN_MS = 3000;
  const VISIBILITY_REFRESH_MIN_MS = 10000;
  const PANE_TITLES = {
    appearance: "Appearance",
    charts: "Charts",
    sync: "Refresh",
  };

  function loadIdSet(key) {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "[]");
      return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : []);
    } catch {
      return new Set();
    }
  }

  function saveRunVisibility() {
    try {
      localStorage.setItem("sb_hidden_runs", JSON.stringify(Array.from(state.hiddenRunIds)));
      localStorage.setItem("sb_shown_runs", JSON.stringify(Array.from(state.shownRunIds)));
    } catch {}
  }

  const state = {
    token: localStorage.getItem("sb_token") || "",
    themePref: localStorage.getItem("sb_theme_pref") || "light",
    resolvedTheme: "light",
    currentProject: "",
    runs: [],
    selectedRunIds: new Set(),
    hiddenRunIds: loadIdSet("sb_hidden_runs"),
    shownRunIds: loadIdSet("sb_shown_runs"),
    xAxis: localStorage.getItem("sb_xaxis") || "step",
    cols: parseInt(localStorage.getItem("sb_cols") || "4", 10) || 4,
    refreshMs: (() => {
      const raw = localStorage.getItem("sb_refresh_ms");
      return raw === null ? 5000 : parseInt(raw, 10);
    })(),
    refreshTimer: null,
    refreshInFlight: false,
    lastRefreshAt: 0,
    lastManualRefreshAt: 0,
    cooldownTimer: null,
    toastTimer: null,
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
    detailsRun: null,
    menuRunId: null,
    colorMenuRunId: null,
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
      if (state.token) {
        state.token = "";
        localStorage.removeItem("sb_token");
        return apiFetch(path, options);
      }
      const errBody = await res.json().catch(() => null);
      if (errBody && typeof errBody.login_url === "string" && errBody.login_url) {
        window.location.href = errBody.login_url;
        throw new Error("Unauthorized");
      }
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

  function resetRefreshTimer() {
    if (state.refreshTimer) {
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
    }
    if (state.refreshMs > 0) {
      state.refreshTimer = setInterval(() => {
        if (!document.hidden) triggerRefresh(false);
      }, state.refreshMs);
    }
  }

  function applyRefreshMs(ms) {
    state.refreshMs = ms;
    localStorage.setItem("sb_refresh_ms", String(ms));
    resetRefreshTimer();
    syncSettingsControls();
  }

  const TOAST_ICONS = {
    info: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>`,
    warn: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`,
    error: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>`,
  };

  function showToast(message, variant = "info", durationMs = 2100) {
    const el = $("toast");
    if (!el) return;
    const kind = variant === "warn" || variant === "error" ? variant : "info";
    el.className = "toast" + (kind === "info" ? "" : ` ${kind}`);
    el.innerHTML = `<span class="toast-icon">${TOAST_ICONS[kind]}</span><span>${escapeHtml(message)}</span>`;
    void el.offsetWidth;
    el.classList.add("show");
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.classList.remove("show");
      state.toastTimer = null;
    }, durationMs);
  }

  async function triggerRefresh(manual = false) {
    const btn = $("btn-refresh");
    const now = Date.now();
    if (manual && state.lastManualRefreshAt > 0) {
      const elapsed = now - state.lastManualRefreshAt;
      if (elapsed < REFRESH_COOLDOWN_MS) {
        const rem = Math.max(1, Math.ceil((REFRESH_COOLDOWN_MS - elapsed) / 1000));
        if (btn) {
          btn.classList.remove("shake");
          void btn.offsetWidth;
          btn.classList.add("shake");
        }
        showToast(`Just refreshed · wait ${rem}s`, "warn", 1500);
        return;
      }
    }
    if (state.refreshInFlight) {
      if (manual) showToast("Refreshing…", "info", 1200);
      return;
    }
    state.refreshInFlight = true;
    if (manual) {
      state.lastManualRefreshAt = now;
      if (btn) {
        btn.classList.add("spinning", "cooldown");
        if (state.cooldownTimer) clearTimeout(state.cooldownTimer);
        state.cooldownTimer = setTimeout(() => {
          btn.classList.remove("cooldown");
          state.cooldownTimer = null;
        }, REFRESH_COOLDOWN_MS);
      }
    }
    try {
      await loadAll(false, false);
      state.lastRefreshAt = Date.now();
      resetRefreshTimer();
      if (manual) showToast("Up to date", "info", 1400);
    } catch (err) {
      if (manual && err && err.message !== "Unauthorized") {
        showToast(`Refresh failed: ${err.message}`, "warn", 2200);
      }
    } finally {
      state.refreshInFlight = false;
      if (btn) btn.classList.remove("spinning");
    }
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

  function openMobileSidebar() {
    $("sidebar").classList.add("open");
    $("sidebar-backdrop").classList.add("open");
  }

  function closeMobileSidebar() {
    $("sidebar").classList.remove("open");
    $("sidebar-backdrop").classList.remove("open");
  }

  function isMobileViewport() {
    return window.matchMedia("(max-width: 768px)").matches;
  }

  function openSettings(pane = "appearance") {
    closeMobileSidebar();
    $("settings-dialog").classList.remove("mobile-detail");
    selectSettingsPane(pane, false);
    syncSettingsControls();
    $("settings-modal").classList.remove("hidden");
  }

  function closeSettings() {
    $("settings-modal").classList.add("hidden");
    $("settings-dialog").classList.remove("mobile-detail");
  }

  function selectSettingsPane(pane, enterDetail = false) {
    document.querySelectorAll(".settings-nav-item").forEach((b) => {
      b.classList.toggle("active", b.dataset.pane === pane);
    });
    document.querySelectorAll(".settings-pane").forEach((p) => {
      p.classList.toggle("active", p.dataset.pane === pane);
    });
    $("settings-pane-title").textContent = PANE_TITLES[pane] || "Settings";
    if (enterDetail && isMobileViewport()) {
      $("settings-dialog").classList.add("mobile-detail");
    }
  }

  function fallbackColor(runId) {
    let h = 0;
    for (let i = 0; i < runId.length; i++) h = (h * 31 + runId.charCodeAt(i)) >>> 0;
    return PALETTE[h % PALETTE.length];
  }

  function getRunColor(runId) {
    const run = state.runs.find((r) => r.run_id === runId);
    return (run && run.color) || fallbackColor(runId);
  }

  function applyLocalRunColor(runId, color) {
    const run = state.runs.find((r) => r.run_id === runId);
    if (run) run.color = color;
    renderRunsList();
    if (state.metricsData) syncAllCharts(false);
    if (state.detailsRun && state.detailsRun.run_id === runId) {
      $("details-dot").style.background = color;
    }
  }

  async function persistRunColor(runId, color) {
    const run = state.runs.find((r) => r.run_id === runId);
    const prev = run ? run.color : null;
    applyLocalRunColor(runId, color);
    try {
      const updated = await apiFetch(`/api/v1/runs/${encodeURIComponent(runId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ color }),
      });
      if (run && updated && updated.color) {
        run.color = updated.color;
        run.updated_at = updated.updated_at;
      }
      renderRunsList();
      if (state.metricsData) syncAllCharts(false);
    } catch (err) {
      if (run) run.color = prev;
      renderRunsList();
      if (state.metricsData) syncAllCharts(false);
      if (err.message !== "Unauthorized") alert(err.message);
    }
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
      updateCardLatest(slot);
    }
    if (state.modalChart) {
      applySpotlightToPlot(state.modalChart.plot, state.modalChart.ref.meta, activeId);
    }
    document.querySelectorAll("#runs-list .run-row").forEach((row) => {
      const id = row.dataset.runId;
      const isSelected = state.selectedRunIds.has(id);
      row.classList.toggle("dimmed", Boolean(activeId && isSelected && id !== activeId));
      row.classList.toggle("focused", Boolean(activeId && id === activeId));
      row.classList.toggle("pinned", Boolean(state.pinnedRunId === id && isSelected));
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

  async function stopRunById(id) {
    if (!id) return;
    try {
      await apiFetch(`/api/v1/runs/${encodeURIComponent(id)}/heartbeat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "killed" }),
      });
      closeRunMenu();
      await loadAll(false, false);
      showToast("Marked as stopped", "info", 1600);
    } catch (err) {
      if (err.message !== "Unauthorized") alert(err.message);
    }
  }

  async function deleteRunById(id) {
    if (!id || !confirm("Delete this run and all its metrics?")) return;
    try {
      await apiFetch(`/api/v1/runs/${encodeURIComponent(id)}`, { method: "DELETE" });
      state.selectedRunIds.delete(id);
      state.runSyncState.delete(id);
      state.hiddenRunIds.delete(id);
      state.shownRunIds.delete(id);
      saveRunVisibility();
      if (state.pinnedRunId === id) state.pinnedRunId = null;
      if (state.hoveredRunId === id) state.hoveredRunId = null;
      if (state.detailsRun && state.detailsRun.run_id === id) closeRunDetails();
      closeRunMenu();
      syncAllCharts(false);
      await loadAll(false, false);
    } catch (err) {
      if (err.message !== "Unauthorized") alert(err.message);
    }
  }

  const COPY_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
  const CHECK_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;

  function toggleRunSelection(runId) {
    const wasSelected = state.selectedRunIds.has(runId);
    if (wasSelected) {
      state.selectedRunIds.delete(runId);
      state.hiddenRunIds.add(runId);
      state.shownRunIds.delete(runId);
      if (state.pinnedRunId === runId) state.pinnedRunId = null;
      if (state.hoveredRunId === runId) state.hoveredRunId = null;
    } else {
      state.selectedRunIds.add(runId);
      state.hiddenRunIds.delete(runId);
      state.shownRunIds.add(runId);
    }
    saveRunVisibility();
    renderRunsList();
    syncAllCharts(false);
    if (!wasSelected) {
      syncChartsData(false).catch(console.error);
    }
  }

  function buildColorGrid(runId, onDone) {
    const currentColor = getRunColor(runId);
    const cGrid = document.createElement("div");
    cGrid.className = "menu-colors-grid";

    for (const c of PALETTE) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "color-opt" + (c.toLowerCase() === currentColor.toLowerCase() ? " active" : "");
      btn.style.background = c;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        onDone();
        persistRunColor(runId, c);
      });
      cGrid.appendChild(btn);
    }

    const wrap = document.createElement("label");
    wrap.className = "color-custom-wrap";
    wrap.title = "Custom color";
    const inp = document.createElement("input");
    inp.type = "color";
    inp.value = currentColor;
    inp.addEventListener("input", (e) => applyLocalRunColor(runId, e.target.value));
    inp.addEventListener("change", (e) => {
      onDone();
      persistRunColor(runId, e.target.value);
    });
    wrap.appendChild(inp);
    cGrid.appendChild(wrap);
    return cGrid;
  }

  function openColorMenu(run, anchorEl) {
    const menu = $("color-menu");
    if (state.colorMenuRunId === run.run_id && !menu.classList.contains("hidden")) {
      closeColorMenu();
      return;
    }
    closeRunMenu();
    state.colorMenuRunId = run.run_id;
    menu.innerHTML = "";
    menu.appendChild(buildColorGrid(run.run_id, closeColorMenu));
    menu.classList.remove("hidden");

    const rect = anchorEl.getBoundingClientRect();
    const mRect = menu.getBoundingClientRect();
    let left = Math.min(rect.left, window.innerWidth - mRect.width - 12);
    let top = rect.bottom + 6;
    if (top + mRect.height > window.innerHeight - 12) {
      top = rect.top - mRect.height - 6;
    }
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;

    document.querySelectorAll("#runs-list .run-row").forEach((r) => {
      r.classList.toggle("color-open", r.dataset.runId === run.run_id);
    });
  }

  function closeColorMenu() {
    $("color-menu").classList.add("hidden");
    state.colorMenuRunId = null;
    document.querySelectorAll("#runs-list .run-row.color-open").forEach((r) => {
      r.classList.remove("color-open");
    });
  }

  function openRunMenu(run, anchorEl) {
    closeColorMenu();
    const menu = $("run-menu");
    if (state.menuRunId === run.run_id && !menu.classList.contains("hidden")) {
      closeRunMenu();
      return;
    }
    state.menuRunId = run.run_id;
    const isSelected = state.selectedRunIds.has(run.run_id);
    const isPinned = state.pinnedRunId === run.run_id;
    const canSpotlight = isSelected && state.selectedRunIds.size >= 2;
    const stepStr = run.last_step != null ? `step ${run.last_step}` : "starting";
    const wallStr = formatDuration(run.last_wall_s);

    menu.innerHTML = "";

    const meta = document.createElement("div");
    meta.className = "menu-meta";
    meta.innerHTML = `<span class="menu-meta-state ${escapeHtml(run.state)}">${escapeHtml(run.state)}</span><span>${stepStr} · ${wallStr}</span>`;
    menu.appendChild(meta);

    const sep0 = document.createElement("div");
    sep0.className = "menu-sep";
    menu.appendChild(sep0);

    const visBtn = document.createElement("button");
    visBtn.type = "button";
    visBtn.className = "menu-item";
    visBtn.innerHTML = `
      <span class="menu-item-left">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${isSelected ? `<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/>` : `<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>`}</svg>
        <span>${isSelected ? "Hide from charts" : "Show on charts"}</span>
      </span>`;
    visBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeRunMenu();
      toggleRunSelection(run.run_id);
    });
    menu.appendChild(visBtn);

    const spotBtn = document.createElement("button");
    spotBtn.type = "button";
    spotBtn.className = "menu-item";
    spotBtn.disabled = !canSpotlight;
    spotBtn.innerHTML = `
      <span class="menu-item-left">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3" fill="currentColor"/></svg>
        <span>${isPinned ? "Clear spotlight" : "Spotlight"}</span>
      </span>
      ${isPinned ? `<span class="menu-check">✓</span>` : ""}`;
    spotBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.pinnedRunId = isPinned ? null : run.run_id;
      applySpotlight();
      closeRunMenu();
    });
    menu.appendChild(spotBtn);

    const detailsBtn = document.createElement("button");
    detailsBtn.type = "button";
    detailsBtn.className = "menu-item";
    detailsBtn.innerHTML = `
      <span class="menu-item-left">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>
        <span>Details</span>
      </span>`;
    detailsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeRunMenu();
      openRunDetails(run);
    });
    menu.appendChild(detailsBtn);

    const sep1 = document.createElement("div");
    sep1.className = "menu-sep";
    menu.appendChild(sep1);

    const colorsBlock = document.createElement("div");
    colorsBlock.className = "menu-colors-block";
    const cLabel = document.createElement("div");
    cLabel.className = "menu-colors-label";
    cLabel.textContent = "Color";
    colorsBlock.appendChild(cLabel);
    colorsBlock.appendChild(buildColorGrid(run.run_id, closeRunMenu));
    menu.appendChild(colorsBlock);

    const sep2 = document.createElement("div");
    sep2.className = "menu-sep";
    menu.appendChild(sep2);

    if (run.state === "running") {
      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "menu-item";
      stopBtn.innerHTML = `
        <span class="menu-item-left">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor"/></svg>
          <span>Mark as stopped</span>
        </span>`;
      stopBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        stopRunById(run.run_id);
      });
      menu.appendChild(stopBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "menu-item danger";
    delBtn.innerHTML = `
      <span class="menu-item-left">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        <span>Delete</span>
      </span>`;
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteRunById(run.run_id);
    });
    menu.appendChild(delBtn);

    menu.classList.remove("hidden");
    const rect = anchorEl.getBoundingClientRect();
    const mRect = menu.getBoundingClientRect();
    let left;
    let top;
    if (isMobileViewport()) {
      left = Math.min(rect.left + 8, window.innerWidth - mRect.width - 12);
      top = rect.bottom + 6;
      if (top + mRect.height > window.innerHeight - 12) {
        top = rect.top - mRect.height - 6;
      }
    } else {
      left = Math.min(rect.right + 8, window.innerWidth - mRect.width - 12);
      top = Math.min(rect.top - 4, window.innerHeight - mRect.height - 12);
    }
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;

    document.querySelectorAll("#runs-list .run-row").forEach((r) => {
      r.classList.toggle("menu-open", r.dataset.runId === run.run_id);
    });
  }

  function closeRunMenu() {
    $("run-menu").classList.add("hidden");
    state.menuRunId = null;
    document.querySelectorAll("#runs-list .run-row.menu-open").forEach((r) => {
      r.classList.remove("menu-open");
    });
  }

  function updateCardLatest(slot) {
    if (!slot.valEl) return;
    if (!slot.meta.length) {
      slot.valEl.textContent = "";
      return;
    }
    if (slot.meta.length === 1) {
      const latest = lastValid(slot.data[slot.meta[0].seriesIdx] || []);
      slot.valEl.textContent = formatNum(latest);
      return;
    }
    const activeId = activeSpotlightRunId();
    const pick =
      (activeId && slot.meta.find((m) => m.runId === activeId)) ||
      slot.meta.find((m) => {
        const r = state.runs.find((run) => run.run_id === m.runId);
        return r && r.state === "running";
      }) ||
      slot.meta[0];
    const latest = lastValid(slot.data[pick.seriesIdx] || []);
    if (latest === null) {
      slot.valEl.textContent = "";
      return;
    }
    slot.valEl.innerHTML = `<span class="card-val-dot" style="background:${pick.color}"></span><span>${escapeHtml(formatNum(latest))}</span>`;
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
            if (state.zoomRange) return state.zoomRange;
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
          font: '11px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif',
          values: (_, ticks) => ticks.map(formatAxisX),
          size: 26,
        },
        {
          stroke: axisColor,
          grid: { stroke: gridColor, width: 1 },
          ticks: { show: false },
          font: '11px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif',
          values: (_, ticks) => ticks.map(formatNum),
          size: 52,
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
            if (u.select.width > 2) {
              const minX = u.posToVal(u.select.left, "x");
              const maxX = u.posToVal(u.select.left + u.select.width, "x");
              u.setSelect({ left: 0, width: 0, top: 0, height: 0 }, false);
              applyZoomRange(minX, maxX);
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
    attachTouchZoom(slot.plot, false);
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
      const hasPending = selected.some((id) => !state.runSyncState.has(id));
      container.innerHTML = hasPending
        ? `<div class="empty"><strong>Loading metrics…</strong></div>`
        : `<div class="empty"><strong>Waiting for metrics</strong><p>Curves appear automatically once the first step is logged.</p></div>`;
      return;
    }

    const availableKeys = state.metricsData.keys.filter((k) => {
      const byRun = state.metricsData.series[k];
      return byRun && selected.some((id) => byRun[id] && byRun[id].x && byRun[id].x.length > 0);
    });
    if (!availableKeys.length) {
      teardownAllCharts();
      const hasPending = selected.some((id) => !state.runSyncState.has(id));
      container.innerHTML = hasPending
        ? `<div class="empty"><strong>Loading metrics…</strong></div>`
        : `<div class="empty"><strong>Waiting for metrics</strong><p>Curves appear automatically once the first step is logged.</p></div>`;
      return;
    }

    const filter = state.metricFilter.trim().toLowerCase();
    const filteredKeys = availableKeys.filter((k) =>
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
          + `<div class="card-right"><span class="card-val"></span><button type="button" class="card-expand" aria-label="Expand" title="Expand"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg></button></div>`;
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

  function applyZoomRange(minX, maxX) {
    if (!Number.isFinite(minX) || !Number.isFinite(maxX) || maxX <= minX) return;
    state.zoomRange = [minX, maxX];
    $("btn-reset-zoom").classList.remove("hidden");
    const modalReset = $("btn-modal-reset-zoom");
    if (modalReset) modalReset.classList.remove("hidden");
    for (const entry of state.chartSlots.values()) {
      if (entry.plot) entry.plot.setScale("x", { min: minX, max: maxX });
    }
    if (state.modalChart && state.modalChart.plot) {
      state.modalChart.plot.setScale("x", { min: minX, max: maxX });
    }
  }

  function attachTouchZoom(u, isModal) {
    const over = u.over;
    if (!over) return;
    let pinch = null;
    let drag = null;
    let lastTapAt = 0;
    let lastTapX = 0;
    let lastTapY = 0;
    let selBox = null;
    if (isModal) {
      selBox = document.createElement("div");
      selBox.className = "touch-select-box hidden";
      over.appendChild(selBox);
    }

    const getDataBounds = () => {
      const xs = u.data && u.data[0];
      if (!xs || xs.length < 2) return null;
      return [xs[0], xs[xs.length - 1]];
    };

    over.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) {
        const bounds = getDataBounds();
        if (!bounds) return;
        e.preventDefault();
        drag = null;
        if (selBox) selBox.classList.add("hidden");
        hideTooltip();
        pinch = {
          t0: e.touches[0].clientX,
          t1: e.touches[1].clientX,
          min0: u.scales.x.min,
          max0: u.scales.x.max,
          dataMin: bounds[0],
          dataMax: bounds[1],
          rect: over.getBoundingClientRect(),
          lastRange: null,
        };
      } else if (e.touches.length === 1 && !pinch) {
        drag = {
          startX: e.touches[0].clientX,
          startY: e.touches[0].clientY,
          curX: e.touches[0].clientX,
          curY: e.touches[0].clientY,
          active: false,
          rect: over.getBoundingClientRect(),
        };
      }
    }, { passive: false });

    over.addEventListener("touchmove", (e) => {
      if (pinch && e.touches.length === 2) {
        e.preventDefault();
        const dist0 = Math.max(24, Math.abs(pinch.t1 - pinch.t0));
        const dist1 = Math.max(24, Math.abs(e.touches[1].clientX - e.touches[0].clientX));
        const mid0 = (pinch.t0 + pinch.t1) * 0.5;
        const mid1 = (e.touches[0].clientX + e.touches[1].clientX) * 0.5;
        const span0 = Math.max(1e-6, pinch.max0 - pinch.min0);
        const fullSpan = Math.max(1e-6, pinch.dataMax - pinch.dataMin);
        const nextSpan = Math.min(fullSpan, Math.max(fullSpan * 0.005, span0 * (dist0 / dist1)));
        const frac0 = (mid0 - pinch.rect.left) / Math.max(1, pinch.rect.width);
        const frac1 = (mid1 - pinch.rect.left) / Math.max(1, pinch.rect.width);
        const anchorVal = pinch.min0 + frac0 * span0;
        let nextMin = anchorVal - frac1 * nextSpan;
        let nextMax = nextMin + nextSpan;
        if (nextMin < pinch.dataMin) {
          nextMin = pinch.dataMin;
          nextMax = Math.min(pinch.dataMax, nextMin + nextSpan);
        }
        if (nextMax > pinch.dataMax) {
          nextMax = pinch.dataMax;
          nextMin = Math.max(pinch.dataMin, nextMax - nextSpan);
        }
        pinch.lastRange = [nextMin, nextMax];
        u.setScale("x", { min: nextMin, max: nextMax });
        return;
      }
      if (drag && e.touches.length === 1 && !pinch) {
        drag.curX = e.touches[0].clientX;
        drag.curY = e.touches[0].clientY;
        if (!isModal) return;
        const dx = drag.curX - drag.startX;
        const dy = drag.curY - drag.startY;
        if (!drag.active && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
          drag.active = true;
          hideTooltip();
        }
        if (drag.active) {
          e.preventDefault();
          const left = Math.max(0, Math.min(drag.startX, drag.curX) - drag.rect.left);
          const right = Math.min(drag.rect.width, Math.max(drag.startX, drag.curX) - drag.rect.left);
          if (selBox) {
            selBox.style.left = `${left}px`;
            selBox.style.width = `${Math.max(0, right - left)}px`;
            selBox.classList.remove("hidden");
          }
        }
      }
    }, { passive: false });

    const endTouch = (e) => {
      if (pinch && e.touches.length < 2) {
        const range = pinch.lastRange;
        const fullSpan = Math.max(1e-6, pinch.dataMax - pinch.dataMin);
        pinch = null;
        if (range) {
          if (range[1] - range[0] >= fullSpan * 0.995) {
            resetZoom();
          } else {
            applyZoomRange(range[0], range[1]);
          }
        }
        return;
      }
      if (drag && e.touches.length === 0) {
        const d = drag;
        drag = null;
        if (selBox) selBox.classList.add("hidden");
        if (isModal && d.active) {
          const left = Math.max(0, Math.min(d.startX, d.curX) - d.rect.left);
          const right = Math.min(d.rect.width, Math.max(d.startX, d.curX) - d.rect.left);
          if (right - left >= 14) {
            const minX = u.posToVal(left, "x");
            const maxX = u.posToVal(right, "x");
            applyZoomRange(minX, maxX);
          }
          return;
        }
        const moved = Math.hypot(d.curX - d.startX, d.curY - d.startY);
        if (moved < 18) {
          const now = Date.now();
          if (
            state.zoomRange &&
            now - lastTapAt < 300 &&
            Math.hypot(d.startX - lastTapX, d.startY - lastTapY) < 28
          ) {
            lastTapAt = 0;
            resetZoom();
          } else {
            lastTapAt = now;
            lastTapX = d.startX;
            lastTapY = d.startY;
          }
        }
      }
    };

    over.addEventListener("touchend", endTouch, { passive: true });
    over.addEventListener("touchcancel", endTouch, { passive: true });
  }

  function resetZoom() {
    state.zoomRange = null;
    $("btn-reset-zoom").classList.add("hidden");
    const modalReset = $("btn-modal-reset-zoom");
    if (modalReset) modalReset.classList.add("hidden");
    for (const slot of state.chartSlots.values()) {
      if (slot.plot) slot.plot.setData(slot.data, true);
    }
    if (state.modalChart && state.modalChart.plot) {
      state.modalChart.plot.setData(state.modalChart.ref.data, true);
    }
  }

  function openChartModal(metricKey) {
    const modal = $("chart-modal");
    const body = $("modal-chart-body");
    $("modal-chart-title").textContent = metricKey;
    const modalReset = $("btn-modal-reset-zoom");
    if (modalReset) modalReset.classList.toggle("hidden", !state.zoomRange);
    body.innerHTML = "";
    modal.classList.remove("hidden");
    state.modalMetricKey = metricKey;

    const host = document.createElement("div");
    host.className = "modal-chart-host";
    host.addEventListener("dblclick", resetZoom);
    body.appendChild(host);

    const selected = Array.from(state.selectedRunIds);
    const seriesByRun = (state.metricsData && state.metricsData.series[metricKey]) || {};
    const { xs, aligned } = alignSeries(selected, seriesByRun);
    const { data, seriesCfg, meta } = buildUPlotData(xs, aligned);
    const ref = { meta, data, hovered: false };
    host.addEventListener("mouseenter", () => { ref.hovered = true; });
    host.addEventListener("mouseleave", () => { ref.hovered = false; hideTooltip(); });

    const pad = isMobileViewport() ? 28 : 40;
    const modalH = isMobileViewport() ? 270 : 460;
    const opts = makeChartOptions(body.clientWidth - pad || 320, modalH, seriesCfg, ref, true);
    const plot = new uPlot(opts, data, host);
    attachTouchZoom(plot, true);
    state.modalChart = { plot, ref };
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

  function openRunDetails(run) {
    closeMobileSidebar();
    state.detailsRun = run;
    $("details-dot").style.background = getRunColor(run.run_id);
    $("details-title").textContent = run.name;
    const st = $("details-state");
    st.className = `details-state ${run.state}`;
    st.textContent = run.state;

    const envStr = run.last_env_steps ? formatNum(run.last_env_steps) : "0";
    $("details-meta").innerHTML = `
      <div class="meta-item"><span class="meta-label">Step</span><span class="meta-value">${run.last_step ?? 0}</span></div>
      <div class="meta-item"><span class="meta-label">Wall Time</span><span class="meta-value">${formatDuration(run.last_wall_s)}</span></div>
      <div class="meta-item"><span class="meta-label">Env Steps</span><span class="meta-value">${envStr}</span></div>
      <div class="meta-item"><span class="meta-label">Run ID</span><span class="meta-value id-val" title="${escapeHtml(run.run_id)}">${escapeHtml(run.run_id)}</span></div>
    `;

    $("btn-copy-config").innerHTML = COPY_ICON;
    $("details-config-json").textContent = JSON.stringify(run.config || {}, null, 2);
    $("run-modal").classList.remove("hidden");
  }

  function closeRunDetails() {
    $("run-modal").classList.add("hidden");
    state.detailsRun = null;
  }

  function buildRunRow(run, activeId) {
    const selected = state.selectedRunIds.has(run.run_id);
    const color = getRunColor(run.run_id);
    const isPinned = state.pinnedRunId === run.run_id && selected;
    const isRunning = run.state === "running";
    const row = document.createElement("div");
    row.dataset.runId = run.run_id;
    row.className = "run-row"
      + (selected ? " selected" : "")
      + (isRunning ? " running" : "")
      + (isPinned ? " pinned" : "")
      + (state.menuRunId === run.run_id ? " menu-open" : "")
      + (state.colorMenuRunId === run.run_id ? " color-open" : "")
      + (activeId && selected && run.run_id !== activeId ? " dimmed" : "")
      + (activeId && run.run_id === activeId ? " focused" : "");

    const indicator = isRunning
      ? `<svg class="run-ring" viewBox="0 0 16 16" style="color:${color}"><circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="2.1" opacity="0.22"/><circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-dasharray="24.5 11"/></svg>`
      : `<span class="run-swatch" style="background:${color};color:${color}"></span>`;

    row.innerHTML = `
      <button type="button" class="run-swatch-btn" aria-label="Change color" title="Change color">${indicator}</button>
      <span class="run-name" title="${escapeHtml(run.name)}">${escapeHtml(run.name)}</span>`;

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

    row.querySelector(".run-swatch-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      openColorMenu(run, e.currentTarget);
    });

    row.addEventListener("click", (e) => {
      if (e.target.closest(".run-swatch-btn")) return;
      e.stopPropagation();
      openRunMenu(run, row);
    });

    return row;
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
      list.appendChild(buildRunRow(run, activeId));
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
      for (const r of runs) {
        if (state.shownRunIds.has(r.run_id)) state.selectedRunIds.add(r.run_id);
      }
      for (const r of runs.slice(0, 6)) {
        if (!state.hiddenRunIds.has(r.run_id)) state.selectedRunIds.add(r.run_id);
      }
    } else {
      const valid = new Set(runs.map((r) => r.run_id));
      let pruned = false;
      for (const id of Array.from(state.selectedRunIds)) {
        if (!valid.has(id)) {
          state.selectedRunIds.delete(id);
          state.runSyncState.delete(id);
          pruned = true;
        }
      }
      if (pruned) syncAllCharts(false);
    }

    renderRunsList();
    await syncChartsData(forceFull);
    state.lastRefreshAt = Date.now();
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
      if (!e.target.closest("#run-menu") && !e.target.closest(".run-row")) {
        closeRunMenu();
      }
      if (!e.target.closest("#color-menu") && !e.target.closest(".run-swatch-btn")) {
        closeColorMenu();
      }
    });

    $("btn-mobile-sidebar").addEventListener("click", () => {
      if ($("sidebar").classList.contains("open")) {
        closeMobileSidebar();
      } else {
        openMobileSidebar();
      }
    });
    $("sidebar-backdrop").addEventListener("click", closeMobileSidebar);

    $("btn-settings").addEventListener("click", () => openSettings("appearance"));
    document.querySelectorAll(".settings-close").forEach((btn) => {
      btn.addEventListener("click", closeSettings);
    });
    $("btn-settings-back").addEventListener("click", () => {
      $("settings-dialog").classList.remove("mobile-detail");
    });
    $("settings-modal").addEventListener("click", (e) => {
      if (e.target === $("settings-modal")) closeSettings();
    });

    document.querySelectorAll(".settings-nav-item").forEach((btn) => {
      btn.addEventListener("click", () => selectSettingsPane(btn.dataset.pane, true));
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
    $("btn-modal-reset-zoom").addEventListener("click", resetZoom);
    $("btn-refresh").addEventListener("click", () => triggerRefresh(true));
    document.addEventListener("visibilitychange", () => {
      if (
        !document.hidden &&
        !state.refreshInFlight &&
        Date.now() - state.lastRefreshAt >= VISIBILITY_REFRESH_MIN_MS
      ) {
        triggerRefresh(false);
      }
    });
    $("btn-close-modal").addEventListener("click", closeChartModal);
    $("chart-modal").addEventListener("click", (e) => {
      if (e.target === $("chart-modal")) closeChartModal();
    });

    $("btn-close-details").addEventListener("click", closeRunDetails);
    $("run-modal").addEventListener("click", (e) => {
      if (e.target === $("run-modal")) closeRunDetails();
    });

    $("btn-copy-config").addEventListener("click", async () => {
      if (!state.detailsRun) return;
      try {
        await navigator.clipboard.writeText(JSON.stringify(state.detailsRun.config || {}, null, 2));
        $("btn-copy-config").innerHTML = CHECK_ICON;
        setTimeout(() => {
          if ($("btn-copy-config")) $("btn-copy-config").innerHTML = COPY_ICON;
        }, 1400);
      } catch {}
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
        closeRunMenu();
        closeColorMenu();
        closeMobileSidebar();
        closeSettings();
        closeChartModal();
        closeRunDetails();
      }
    });
  }

  applyThemePref(state.themePref);
  bindEvents();
  syncSettingsControls();
  loadAll(true, true).catch(console.error);
  applyRefreshMs(state.refreshMs);
})();
