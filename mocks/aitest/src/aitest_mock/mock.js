"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const DEFAULT_BATCH_ID = "BATCH-20261120-0089";
  const DEFAULT_PRODUCT = "ssd_9560";
  const TERMINAL_STAGES = new Set(["COMPLETED", "FAILED"]);
  const STORAGE_TOKEN = "aitest_mock_token";
  const STORAGE_CREATED = "aitest_mock_created_batches";

  const ROOT_CAUSE_LABELS = {
    TEST_ENV_ERROR: "测试环境问题",
    FW_DEFECT: "固件缺陷",
    SCRIPT_ISSUE: "脚本问题",
    HW_DEFECT: "硬件缺陷",
    OTHER: "其他",
  };
  const ROOT_CAUSE_TONES = {
    TEST_ENV_ERROR: "orange",
    FW_DEFECT: "red",
    SCRIPT_ISSUE: "purple",
    HW_DEFECT: "red",
    OTHER: "gray",
  };
  const FEEDBACK_LABELS = {
    VALID: "结论有效",
    INVALID: "结论无效",
    AWAITING_FEEDBACK: "等待反馈",
    FAILED: "分析失败",
    RUNNING: "分析中",
  };
  const QUEUE_LABELS = {
    PENDING: "排队中",
    CLEANING: "清洗中",
    READY: "待路由",
    AI_RUNNING: "AI 分析中",
    WAITING: "等待引用",
  };
  const HISTOGRAM_LABELS = ["0.0-0.3", "0.3-0.5", "0.5-0.7", "0.7-0.9", "0.9-1.0"];
  const STAGE_TEXT = {
    QUEUED: ["排队等待", "排队等待分析中..."],
    CLEANING: ["清洗切片中", "正在进行多源日志脱水、首错定位、三段切片与时间对齐..."],
    AI_CLASSIFYING: ["AI 分析中", "知因主引擎正在全局归类并定界..."],
    DEEP_PROBING: ["深度取证中", "正在检索源码并实查 SSD/CXL 状态..."],
    COMPLETED: ["已完成", "知因分析完成（可查看根因报告）"],
    FAILED: ["分析异常", "分析异常（支持发起重诊）"],
  };
  const STAGE_STEPS = [
    ["QUEUED", "排队"],
    ["CLEANING", "清洗切片"],
    ["AI_CLASSIFYING", "AI 归类"],
    ["DEEP_PROBING", "深度取证"],
    ["COMPLETED", "完成"],
  ];
  const TASK_STATUS = {
    PENDING: { label: "待分析", tone: "gray" },
    RUNNING: { label: "分析中", tone: "blue" },
    AWAITING: { label: "待反馈", tone: "orange" },
    DONE: { label: "已完成", tone: "green" },
    PARTIAL_FAILED: { label: "部分失败", tone: "red" },
  };
  const CASE_KIND = {
    PENDING: { label: "待分析", tone: "gray" },
    RUNNING: { label: "分析中", tone: "blue" },
    AWAITING: { label: "待反馈", tone: "orange" },
    DONE: { label: "已完成", tone: "green" },
    FAILED: { label: "分析异常", tone: "red" },
  };
  const ROUND_STATUS_PILL = {
    AWAITING_FEEDBACK: ["待反馈", "orange"],
    VALID: ["有效", "green"],
    INVALID: ["无效", "red"],
    FAILED: ["失败", "red"],
    ABANDONED: ["已放弃", "gray"],
    RUNNING: ["进行中", "blue"],
  };

  const state = {
    token: localStorage.getItem(STORAGE_TOKEN) || "mock-read-token",
    scenario: "",
    reviewer: "zhangsan",
    scenarioCases: [],
    defaultEnv: null,
    batches: new Map(),
    sessions: new Map(),
    caseSessions: new Map(),
    stageHints: new Map(),
    watched: new Set(),
    bootDone: false,
    bootPromise: null,
    view: "tasks",
    activeBatchId: null,
    taskSearch: "",
    taskStatus: "ALL",
    batchFilter: "ALL",
    batchSearch: "",
    selected: new Set(),
    dashboard: null,
    localStats: null,
    productSort: { key: null, dir: 1 },
    drawer: null,
    routeSeq: 0,
    ticking: false,
    tickCount: 0,
    indexBusy: false,
  };

  let dashboardCache = null;
  let localStatsCache = null;

  /* ---------------- helpers ---------------- */

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function pill(text, tone) {
    return el("span", "pill " + (tone || "gray"), text);
  }

  function toast(message, kind) {
    const root = $("toast-root");
    if (!root) return;
    const node = el("div", "toast" + (kind ? " " + kind : ""), message);
    root.appendChild(node);
    setTimeout(() => {
      node.style.opacity = "0";
      node.style.transition = "opacity .25s ease";
      setTimeout(() => node.remove(), 300);
    }, 2800);
  }

  function toastError(err, fallback) {
    let message = fallback || "操作失败";
    if (err) {
      const parts = [];
      if (err.code) parts.push(err.code);
      if (err.status) parts.push("HTTP " + err.status);
      if (err.message) parts.push(err.message);
      if (parts.length) message = message + "：" + parts.join(" · ");
    }
    toast(message, "err");
  }

  function num2(value) {
    return value === null || value === undefined || isNaN(value) ? "-" : Number(value).toFixed(2);
  }

  function pct(value) {
    return value === null || value === undefined ? "-" : Math.round(value * 100) + "%";
  }

  function fmtDuration(ms) {
    if (ms === null || ms === undefined || isNaN(ms) || ms < 0) return "-";
    const n = Math.round(ms);
    if (n < 1000) return n + "ms";
    const s = n / 1000;
    if (s < 60) return (s < 10 ? s.toFixed(1) : String(Math.round(s))) + "秒";
    const m = Math.floor(s / 60);
    const rs = Math.round(s - m * 60);
    if (m < 60) return m + "分" + (rs > 0 ? rs + "秒" : "");
    return Math.floor(m / 60) + "时" + (m % 60) + "分";
  }

  function fmtTime(value) {
    if (!value) return "-";
    const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
    if (isNaN(date.getTime())) return "-";
    const now = new Date();
    const hm = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
    if (date.toDateString() === now.toDateString()) return hm;
    return date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" }) + " " + hm;
  }

  function fmtFullTime(value) {
    if (!value) return "-";
    const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
    if (isNaN(date.getTime())) return "-";
    return date.toLocaleString("zh-CN", { hour12: false });
  }

  function shortCommit(commit) {
    if (!commit) return "-";
    return String(commit).slice(0, 10);
  }

  function truncate(text, size) {
    const value = text === null || text === undefined ? "" : String(text);
    if (value.length <= size) return value;
    return value.slice(0, size) + "…";
  }

  function errorFromResponse(response, body) {
    const error = new Error(
      body && typeof body === "object" && body.message
        ? body.message
        : typeof body === "string" && body
          ? body.slice(0, 300)
          : "HTTP " + response.status
    );
    error.status = response.status;
    if (body && typeof body === "object") {
      error.code = body.code;
      error.retryable = body.retryable;
    }
    return error;
  }

  async function api(path, options) {
    const opts = options || {};
    const headers = { "X-Aitest-Read-Token": state.token };
    if (opts.headers) Object.assign(headers, opts.headers);
    const isForm = opts.body instanceof FormData;
    if (opts.body && !isForm) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await fetch(path, {
        method: opts.method || "GET",
        headers,
        body: opts.body,
      });
    } catch (err) {
      const error = new Error("无法连接 mock 服务");
      error.cause = err;
      throw error;
    }
    const text = await response.text();
    let body = text;
    try {
      body = JSON.parse(text);
    } catch (e) {
      /* keep text */
    }
    if (!response.ok) throw errorFromResponse(response, body);
    return body;
  }

  async function mapLimit(items, limit, task) {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        await task(items[index]);
      }
    });
    await Promise.all(workers);
  }

  /* ---------------- batch model ---------------- */

  function allFailedIds() {
    return state.scenarioCases.filter((item) => item.status === "FAILED").map((item) => item.case_id);
  }

  function ensureBatch(batchId) {
    let batch = state.batches.get(batchId);
    if (!batch) {
      batch = {
        batch_id: batchId,
        product_id: DEFAULT_PRODUCT,
        trigger_user_id: "zhangsan",
        at: null,
        created_at: null,
        demo: false,
        created: false,
        failed: new Set(allFailedIds()),
        sessionIds: new Set(),
      };
      state.batches.set(batchId, batch);
    }
    if (!batch.failed || batch.failed.size === 0) batch.failed = new Set(allFailedIds());
    if (!batch.sessionIds) batch.sessionIds = new Set();
    return batch;
  }

  function loadCreatedRecords() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_CREATED) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch (e) {
      return [];
    }
  }

  function saveCreatedRecords(records) {
    try {
      localStorage.setItem(STORAGE_CREATED, JSON.stringify(records.slice(0, 8)));
    } catch (e) {
      /* ignore quota errors */
    }
  }

  function ensureDefaultBatch() {
    const batch = ensureBatch(DEFAULT_BATCH_ID);
    batch.demo = true;
    batch.product_id = DEFAULT_PRODUCT;
    return batch;
  }

  function applyStats(stats) {
    if (!stats) return;
    for (const hint of stats.sessions || []) {
      if (hint && hint.session_id) state.stageHints.set(hint.session_id, hint);
    }
    for (const delivery of stats.recent_deliveries || []) {
      if (!delivery || !delivery.batch_id) continue;
      const batch = ensureBatch(delivery.batch_id);
      if (delivery.at) batch.at = delivery.at;
      if (delivery.trigger_user_id) batch.trigger_user_id = delivery.trigger_user_id;
      batch.failed = new Set(allFailedIds());
      for (const sessionId of delivery.session_ids || []) {
        if (sessionId) batch.sessionIds.add(sessionId);
      }
    }
  }

  function applyCreatedBatches() {
    for (const record of loadCreatedRecords()) {
      if (!record || !record.batch_id) continue;
      const batch = ensureBatch(record.batch_id);
      batch.created = true;
      batch.created_at = record.created_at || batch.created_at;
    }
  }

  function storeStatus(status) {
    if (!status || !status.session_id) return;
    state.sessions.set(status.session_id, status);
    if (status.batch_id && status.case_id) {
      state.caseSessions.set(status.batch_id + "::" + status.case_id, status.session_id);
      const batch = state.batches.get(status.batch_id);
      if (batch) batch.sessionIds.add(status.session_id);
    }
    state.stageHints.set(status.session_id, {
      session_id: status.session_id,
      stage: status.stage,
    });
  }

  async function ensureStatuses(ids, options) {
    const opts = options || {};
    const unique = [];
    const seen = new Set();
    for (const id of ids || []) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (!opts.force && state.sessions.has(id)) continue;
      unique.push(id);
    }
    let changed = 0;
    await mapLimit(unique, 4, async (id) => {
      try {
        const status = await api(
          "/api/v1/aitest/aitrace/status/" + encodeURIComponent(id),
          { label: "会话状态" }
        );
        storeStatus(status);
        changed += 1;
      } catch (err) {
        if (err.status === 404) state.watched.delete(id);
      }
    });
    return changed;
  }

  function addWatched(ids) {
    for (const id of ids || []) {
      if (id) state.watched.add(id);
    }
  }

  function findSessionId(batchId, caseId) {
    const direct = state.caseSessions.get(batchId + "::" + caseId);
    if (direct) return direct;
    const batch = state.batches.get(batchId);
    if (!batch) return null;
    for (const sessionId of batch.sessionIds) {
      const status = state.sessions.get(sessionId);
      if (status && status.case_id === caseId) {
        state.caseSessions.set(batchId + "::" + caseId, sessionId);
        return sessionId;
      }
    }
    return null;
  }

  function latestRound(status) {
    if (!status || !Array.isArray(status.rounds) || status.rounds.length === 0) return null;
    return status.rounds[status.rounds.length - 1];
  }

  function caseState(batchId, caseId) {
    const sessionId = findSessionId(batchId, caseId);
    const status = sessionId ? state.sessions.get(sessionId) : null;
    if (!status) return { kind: "PENDING", sessionId: null, status: null };
    const round = latestRound(status);
    const roundStatus = round ? round.round_status : null;
    if (status.stage === "FAILED") {
      return { kind: "FAILED", sessionId, status, round };
    }
    if (!TERMINAL_STAGES.has(status.stage)) {
      return { kind: "RUNNING", sessionId, status, round };
    }
    if (roundStatus === "VALID" || roundStatus === "INVALID") {
      return { kind: "DONE", sessionId, status, round };
    }
    if (roundStatus === "FAILED" || roundStatus === "ABANDONED") {
      return { kind: "FAILED", sessionId, status, round };
    }
    return { kind: "AWAITING", sessionId, status, round };
  }

  function hintStage(sessionId) {
    const full = state.sessions.get(sessionId);
    if (full) return full.stage;
    const hint = state.stageHints.get(sessionId);
    return hint ? hint.stage : null;
  }

  function batchMetrics(batch) {
    const total = batch.failed ? batch.failed.size : 0;
    const metrics = { total, pending: 0, running: 0, awaiting: 0, done: 0, failed: 0, confidences: [] };
    let mapped = 0;
    for (const caseId of batch.failed) {
      const info = caseState(batch.batch_id, caseId);
      if (info.status) mapped += 1;
      metrics[info.kind === "FAILED" ? "failed" : info.kind.toLowerCase()] += 1;
      if (info.status && info.status.report) {
        const result = info.status.report.result || {};
        if (typeof result.confidence === "number") metrics.confidences.push(result.confidence);
      }
    }
    if (mapped === 0 && batch.sessionIds.size > 0) {
      let running = 0;
      let completed = 0;
      let failed = 0;
      for (const sessionId of batch.sessionIds) {
        const stage = hintStage(sessionId);
        if (!stage) running += 1;
        else if (!TERMINAL_STAGES.has(stage)) running += 1;
        else if (stage === "FAILED") failed += 1;
        else completed += 1;
      }
      if (running > 0) {
        metrics.running = Math.min(total, running);
        metrics.pending = Math.max(0, total - metrics.running);
      } else if (failed > 0) {
        metrics.failed = Math.min(total, failed);
        metrics.pending = Math.max(0, total - metrics.failed);
      } else if (completed > 0) {
        metrics.awaiting = Math.min(total, completed);
        metrics.pending = Math.max(0, total - metrics.awaiting);
      }
    }
    metrics.terminal = metrics.awaiting + metrics.done + metrics.failed;
    metrics.avgConfidence = metrics.confidences.length
      ? metrics.confidences.reduce((sum, value) => sum + value, 0) / metrics.confidences.length
      : null;
    return metrics;
  }

  function batchStatusOf(batch, metrics) {
    if (!batch.failed || batch.failed.size === 0) return "PENDING";
    if (metrics.running > 0) return "RUNNING";
    if (metrics.pending === metrics.total) return "PENDING";
    if (metrics.awaiting > 0) return "AWAITING";
    if (metrics.failed > 0) return "PARTIAL_FAILED";
    if (metrics.pending > 0) return "PENDING";
    return "DONE";
  }

  function sortedBatches() {
    const rows = Array.from(state.batches.values());
    rows.sort((a, b) => {
      if (a.demo !== b.demo) return a.demo ? -1 : 1;
      const ta = new Date(a.at || a.created_at || 0).getTime();
      const tb = new Date(b.at || b.created_at || 0).getTime();
      if (ta !== tb) return tb - ta;
      return a.batch_id.localeCompare(b.batch_id);
    });
    return rows;
  }

  function envTopologyFor(batch) {
    for (const sessionId of batch.sessionIds) {
      const status = state.sessions.get(sessionId);
      if (status && status.env_topology && status.env_topology.devices) return status.env_topology;
    }
    return state.defaultEnv ? state.defaultEnv.env_topology : null;
  }

  function gitContext() {
    return state.defaultEnv ? state.defaultEnv.git_context : null;
  }

  function deviceIndex(batch) {
    const topology = envTopologyFor(batch) || {};
    const index = new Map();
    for (const device of topology.devices || []) {
      index.set(device.device_id, device);
    }
    return index;
  }

  /* ---------------- tasks view ---------------- */

  function batchRow(batch) {
    const metrics = batchMetrics(batch);
    const statusKey = batchStatusOf(batch, metrics);
    const status = TASK_STATUS[statusKey];
    const tr = el("tr", "clickable");
    tr.addEventListener("click", () => {
      location.hash = "#/tasks/" + encodeURIComponent(batch.batch_id);
    });

    const idCell = el("td");
    idCell.appendChild(el("div", "cell-title mono", batch.batch_id));
    const git = gitContext();
    idCell.appendChild(
      el("div", "cell-sub", batch.demo ? "演示场景批次" : "commit " + shortCommit(git && git.commit_id))
    );
    tr.appendChild(idCell);

    const productCell = el("td");
    productCell.appendChild(el("span", "chip", batch.product_id || DEFAULT_PRODUCT));
    tr.appendChild(productCell);

    const failedCell = el("td");
    failedCell.appendChild(el("div", "cell-title", String(metrics.total)));
    failedCell.appendChild(
      el("div", "cell-sub", metrics.terminal + " 个已检视")
    );
    tr.appendChild(failedCell);

    const progressCell = el("td");
    const wrapper = el("div", "progress-cell");
    const percent = metrics.total ? Math.round((metrics.terminal / metrics.total) * 100) : 0;
    const bar = el("div", "progress" + (statusKey === "DONE" ? " done" : ""));
    const fill = el("span");
    fill.style.width = percent + "%";
    bar.appendChild(fill);
    wrapper.appendChild(bar);
    wrapper.appendChild(el("span", "pct", metrics.terminal + "/" + metrics.total));
    progressCell.appendChild(wrapper);
    tr.appendChild(progressCell);

    const stateCell = el("td");
    stateCell.appendChild(pill(status.label, status.tone));
    tr.appendChild(stateCell);

    const triggerCell = el("td");
    const trigger = el("div", "nowrap");
    trigger.appendChild(el("span", "cell-title", batch.trigger_user_id || "zhangsan"));
    triggerCell.appendChild(trigger);
    tr.appendChild(triggerCell);

    const timeCell = el("td", "nowrap");
    timeCell.textContent = batch.at
      ? fmtTime(batch.at)
      : batch.created_at
        ? "尚未推送"
        : "演示场景";
    tr.appendChild(timeCell);

    const opCell = el("td", "ta-right");
    const open = el("button", "btn link", "进入批次");
    open.type = "button";
    open.addEventListener("click", (event) => {
      event.stopPropagation();
      location.hash = "#/tasks/" + encodeURIComponent(batch.batch_id);
    });
    opCell.appendChild(open);
    tr.appendChild(opCell);
    return tr;
  }

  function renderTasks() {
    const tbody = $("batch-list");
    if (!tbody) return;
    clear(tbody);
    const empty = $("batch-list-empty");
    const table = $("batch-table");

    if (!state.bootDone) {
      table.hidden = false;
      empty.hidden = true;
      for (let i = 0; i < 3; i += 1) {
        const tr = el("tr");
        const td = el("td");
        td.colSpan = 8;
        const skeleton = el("div", "skeleton");
        skeleton.style.width = i === 1 ? "72%" : "88%";
        td.appendChild(skeleton);
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
      return;
    }

    const keyword = state.taskSearch.trim().toLowerCase();
    const rows = sortedBatches().filter((batch) => {
      const metrics = batchMetrics(batch);
      const statusKey = batchStatusOf(batch, metrics);
      if (state.taskStatus !== "ALL" && statusKey !== state.taskStatus) return false;
      if (!keyword) return true;
      return (
        batch.batch_id.toLowerCase().includes(keyword) ||
        String(batch.product_id || "").toLowerCase().includes(keyword) ||
        String(batch.trigger_user_id || "").toLowerCase().includes(keyword)
      );
    });

    if (rows.length === 0) {
      table.hidden = true;
      empty.hidden = false;
      return;
    }
    table.hidden = false;
    empty.hidden = true;
    for (const batch of rows) tbody.appendChild(batchRow(batch));
  }

  async function refreshIndex(options) {
    const opts = options || {};
    if (state.indexBusy) return;
    state.indexBusy = true;
    const button = $("refresh-batches-btn");
    const original = button ? button.textContent : "";
    if (button) {
      button.disabled = true;
      button.textContent = "刷新中…";
    }
    try {
      const stats = await api("/__mock/stats", { label: "批次列表" });
      applyStats(stats);
      const pendingIds = [];
      for (const batch of state.batches.values()) {
        for (const sessionId of batch.sessionIds) {
          if (!state.sessions.has(sessionId)) pendingIds.push(sessionId);
        }
      }
      const ids = pendingIds.slice(0, 40);
      addWatched(ids);
      renderTasks();
      if (ids.length > 0) {
        const changed = await ensureStatuses(ids);
        if (changed > 0) {
          if (state.view === "tasks") renderTasks();
          if (state.view === "batch") renderBatchDetail();
        }
      }
      if (opts.notify) toast("批次列表已刷新", "ok");
    } catch (err) {
      if (!opts.quiet) toastError(err, "刷新批次失败");
      if (!state.bootDone) {
        state.bootDone = true;
        renderTasks();
      }
    } finally {
      state.indexBusy = false;
      if (button) {
        button.disabled = false;
        button.textContent = original;
      }
    }
  }

  /* ---------------- batch detail ---------------- */

  function caseRow(item, batch, devices) {
    const info = caseState(batch.batch_id, item.case_id);
    const tr = el("tr");
    if (state.selected.has(item.case_id)) tr.classList.add("selected");

    const checkCell = el("td", "w-check");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = state.selected.has(item.case_id);
    checkbox.setAttribute("aria-label", "选择 " + item.case_id);
    checkbox.addEventListener("click", (event) => event.stopPropagation());
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) state.selected.add(item.case_id);
      else state.selected.delete(item.case_id);
      tr.classList.toggle("selected", checkbox.checked);
      updateSelectionUI();
    });
    checkCell.appendChild(checkbox);
    tr.appendChild(checkCell);

    tr.addEventListener("click", (event) => {
      if (event.target.closest("button, input, a")) return;
      if (state.selected.has(item.case_id)) state.selected.delete(item.case_id);
      else state.selected.add(item.case_id);
      tr.classList.toggle("selected", state.selected.has(item.case_id));
      checkbox.checked = state.selected.has(item.case_id);
      updateSelectionUI();
    });

    const caseCell = el("td");
    const caseTitle = el("div", "cell-title mono");
    caseTitle.appendChild(el("span", "", item.case_id));
    caseCell.appendChild(caseTitle);
    caseCell.appendChild(el("div", "cell-sub", info.status ? "已在知因建档" : "等待推送"));
    tr.appendChild(caseCell);

    const scriptCell = el("td");
    const script = el("div", "cell-mono cell-truncate", item.script_path || "-");
    script.title = item.script_path || "";
    scriptCell.appendChild(script);
    tr.appendChild(scriptCell);

    const timeCell = el("td", "nowrap");
    timeCell.appendChild(el("div", "", fmtTime(item.failed_at_utc)));
    timeCell.title = fmtFullTime(item.failed_at_utc);
    tr.appendChild(timeCell);

    const deviceCell = el("td");
    const binding = item.env_binding || {};
    const device = devices.get(binding.device_id);
    deviceCell.appendChild(el("div", "cell-mono", binding.device_id || "-"));
    deviceCell.appendChild(
      el("div", "cell-sub", device ? device.model + " · " + (device.slot || "-") : "未绑定设备")
    );
    tr.appendChild(deviceCell);

    const aiCell = el("td");
    const kind = CASE_KIND[info.kind];
    const aiPill = pill(kind.label, kind.tone);
    if (info.status && info.status.stage && STAGE_TEXT[info.status.stage]) {
      aiPill.title = STAGE_TEXT[info.status.stage][1];
    }
    aiCell.appendChild(aiPill);
    let aiSub = "未推送知因";
    if (info.status) {
      if (info.kind === "RUNNING") {
        const label = STAGE_TEXT[info.status.stage] ? STAGE_TEXT[info.status.stage][0] : info.status.stage;
        aiSub = info.status.progress != null ? label + " · " + info.status.progress + "%" : label;
        if (info.status.waiting_reason) aiSub = info.status.waiting_reason;
      } else if (info.kind === "AWAITING") {
        aiSub = "第 " + info.status.round_no + " 轮 · 等待人工确认";
      } else if (info.kind === "DONE") {
        aiSub = "第 " + info.status.round_no + " 轮 · " + (info.round ? FEEDBACK_LABELS[info.round.round_status] || "已反馈" : "已反馈");
      } else if (info.kind === "FAILED") {
        aiSub = truncate(info.status.message || "分析异常", 28);
      }
    }
    aiCell.appendChild(el("div", "cell-sub", aiSub));
    tr.appendChild(aiCell);

    const rootCell = el("td");
    const result = info.status && info.status.report ? info.status.report.result || {} : null;
    const rc = result ? result.root_cause || {} : null;
    if (rc && rc.category) {
      const cat = String(rc.category);
      rootCell.appendChild(pill(ROOT_CAUSE_LABELS[cat] || cat, ROOT_CAUSE_TONES[cat] || "gray"));
      if (rc.detail) {
        const detail = el("div", "cell-sub cell-truncate", truncate(rc.detail, 30));
        detail.title = rc.detail;
        rootCell.appendChild(detail);
      }
    } else {
      rootCell.appendChild(el("span", "muted", "-"));
    }
    tr.appendChild(rootCell);

    const confidenceCell = el("td");
    if (result && typeof result.confidence === "number") {
      const score = result.confidence;
      const line = el("div", "nowrap");
      line.appendChild(el("span", "cell-title", num2(score)));
      confidenceCell.appendChild(line);
      const bar = el("div", "bar " + (score >= 0.8 ? "green" : score >= 0.5 ? "orange" : "red"));
      const fill = el("span");
      fill.style.width = Math.max(2, Math.round(score * 100)) + "%";
      bar.appendChild(fill);
      bar.style.width = "72px";
      bar.style.marginTop = "4px";
      confidenceCell.appendChild(bar);
    } else {
      confidenceCell.appendChild(el("span", "muted", "-"));
    }
    tr.appendChild(confidenceCell);

    const feedbackCell = el("td");
    if (info.kind === "AWAITING") {
      feedbackCell.appendChild(pill("待反馈", "orange"));
    } else if (info.kind === "DONE" && info.round) {
      if (info.round.round_status === "VALID") feedbackCell.appendChild(pill("有效", "green"));
      else if (info.round.round_status === "INVALID") feedbackCell.appendChild(pill("无效", "red"));
      else feedbackCell.appendChild(pill("已反馈", "green"));
    } else {
      feedbackCell.appendChild(el("span", "muted", "-"));
    }
    tr.appendChild(feedbackCell);

    const opCell = el("td", "ta-right");
    const action = el("button", "btn link");
    action.type = "button";
    if (info.sessionId) {
      action.textContent = info.kind === "RUNNING" ? "查看进度" : "查看结论";
      action.addEventListener("click", (event) => {
        event.stopPropagation();
        openDrawer(batch.batch_id, item.case_id);
      });
    } else {
      action.textContent = "AI 检视";
      action.addEventListener("click", (event) => {
        event.stopPropagation();
        deliverCases(batch.batch_id, [item.case_id]);
      });
    }
    opCell.appendChild(action);
    tr.appendChild(opCell);
    return tr;
  }

  function updateSelectionUI() {
    const batch = state.batches.get(state.activeBatchId);
    if (!batch) return;
    const failedIds = Array.from(batch.failed || []);
    for (const id of Array.from(state.selected)) {
      if (!failedIds.includes(id)) state.selected.delete(id);
    }
    const selected = state.selected.size;
    const hint = $("selection-hint");
    if (hint) hint.textContent = selected > 0 ? "已选择 " + selected + " 个用例" : "未选择用例";
    const master = $("select-all");
    if (master) {
      master.checked = selected > 0 && selected === failedIds.length;
      master.indeterminate = selected > 0 && selected < failedIds.length;
    }
    const button = $("analyze-selected-btn");
    if (button) {
      const unanalysed = failedIds.filter((id) => !findSessionId(batch.batch_id, id)).length;
      const count = selected > 0 ? selected : unanalysed;
      button.disabled = count === 0;
      button.textContent = selected > 0 ? "AI 检视 (" + selected + ")" : unanalysed > 0 ? "检视未分析用例 (" + unanalysed + ")" : "全部已检视";
      button.title = selected > 0 ? "对选中的用例发起知因分析" : "对尚未建档的用例发起知因分析";
    }
  }

  function metaItem(label, value, mono) {
    const item = el("div", "meta-item");
    item.appendChild(el("div", "k", label));
    const v = el("div", "v" + (mono ? " mono" : ""), value === null || value === undefined || value === "" ? "-" : value);
    v.title = value === null || value === undefined ? "" : String(value);
    item.appendChild(v);
    return item;
  }

  function renderBatchMeta(batch) {
    const meta = $("batch-meta");
    clear(meta);
    const topology = envTopologyFor(batch) || {};
    const devices = topology.devices || [];
    const git = gitContext() || {};
    const primary = devices[0] || {};
    meta.appendChild(metaItem("批次号", batch.batch_id, true));
    meta.appendChild(metaItem("产品", batch.product_id || DEFAULT_PRODUCT));
    meta.appendChild(metaItem("触发人", batch.trigger_user_id || "zhangsan"));
    meta.appendChild(metaItem("硬件类型", primary.model ? "SSD · " + primary.model : "SSD"));
    meta.appendChild(metaItem("固件版本", primary.fw_version || "-"));
    meta.appendChild(metaItem("主机", topology.host_ip || "-", true));
    meta.appendChild(metaItem("Git 提交", shortCommit(git.commit_id), true));
    meta.appendChild(metaItem("交付时间", batch.at ? fmtFullTime(batch.at) : batch.created_at ? "尚未推送知因" : "演示场景"));

    const deviceRow = $("batch-devices");
    clear(deviceRow);
    for (const device of devices) {
      const card = el("div", "device-card");
      card.appendChild(el("div", "node", device.device_node || device.device_id || "-"));
      card.appendChild(
        el(
          "div",
          "desc",
          [device.model, device.pcie_bdf, "SN " + (device.sn || "-"), "FW " + (device.fw_version || "-"), device.slot]
            .filter(Boolean)
            .join(" · ")
        )
      );
      deviceRow.appendChild(card);
    }
  }

  function renderBatchKpis(batch) {
    const metrics = batchMetrics(batch);
    $("kpi-failed").textContent = String(metrics.total);
    $("kpi-running").textContent = String(metrics.running);
    $("kpi-awaiting").textContent = String(metrics.awaiting);
    $("kpi-done").textContent = String(metrics.done);
    $("kpi-confidence").textContent = metrics.avgConfidence === null ? "-" : num2(metrics.avgConfidence);
  }

  function renderBatchRows(batch) {
    const tbody = $("case-list");
    clear(tbody);
    const failed = state.scenarioCases.filter((item) => item.status === "FAILED");
    const devices = deviceIndex(batch);
    const keyword = state.batchSearch.trim().toLowerCase();
    const rows = failed.filter((item) => {
      const info = caseState(batch.batch_id, item.case_id);
      if (state.batchFilter !== "ALL" && info.kind !== state.batchFilter) return false;
      if (!keyword) return true;
      const device = item.env_binding ? item.env_binding.device_id || "" : "";
      return (
        item.case_id.toLowerCase().includes(keyword) ||
        String(item.script_path || "").toLowerCase().includes(keyword) ||
        device.toLowerCase().includes(keyword)
      );
    });

    const empty = $("case-empty");
    const table = $("case-table");
    if (rows.length === 0) {
      table.hidden = true;
      empty.hidden = false;
      return;
    }
    table.hidden = false;
    empty.hidden = true;
    for (const item of rows) tbody.appendChild(caseRow(item, batch, devices));
  }

  function renderBatchDetail() {
    const batch = state.batches.get(state.activeBatchId);
    if (!batch) return;
    const title = $("batch-title");
    const subtitle = $("batch-subtitle");
    const crumb = $("batch-crumb");
    if (title) title.textContent = batch.batch_id;
    if (crumb) crumb.textContent = batch.batch_id;
    if (subtitle) {
      subtitle.textContent =
        (batch.product_id || DEFAULT_PRODUCT) +
        " · " +
        (batch.trigger_user_id || "zhangsan") +
        " · " +
        (batch.demo ? "演示场景" : batch.created ? "新建演示批次" : "真实批次镜像");
    }
    renderBatchMeta(batch);
    renderBatchKpis(batch);
    renderBatchRows(batch);
    updateSelectionUI();
    const filter = $("batch-filter");
    if (filter) {
      for (const button of filter.querySelectorAll(".seg")) {
        button.classList.toggle("active", button.dataset.filter === state.batchFilter);
      }
    }
  }

  async function loadBatch(batchId, options) {
    const opts = options || {};
    const previous = state.activeBatchId;
    state.activeBatchId = batchId;
    if (previous !== batchId) {
      state.selected.clear();
      state.batchFilter = "ALL";
      state.batchSearch = "";
      const search = $("batch-search");
      if (search) search.value = "";
    }

    await state.bootPromise;
    ensureBatch(batchId);
    renderBatchDetail();

    if (!state.scenarioCases.length) {
      try {
        const data = await api("/api/v1/aitest/cases?batch_id=" + encodeURIComponent(DEFAULT_BATCH_ID));
        state.scenarioCases = data.cases || [];
      } catch (err) {
        toastError(err, "加载用例清单失败");
      }
    }

    if (!opts.skipStats) {
      try {
        const stats = await api("/__mock/stats");
        applyStats(stats);
      } catch (err) {
        /* 批次元数据可基于本地缓存继续展示 */
      }
    }
    ensureBatch(batchId);
    renderBatchDetail();

    const batch = state.batches.get(batchId);
    const ids = Array.from(batch.sessionIds);
    addWatched(ids);
    if (ids.length > 0) {
      await ensureStatuses(ids, { force: true });
      renderBatchDetail();
    }
  }

  async function deliverCases(batchId, caseIds) {
    if (!caseIds || caseIds.length === 0) {
      toast("请先选择需要检视的失败用例");
      return;
    }
    const button = $("analyze-selected-btn");
    const original = button ? button.textContent : "";
    if (button) {
      button.disabled = true;
      button.textContent = "提交中…";
    }
    try {
      const response = await api("/api/v1/aitest/deliver", {
        method: "POST",
        label: "AI 检视",
        body: JSON.stringify({ batch_id: batchId, failed_case_ids: caseIds }),
      });
      const sessions = response.sessions || [];
      const batch = ensureBatch(batchId);
      const freshIds = [];
      for (const session of sessions) {
        if (!session || !session.session_id) continue;
        batch.sessionIds.add(session.session_id);
        if (session.case_id) {
          state.caseSessions.set(batchId + "::" + session.case_id, session.session_id);
        }
        freshIds.push(session.session_id);
      }
      addWatched(freshIds);
      const accepted = sessions.filter((item) => item.status === "ACCEPTED").length;
      const existing = sessions.length - accepted;
      if (accepted > 0) {
        toast("已提交 " + accepted + " 个用例，知因开始分析" + (existing ? "（" + existing + " 个已在库）" : ""), "ok");
      } else if (sessions.length > 0) {
        toast("用例已在知因中建档，无需重复提交");
      }
      const rejected = response.rejected || [];
      if (rejected.length > 0) {
        toast("部分用例被拒绝：" + rejected.map((item) => item.case_code || item.code || item.case_id).join("、"), "err");
      }
      state.selected.clear();
      if (freshIds.length > 0) await ensureStatuses(freshIds);
      try {
        const stats = await api("/__mock/stats");
        applyStats(stats);
      } catch (e) {
        /* ignore */
      }
      renderBatchDetail();
    } catch (err) {
      toastError(err, "提交分析失败");
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = original;
      }
      updateSelectionUI();
    }
  }

  function handleAnalyzeClick() {
    const batch = state.batches.get(state.activeBatchId);
    if (!batch) return;
    const failedIds = Array.from(batch.failed || []);
    let targets = Array.from(state.selected);
    if (targets.length === 0) {
      targets = failedIds.filter((caseId) => !findSessionId(batch.batch_id, caseId));
    }
    if (targets.length === 0) {
      toast("所有失败用例均已有诊断会话，可直接查看结论");
      return;
    }
    deliverCases(batch.batch_id, targets);
  }

  /* ---------------- drawer ---------------- */

  function statusView(status) {
    if (!status) return { kind: "PENDING", label: "加载中", tone: "gray", round: null };
    const round = latestRound(status);
    const roundStatus = round ? round.round_status : null;
    if (status.stage === "FAILED") return { kind: "FAILED", label: "分析异常", tone: "red", round };
    if (!TERMINAL_STAGES.has(status.stage)) return { kind: "RUNNING", label: "分析中", tone: "blue", round };
    if (roundStatus === "VALID" || roundStatus === "INVALID") return { kind: "DONE", label: "已完成", tone: "green", round };
    if (roundStatus === "FAILED" || roundStatus === "ABANDONED") return { kind: "FAILED", label: "分析异常", tone: "red", round };
    return { kind: "AWAITING", label: "待反馈", tone: "orange", round };
  }

  function drawerStamp(status) {
    if (!status) return "empty";
    const round = latestRound(status);
    return [
      status.stage,
      status.round_no,
      status.progress,
      status.message,
      status.waiting_reason,
      status.grant_feedback,
      status.report ? status.report.report_id : "",
      round ? round.round_status : "",
    ].join("|");
  }

  function buildDrawerShell() {
    const root = $("drawer-root");
    clear(root);
    const mask = el("div", "drawer-mask");
    mask.addEventListener("click", closeDrawer);
    root.appendChild(mask);

    const drawer = el("div", "drawer");
    drawer.setAttribute("role", "dialog");
    drawer.setAttribute("aria-modal", "true");

    const head = el("div", "drawer-head");
    const headText = el("div");
    const title = el("h2", "mono");
    title.id = "drawer-title";
    const sub = el("div", "sub");
    sub.id = "drawer-sub";
    headText.appendChild(title);
    headText.appendChild(sub);
    head.appendChild(headText);
    const close = el("button", "drawer-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "关闭详情");
    close.addEventListener("click", closeDrawer);
    head.appendChild(close);
    drawer.appendChild(head);

    const tabs = el("div", "drawer-tabs");
    tabs.setAttribute("role", "tablist");
    const tabDefs = [
      ["report", "诊断结论"],
      ["evidence", "证据链"],
      ["confidence", "置信度"],
      ["history", "历史轮次"],
    ];
    for (const [key, label] of tabDefs) {
      const tab = el("button", "drawer-tab", label);
      tab.type = "button";
      tab.setAttribute("role", "tab");
      tab.dataset.tab = key;
      tab.addEventListener("click", () => {
        if (!state.drawer) return;
        state.drawer.tab = key;
        for (const other of tabs.querySelectorAll(".drawer-tab")) {
          other.classList.toggle("active", other === tab);
          other.setAttribute("aria-selected", other === tab ? "true" : "false");
        }
        renderDrawerBody();
      });
      tabs.appendChild(tab);
    }
    drawer.appendChild(tabs);

    const body = el("div", "drawer-body");
    body.id = "drawer-body";
    drawer.appendChild(body);

    const foot = el("div", "drawer-foot");
    const reviewerWrap = el("div", "nowrap");
    reviewerWrap.appendChild(el("span", "muted", "复核人 "));
    const reviewer = document.createElement("input");
    reviewer.className = "input";
    reviewer.id = "drawer-reviewer";
    reviewer.style.width = "92px";
    reviewer.value = state.reviewer;
    reviewer.addEventListener("change", () => {
      state.reviewer = reviewer.value.trim() || "zhangsan";
      reviewer.value = state.reviewer;
    });
    reviewerWrap.appendChild(reviewer);
    foot.appendChild(reviewerWrap);

    const feedbackWrap = el("div", "nowrap");
    feedbackWrap.id = "drawer-feedback";
    const validBtn = el("button", "btn success sm", "结论有效");
    validBtn.type = "button";
    validBtn.id = "drawer-valid-btn";
    validBtn.addEventListener("click", () => submitFeedback("VALID", null));
    const invalidBtn = el("button", "btn danger-ghost sm", "结论无效");
    invalidBtn.type = "button";
    invalidBtn.id = "drawer-invalid-btn";
    invalidBtn.addEventListener("click", openCorrectionModal);
    feedbackWrap.appendChild(validBtn);
    feedbackWrap.appendChild(invalidBtn);
    foot.appendChild(feedbackWrap);

    const note = el("span", "muted");
    note.id = "drawer-note";
    foot.appendChild(note);

    const spacer = el("div", "spacer");
    foot.appendChild(spacer);

    const hint = document.createElement("input");
    hint.className = "input";
    hint.id = "drawer-hint";
    hint.placeholder = "重诊提示（选填）";
    hint.style.width = "150px";
    foot.appendChild(hint);

    const rediagnoseBtn = el("button", "btn ghost sm", "发起重诊");
    rediagnoseBtn.type = "button";
    rediagnoseBtn.id = "drawer-rediagnose-btn";
    rediagnoseBtn.addEventListener("click", submitRediagnose);
    foot.appendChild(rediagnoseBtn);

    const attachBtn = el("button", "btn ghost sm", "补充日志");
    attachBtn.type = "button";
    attachBtn.id = "drawer-attach-btn";
    attachBtn.addEventListener("click", () => {
      const input = $("drawer-attach-file");
      if (input) input.click();
    });
    foot.appendChild(attachBtn);
    const file = document.createElement("input");
    file.type = "file";
    file.id = "drawer-attach-file";
    file.hidden = true;
    file.accept = ".txt,.log,.csv,.json,.png,.jpg,.jpeg,.pdf,image/png,image/jpeg,application/pdf";
    file.addEventListener("change", uploadAttachment);
    foot.appendChild(file);

    drawer.appendChild(foot);
    root.appendChild(drawer);
    root.dataset.session = state.drawer ? state.drawer.sessionId : "";
  }

  function openDrawer(batchId, caseId, options) {
    const opts = options || {};
    const sessionId = findSessionId(batchId, caseId);
    if (!sessionId) {
      toast("该用例尚未在知因建档，请先发起 AI 检视");
      return;
    }
    state.drawer = { batchId, caseId, sessionId, tab: "report", stamp: null, mounted: false };
    if (opts.updateHash !== false) {
      history.replaceState(
        null,
        "",
        "#/tasks/" + encodeURIComponent(batchId) + "?case=" + encodeURIComponent(caseId)
      );
    }
    renderDrawer();
    if (!state.sessions.has(sessionId)) {
      ensureStatuses([sessionId]).then(() => renderDrawer());
    }
  }

  function teardownDrawer() {
    state.drawer = null;
    const root = $("drawer-root");
    if (root) {
      clear(root);
      delete root.dataset.session;
    }
  }

  function closeDrawer() {
    const drawer = state.drawer;
    teardownDrawer();
    if (drawer) {
      history.replaceState(
        null,
        "",
        "#/tasks/" + encodeURIComponent(drawer.batchId)
      );
    }
  }

  function renderDrawer() {
    if (!state.drawer) return;
    const root = $("drawer-root");
    if (!root) return;
    if (root.dataset.session !== state.drawer.sessionId || !root.querySelector(".drawer")) {
      buildDrawerShell();
      state.drawer.mounted = true;
    }
    const status = state.sessions.get(state.drawer.sessionId);
    const view = statusView(status);
    const title = $("drawer-title");
    const sub = $("drawer-sub");
    if (title) title.textContent = state.drawer.caseId;
    if (sub) {
      const bits = [];
      if (status) {
        bits.push("会话 " + status.session_id);
        bits.push("第 " + status.round_no + " 轮");
        if (status.report && status.report.report_id) bits.push(status.report.report_id);
      } else {
        bits.push("会话 " + state.drawer.sessionId);
        bits.push("正在获取状态…");
      }
      sub.textContent = bits.join(" · ");
    }
    const head = root.querySelector(".drawer-head");
    let existingPill = head ? head.querySelector(".pill") : null;
    if (existingPill) existingPill.remove();
    if (head) {
      const wrap = head.firstChild;
      if (wrap) wrap.insertBefore(pill(view.label, view.tone), wrap.firstChild.nextSibling);
    }
    state.drawer.stamp = drawerStamp(status);
    for (const tab of root.querySelectorAll(".drawer-tab")) {
      tab.classList.toggle("active", tab.dataset.tab === state.drawer.tab);
      tab.setAttribute("aria-selected", tab.dataset.tab === state.drawer.tab ? "true" : "false");
    }
    renderDrawerBody();
    updateDrawerControls(status);
  }

  function drawerBodyReset() {
    const body = $("drawer-body");
    if (!body) return null;
    const scroll = body.scrollTop;
    clear(body);
    return { body, scroll };
  }

  function restoreScroll(ctx) {
    if (ctx && ctx.body) ctx.body.scrollTop = ctx.scroll;
  }

  function renderDrawerBody() {
    const ctx = drawerBodyReset();
    if (!ctx || !state.drawer) return;
    const status = state.sessions.get(state.drawer.sessionId);
    const body = ctx.body;
    if (!status) {
      body.appendChild(el("div", "skeleton"));
      body.appendChild(el("div", "skeleton"));
      body.appendChild(el("div", "skeleton"));
      return;
    }

    if (!TERMINAL_STAGES.has(status.stage)) {
      body.appendChild(runningCard(status));
      if (status.rounds && status.rounds.length > 0) {
        body.appendChild(roundsCard(status));
      }
      restoreScroll(ctx);
      return;
    }

    if (state.drawer.tab === "evidence") {
      body.appendChild(evidenceCard(status));
      const reference = referenceCard(status);
      if (reference) body.appendChild(reference);
      body.appendChild(logsCard(status));
      body.appendChild(stepsCard(status));
    } else if (state.drawer.tab === "confidence") {
      body.appendChild(confidenceCard(status));
    } else if (state.drawer.tab === "history") {
      body.appendChild(roundsCard(status));
      const citation = citationCard(status.citation);
      if (citation) body.appendChild(citation);
    } else {
      body.appendChild(reportCard(status));
      if (status.report) {
        const citation = citationCard(status.citation);
        if (citation) body.appendChild(citation);
      }
      body.appendChild(feedbackStateCard(status));
    }
    restoreScroll(ctx);
  }

  function sectionCard(title) {
    const card = el("div", "r-card");
    if (title) card.appendChild(el("div", "r-title", title));
    return card;
  }

  function kv(label, value, options) {
    const opts = options || {};
    const row = el("div", "kv" + (opts.full ? " full" : ""));
    row.appendChild(el("div", "k", label));
    const v = el("div", "v" + (opts.mono ? " mono" : ""));
    if (value === null || value === undefined || value === "") v.textContent = "-";
    else if (typeof value === "string") v.textContent = value;
    else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      v.textContent = value.join("\n");
    } else v.textContent = JSON.stringify(value, null, 2);
    row.appendChild(v);
    return row;
  }

  function runningCard(status) {
    const card = sectionCard();
    const titleRow = el("div", "r-title", "知因正在分析");
    card.appendChild(titleRow);
    const view = statusView(status);
    const top = el("div", "nowrap");
    top.style.marginBottom = "6px";
    top.appendChild(pill(view.label, view.tone));
    top.appendChild(el("span", "muted", "  当前阶段：" + (STAGE_TEXT[status.stage] ? STAGE_TEXT[status.stage][0] : status.stage)));
    card.appendChild(top);

    const stepper = el("div", "stepper");
    let currentIndex = STAGE_STEPS.findIndex((step) => step[0] === status.stage);
    if (currentIndex < 0) currentIndex = 0;
    STAGE_STEPS.forEach((step, index) => {
      const node = el("div", "step", step[1]);
      if (status.stage === "FAILED") {
        if (index <= currentIndex) node.classList.add("failed");
      } else if (index < currentIndex) node.classList.add("done");
      else if (index === currentIndex) node.classList.add("active");
      stepper.appendChild(node);
    });
    card.appendChild(stepper);

    if (status.progress != null) {
      const bar = el("div", "progress");
      const fill = el("span");
      fill.style.width = Math.min(100, Math.max(0, status.progress)) + "%";
      bar.appendChild(fill);
      card.appendChild(bar);
      const cap = el("div", "muted", "进度 " + status.progress + "%");
      cap.style.margin = "6px 0 10px";
      card.appendChild(cap);
    }

    if (status.message) card.appendChild(el("div", "kv v", status.message));
    if (status.waiting_reason) {
      const warn = el("div", "note-warn", "等待原因：" + status.waiting_reason);
      card.appendChild(warn);
    }

    const round = latestRound(status);
    if (round && round.started_at) {
      card.appendChild(
        el("div", "muted", "本轮已用时 " + fmtDuration(Date.now() - new Date(round.started_at).getTime()) + " · 完成后页面自动刷新")
      );
    }
    return card;
  }

  function reportResult(status) {
    return status.report && status.report.result ? status.report.result : {};
  }

  function reportCard(status) {
    const result = reportResult(status);
    const rc = result.root_cause || {};
    const confidence = result.confidence;
    const card = sectionCard("诊断结论");
    if (!status.report && status.stage === "FAILED") {
      const failed = el("div", "feedback-box");
      failed.appendChild(pill("本轮分析异常", "red"));
      failed.appendChild(
        el("div", "hint", status.message || "知因未能产出报告，可补充日志或提示后发起重诊。")
      );
      if (status.waiting_reason) failed.appendChild(el("div", "note-warn", "等待原因：" + status.waiting_reason));
      failed.appendChild(el("div", "muted", "重诊会追加新一轮，历史轮次全部保留。"));
      card.appendChild(failed);
      return card;
    }
    const hero = el("div", "confidence-hero");
    const category = rc.category ? String(rc.category) : null;
    if (category) {
      hero.appendChild(pill(ROOT_CAUSE_LABELS[category] || category, ROOT_CAUSE_TONES[category] || "gray"));
    } else {
      hero.appendChild(pill("未定根因", "gray"));
    }
    if (confidence != null) {
      hero.appendChild(el("span", "num", num2(confidence)));
      hero.appendChild(el("span", "cap", "置信度"));
    }
    card.appendChild(hero);

    const grid = el("div", "kv-grid");
    if (rc.detail) grid.appendChild(kv("根因详情", rc.detail, { full: true }));
    if (result.solution) grid.appendChild(kv("修复建议", result.solution, { full: true }));
    if (result.gap_note) grid.appendChild(kv("缺口说明", result.gap_note, { full: true }));
    grid.appendChild(kv("报告编号", status.report.report_id || "-", { mono: true }));
    grid.appendChild(kv("当前轮次", "第 " + status.round_no + " 轮"));
    const consistency = consistencyCheck(status);
    if (consistency) {
      const item = el("div", "kv full");
      item.appendChild(el("div", "k", "探针一致性核验"));
      const value = el("div", "v");
      value.appendChild(consistency);
      item.appendChild(value);
      grid.appendChild(item);
    }
    card.appendChild(grid);
    if (!status.report) {
      card.appendChild(el("div", "muted", "本轮未生成报告，请查看历史轮次或发起重诊。"));
    }
    return card;
  }

  function consistencyCheck(status) {
    const breakdown = status.report ? status.report.confidence_breakdown : null;
    if (!Array.isArray(breakdown)) return null;
    const item = breakdown.find((entry) => entry && entry.dimension === "consistency_check");
    if (!item || typeof item.score !== "number") return null;
    if (item.score >= 1) return pill("探针一致", "green");
    if (item.score < 0.5) return pill("探针冲突 · 建议人工复核", "red");
    return pill("未探针（中性 0.5）", "gray");
  }

  function evidenceCard(status) {
    const result = reportResult(status);
    const rc = result.root_cause || {};
    const card = sectionCard("根因证据链");
    const evidence = rc.evidence;
    if (!evidence || (Array.isArray(evidence) && evidence.length === 0)) {
      card.appendChild(el("div", "muted", "暂无结构化证据条目。"));
      return card;
    }
    const list = Array.isArray(evidence) ? evidence : [evidence];
    for (const item of list) {
      const box = el("div", "log-item");
      if (typeof item === "string") {
        box.appendChild(el("div", "path", item));
      } else if (item && typeof item === "object") {
        const title = item.title || item.summary || item.type || item.description || "证据";
        box.appendChild(el("div", "cell-title", String(title)));
        if (item.description && item.description !== title) {
          box.appendChild(el("div", "meta", String(item.description)));
        }
        const bits = [];
        for (const [key, value] of Object.entries(item)) {
          if (["title", "summary", "description", "type"].includes(key)) continue;
          if (value === null || value === undefined || value === "") continue;
          bits.push(key + ": " + (typeof value === "object" ? JSON.stringify(value) : String(value)));
        }
        if (bits.length > 0) box.appendChild(el("div", "meta", bits.join(" · ")));
      } else {
        box.appendChild(el("div", "path", String(item)));
      }
      card.appendChild(box);
    }
    return card;
  }

  function referenceCard(status) {
    const reference = reportResult(status).reference;
    if (!reference || typeof reference !== "object") return null;
    const card = sectionCard("知识参考命中");
    const chips = el("div", "chip-row");
    if (reference.hits != null) chips.appendChild(el("span", "chip", "命中 " + reference.hits + " 条参考"));
    if (reference.category) chips.appendChild(el("span", "chip", ROOT_CAUSE_LABELS[reference.category] || reference.category));
    if (reference.observing) chips.appendChild(el("span", "chip", "观察模式"));
    if (reference.stable_fingerprint) chips.appendChild(el("span", "chip mono", "指纹 " + String(reference.stable_fingerprint).slice(0, 16)));
    card.appendChild(chips);
    if (reference.correction) {
      card.appendChild(el("div", "muted", "历史修正：" + String(reference.correction)));
    }
    return card;
  }

  function logsCard(status) {
    const card = sectionCard("日志引用");
    const logs = status.referenced_logs || [];
    if (logs.length === 0) {
      card.appendChild(el("div", "muted", "暂无日志引用。"));
      return card;
    }
    for (const item of logs) {
      const box = el("div", "log-item");
      if (typeof item === "string") {
        box.appendChild(el("div", "path", item));
      } else if (item && typeof item === "object") {
        const path = item.path || item.file || item.log_path || item.name || JSON.stringify(item);
        box.appendChild(el("div", "path", String(path)));
        const bits = [];
        for (const [key, value] of Object.entries(item)) {
          if (["path", "file", "log_path", "name"].includes(key)) continue;
          if (value === null || value === undefined || value === "") continue;
          bits.push(key + ": " + (typeof value === "object" ? JSON.stringify(value) : String(value)));
        }
        if (bits.length > 0) box.appendChild(el("div", "meta", bits.join(" · ")));
      } else {
        box.appendChild(el("div", "path", String(item)));
      }
      card.appendChild(box);
    }
    return card;
  }

  function stepsCard(status) {
    const steps = status.process_steps || [];
    const card = sectionCard("处理步骤");
    if (steps.length === 0) {
      card.appendChild(el("div", "muted", "暂无处理步骤。"));
      return card;
    }
    const table = el("table", "simple-table");
    const thead = el("thead");
    const head = el("tr");
    for (const text of ["阶段", "说明", "耗时", "时间窗"]) head.appendChild(el("th", "", text));
    thead.appendChild(head);
    table.appendChild(thead);
    const tbody = el("tbody");
    for (const step of steps) {
      const row = el("tr");
      row.appendChild(el("td", "", (step.step || "-") + (step.title ? " · " + step.title : "")));
      row.appendChild(el("td", "", step.summary || "-"));
      const duration = el("td", "nowrap", fmtDuration(step.duration_ms));
      row.appendChild(duration);
      const fmt = (value) => (value ? fmtFullTime(value) : "-");
      row.appendChild(el("td", "nowrap", fmt(step.start) + " ~ " + fmt(step.end)));
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    card.appendChild(table);
    return card;
  }

  function confidenceCard(status) {
    const card = sectionCard("置信度分项（七维规则评分）");
    const result = reportResult(status);
    if (typeof result.confidence === "number") {
      const hero = el("div", "confidence-hero");
      hero.appendChild(el("span", "num", num2(result.confidence)));
      hero.appendChild(el("span", "cap", "综合置信度"));
      card.appendChild(hero);
      const consistency = consistencyCheck(status);
      if (consistency) {
        const line = el("div");
        line.appendChild(consistency);
        line.style.marginBottom = "10px";
        card.appendChild(line);
      }
    }
    const breakdown = status.report ? status.report.confidence_breakdown : null;
    if (!Array.isArray(breakdown) || breakdown.length === 0) {
      card.appendChild(el("div", "muted", "暂无置信度分项数据。"));
      return card;
    }
    for (const entry of breakdown) {
      if (!entry) continue;
      const score = typeof entry.score === "number" ? entry.score : null;
      const row = el("div", "bar-row");
      row.appendChild(el("div", "label", entry.label || entry.dimension || "-"));
      const bar = el("div", "bar " + (score == null ? "" : score >= 0.8 ? "green" : score >= 0.5 ? "orange" : "red"));
      const fill = el("span");
      fill.style.width = (score == null ? 0 : Math.max(2, Math.round(score * 100))) + "%";
      bar.appendChild(fill);
      row.appendChild(bar);
      row.appendChild(el("div", "score", num2(score) + (entry.weight != null ? " · " + Math.round(entry.weight * 100) + "%" : "")));
      card.appendChild(row);
      if (entry.note) {
        const note = el("div", "muted", entry.note);
        note.style.margin = "-4px 0 8px 160px";
        card.appendChild(note);
      }
    }
    return card;
  }

  function roundsCard(status) {
    const card = sectionCard("历史轮次（重诊追加，全保留）");
    const rounds = status.rounds || [];
    if (rounds.length === 0) {
      card.appendChild(el("div", "muted", "暂无轮次记录。"));
      return card;
    }
    const table = el("table", "simple-table");
    const thead = el("thead");
    const head = el("tr");
    for (const text of ["轮次", "阶段", "反馈状态", "耗时", "置信度", "报告编号"]) {
      head.appendChild(el("th", "", text));
    }
    thead.appendChild(head);
    table.appendChild(thead);
    const tbody = el("tbody");
    for (const round of rounds) {
      const row = el("tr");
      row.appendChild(el("td", "nowrap", "第 " + round.round_no + " 轮"));
      const stageCell = el("td");
      stageCell.appendChild(stagePill(round.stage));
      row.appendChild(stageCell);
      const statusCell = el("td");
      const mapping = ROUND_STATUS_PILL[round.round_status];
      statusCell.appendChild(pill(mapping ? mapping[0] : round.round_status || "-", mapping ? mapping[1] : "gray"));
      row.appendChild(statusCell);
      let duration = "-";
      if (round.started_at) {
        duration = round.finished_at
          ? fmtDuration(new Date(round.finished_at) - new Date(round.started_at))
          : "进行中";
      }
      row.appendChild(el("td", "nowrap", duration));
      row.appendChild(el("td", "mono", round.confidence == null ? "-" : String(round.confidence)));
      row.appendChild(el("td", "mono", round.report_id || "-"));
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    card.appendChild(table);
    return card;
  }

  function stagePill(stage) {
    const info = STAGE_TEXT[stage];
    let tone = "blue";
    if (stage === "COMPLETED") tone = "green";
    else if (stage === "FAILED") tone = "red";
    const node = pill(info ? info[0] : stage || "-", tone);
    if (info) node.title = info[1];
    return node;
  }

  function citationCard(citation) {
    if (!citation || !citation.citing_status || citation.citing_status === "NONE") return null;
    const stale = citation.citing_status === "CITING_STALE";
    const card = sectionCard("引用状态");
    const line = el("div");
    line.appendChild(pill(stale ? "CITING_STALE · 引用已失效" : "CITING · 引用生效", stale ? "red" : "green"));
    card.appendChild(line);
    const desc = el(
      "div",
      "muted",
      "引用同批案例 " +
        (citation.source_session || "-") +
        " 的结论（版本 " +
        (citation.cited_version == null ? "-" : citation.cited_version) +
        "）"
    );
    desc.style.marginTop = "6px";
    card.appendChild(desc);
    return card;
  }

  function feedbackStateCard(status) {
    const view = statusView(status);
    const card = sectionCard("人工反馈");
    const round = view.round;
    if (round && round.round_status === "VALID") {
      card.appendChild(pill("结论有效", "green"));
      card.appendChild(el("div", "muted", "复核人已确认该结论，可继续跟踪修复。"));
    } else if (round && round.round_status === "INVALID") {
      card.appendChild(pill("结论无效", "red"));
      card.appendChild(el("div", "muted", "如需修正结论，请补充证据后发起重诊。"));
    } else if (round && round.round_status === "AWAITING_FEEDBACK") {
      card.appendChild(pill("等待人工确认", "orange"));
      card.appendChild(el("div", "muted", "请在底部选择「结论有效」或「结论无效」。"));
    } else {
      card.appendChild(el("div", "muted", "本轮暂无可反馈结论。"));
    }
    return card;
  }

  function updateDrawerControls(status) {
    const validBtn = $("drawer-valid-btn");
    const invalidBtn = $("drawer-invalid-btn");
    const note = $("drawer-note");
    const rediagnose = $("drawer-rediagnose-btn");
    const hint = $("drawer-hint");
    const attach = $("drawer-attach-btn");
    if (!validBtn) return;
    const view = statusView(status);
    const round = view.round;
    const roundStatus = round ? round.round_status : null;
    const canFeedback = Boolean(status && status.grant_feedback && roundStatus === "AWAITING_FEEDBACK");
    validBtn.hidden = !canFeedback;
    invalidBtn.hidden = !canFeedback;
    const terminal = Boolean(status && TERMINAL_STAGES.has(status.stage));
    if (rediagnose) {
      rediagnose.disabled = !terminal;
      rediagnose.textContent = terminal ? "发起重诊" : "分析中…";
    }
    if (hint) hint.disabled = !terminal;
    if (attach) attach.disabled = !terminal;
    if (!note) return;
    if (!status) {
      note.textContent = "";
    } else if (roundStatus === "VALID") {
      note.textContent = "本轮已确认有效";
    } else if (roundStatus === "INVALID") {
      note.textContent = "本轮已标记无效";
    } else if (view.kind === "RUNNING") {
      note.textContent = "分析完成后可反馈";
    } else if (view.kind === "FAILED") {
      note.textContent = "分析异常，可补充日志后重诊";
    } else if (roundStatus === "FAILED" || roundStatus === "ABANDONED") {
      note.textContent = "本轮失败，可发起重诊";
    } else if (!status.report) {
      note.textContent = "暂无可反馈结论";
    } else {
      note.textContent = "";
    }
  }

  async function submitFeedback(action, correction) {
    const drawer = state.drawer;
    if (!drawer) return;
    const status = state.sessions.get(drawer.sessionId);
    if (!status) return;
    const reviewerInput = $("drawer-reviewer");
    const reviewer = (reviewerInput && reviewerInput.value.trim()) || state.reviewer || "zhangsan";
    const body = {
      session_id: status.session_id,
      batch_id: status.batch_id,
      case_id: status.case_id || "",
      reviewer,
      action,
    };
    if (correction) body.correction = correction;
    const validBtn = $("drawer-valid-btn");
    const invalidBtn = $("drawer-invalid-btn");
    if (validBtn) validBtn.disabled = true;
    if (invalidBtn) invalidBtn.disabled = true;
    try {
      const response = await api("/api/v1/aitest/aitrace/feedback", {
        method: "POST",
        label: "提交反馈",
        body: JSON.stringify(body),
      });
      toast(
        response.status === "applied"
          ? "反馈已生效（版本 " + response.version + "）"
          : "重复提交已幂等忽略（版本 " + response.version + "）",
        "ok"
      );
      closeModal();
      await ensureStatuses([status.session_id], { force: true });
      renderDrawer();
      renderBatchDetail();
      renderTasks();
      if (dashboardCache) refreshDashboard({ quiet: true });
      return true;
    } catch (err) {
      toastError(err, "提交反馈失败");
      return false;
    } finally {
      if (validBtn) validBtn.disabled = false;
      if (invalidBtn) invalidBtn.disabled = false;
    }
  }

  function openModal(builder) {
    const root = $("modal-root");
    clear(root);
    const mask = el("div", "modal-mask");
    mask.addEventListener("click", (event) => {
      if (event.target === mask) closeModal();
    });
    const modal = el("div", "modal");
    builder(modal);
    mask.appendChild(modal);
    root.appendChild(mask);
  }

  function closeModal() {
    const root = $("modal-root");
    if (root) clear(root);
  }

  function openCorrectionModal() {
    const drawer = state.drawer;
    if (!drawer) return;
    openModal((modal) => {
      modal.appendChild(el("h3", "", "标记结论无效"));
      modal.appendChild(el("div", "sub", "可提供正确根因分类与修正说明；选择分类时必须填写说明。"));
      const categoryLabel = el("label", "", "正确根因分类（选填）");
      categoryLabel.setAttribute("for", "correction-category");
      modal.appendChild(categoryLabel);
      const select = document.createElement("select");
      select.className = "input";
      select.id = "correction-category";
      const none = el("option", "", "不提供修正（仅标记无效）");
      none.value = "";
      select.appendChild(none);
      for (const [key, label] of Object.entries(ROOT_CAUSE_LABELS)) {
        const option = el("option", "", key + "（" + label + "）");
        option.value = key;
        select.appendChild(option);
      }
      modal.appendChild(select);
      const reasonLabel = el("label", "", "修正说明（选填）");
      reasonLabel.setAttribute("for", "correction-reason");
      modal.appendChild(reasonLabel);
      const reason = document.createElement("textarea");
      reason.className = "input";
      reason.id = "correction-reason";
      reason.placeholder = "例如：实际为固件断言失败，dmesg 中可见 ...";
      modal.appendChild(reason);
      const warn = el("div", "note-warn");
      warn.id = "correction-warn";
      modal.appendChild(warn);
      const actions = el("div", "modal-actions");
      const cancel = el("button", "btn ghost", "取消");
      cancel.type = "button";
      cancel.addEventListener("click", closeModal);
      const submit = el("button", "btn danger", "提交无效反馈");
      submit.type = "button";
      submit.addEventListener("click", async () => {
        const category = select.value;
        const text = reason.value.trim();
        if (category && !text) {
          warn.textContent = "选择修正分类时必须填写修正说明";
          return;
        }
        if (!category && text) {
          warn.textContent = "填写修正说明时请同时选择正确根因分类";
          return;
        }
        const correction = category ? { root_cause_category: category, reason: text } : null;
        submit.disabled = true;
        submit.textContent = "提交中…";
        const ok = await submitFeedback("INVALID", correction);
        if (!ok) {
          submit.disabled = false;
          submit.textContent = "提交无效反馈";
        }
      });
      actions.appendChild(cancel);
      actions.appendChild(submit);
      modal.appendChild(actions);
    });
  }

  async function submitRediagnose() {
    const drawer = state.drawer;
    if (!drawer) return;
    const status = state.sessions.get(drawer.sessionId);
    if (!status) return;
    const hintInput = $("drawer-hint");
    const hint = hintInput && hintInput.value.trim() ? hintInput.value.trim() : null;
    const reviewerInput = $("drawer-reviewer");
    const reviewer = (reviewerInput && reviewerInput.value.trim()) || state.reviewer || "zhangsan";
    const button = $("drawer-rediagnose-btn");
    if (button) {
      button.disabled = true;
      button.textContent = "提交中…";
    }
    try {
      const response = await api(
        "/api/v1/aitest/aitrace/sessions/" + encodeURIComponent(status.session_id) + "/rediagnose",
        {
          method: "POST",
          label: "发起重诊",
          body: JSON.stringify({ trigger_user_id: reviewer, hint }),
        }
      );
      toast("已发起重诊，追加第 " + response.round_no + " 轮", "ok");
      if (hintInput) hintInput.value = "";
      await ensureStatuses([status.session_id], { force: true });
      renderDrawer();
      renderBatchDetail();
    } catch (err) {
      toastError(err, "发起重诊失败");
    } finally {
      if (state.drawer) updateDrawerControls(state.sessions.get(state.drawer.sessionId));
    }
  }

  const UPLOAD_MIME = {
    log: "text/plain",
    txt: "text/plain",
    csv: "text/csv",
    json: "application/json",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    pdf: "application/pdf",
  };

  function withUploadMime(file) {
    const type = (file.type || "").toLowerCase();
    if (type && type !== "application/octet-stream") return file;
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    const mime = UPLOAD_MIME[ext];
    if (!mime) return file;
    return new File([file], file.name, { type: mime });
  }

  async function uploadAttachment() {
    const drawer = state.drawer;
    if (!drawer) return;
    const status = state.sessions.get(drawer.sessionId);
    if (!status) return;
    const input = $("drawer-attach-file");
    if (!input || !input.files || input.files.length === 0) return;
    const reviewerInput = $("drawer-reviewer");
    const reviewer = (reviewerInput && reviewerInput.value.trim()) || state.reviewer || "zhangsan";
    const form = new FormData();
    form.append("uploaded_by", reviewer);
    form.append("file", withUploadMime(input.files[0]));
    const attach = $("drawer-attach-btn");
    if (attach) {
      attach.disabled = true;
      attach.textContent = "上传中…";
    }
    try {
      const response = await api(
        "/api/v1/aitest/aitrace/sessions/" + encodeURIComponent(status.session_id) + "/attachments",
        { method: "POST", label: "上传附件", body: form }
      );
      toast(
        "附件已上传：" +
          String(response.path || "").split("/").pop() +
          "（" +
          response.size_bytes +
          " 字节），随下次重诊进入证据链",
        "ok"
      );
      input.value = "";
    } catch (err) {
      toastError(err, "上传附件失败");
    } finally {
      if (attach) {
        attach.disabled = false;
        attach.textContent = "补充日志";
      }
      if (state.drawer) updateDrawerControls(state.sessions.get(state.drawer.sessionId));
    }
  }

  /* ---------------- dashboard ---------------- */

  const PIE_COLORS = ["#2563eb", "#15803d", "#d97706", "#b91c1c", "#7c3aed", "#64748b"];
  const SVG_NS = "http://www.w3.org/2000/svg";

  function card(num, cap) {
    const node = el("div", "card");
    node.appendChild(el("div", "num", num === null || num === undefined ? "-" : num));
    node.appendChild(el("div", "cap", cap));
    return node;
  }

  function sectionTitle(panel, text) {
    panel.appendChild(el("div", "section-title", text));
  }

  function pieBlock(panel, title, entries) {
    const total = entries.reduce((sum, entry) => sum + entry[1], 0);
    const wrap = el("div", "pie-block");
    wrap.appendChild(el("div", "k", title));
    const body = el("div", "pie-body");
    const size = 150;
    const cx = size / 2;
    const cy = size / 2;
    const r = size / 2 - 7;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + size + " " + size);
    svg.setAttribute("class", "pie");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", title);
    const legend = el("div", "pie-legend");
    if (total <= 0) {
      const placeholder = document.createElementNS(SVG_NS, "circle");
      placeholder.setAttribute("cx", cx);
      placeholder.setAttribute("cy", cy);
      placeholder.setAttribute("r", r);
      placeholder.setAttribute("fill", "#e5e7eb");
      const tooltip = document.createElementNS(SVG_NS, "title");
      tooltip.textContent = "暂无数据";
      placeholder.appendChild(tooltip);
      svg.appendChild(placeholder);
    }
    let angle = -Math.PI / 2;
    entries.forEach((entry, index) => {
      const name = entry[0];
      const count = entry[1];
      const frac = total > 0 ? count / total : 0;
      const color = PIE_COLORS[index % PIE_COLORS.length];
      const tooltipText = name + "：" + count + "（" + Math.round(frac * 100) + "%）";
      if (count > 0) {
        if (frac >= 0.9999) {
          const circle = document.createElementNS(SVG_NS, "circle");
          circle.setAttribute("cx", cx);
          circle.setAttribute("cy", cy);
          circle.setAttribute("r", r);
          circle.setAttribute("fill", color);
          const tooltip = document.createElementNS(SVG_NS, "title");
          tooltip.textContent = tooltipText;
          circle.appendChild(tooltip);
          svg.appendChild(circle);
        } else {
          const sweep = frac * Math.PI * 2;
          const x1 = cx + r * Math.cos(angle);
          const y1 = cy + r * Math.sin(angle);
          angle += sweep;
          const x2 = cx + r * Math.cos(angle);
          const y2 = cy + r * Math.sin(angle);
          const path = document.createElementNS(SVG_NS, "path");
          path.setAttribute(
            "d",
            "M " +
              cx +
              " " +
              cy +
              " L " +
              x1.toFixed(2) +
              " " +
              y1.toFixed(2) +
              " A " +
              r +
              " " +
              r +
              " 0 " +
              (sweep > Math.PI ? 1 : 0) +
              " 1 " +
              x2.toFixed(2) +
              " " +
              y2.toFixed(2) +
              " Z"
          );
          path.setAttribute("fill", color);
          const tooltip = document.createElementNS(SVG_NS, "title");
          tooltip.textContent = tooltipText;
          path.appendChild(tooltip);
          svg.appendChild(path);
        }
      }
      const row = el("div", count > 0 ? "row" : "row empty");
      const swatch = el("span", "pie-swatch");
      swatch.style.background = color;
      row.appendChild(swatch);
      row.appendChild(el("span", "", name));
      row.appendChild(el("span", "cnt", count + "（" + Math.round(frac * 100) + "%）"));
      legend.appendChild(row);
    });
    body.appendChild(svg);
    body.appendChild(legend);
    wrap.appendChild(body);
    panel.appendChild(wrap);
  }

  const PRODUCT_COLUMNS = [
    ["product_id", "产品"],
    ["session_count", "诊断记录数"],
    ["round_count", "诊断次数"],
    ["valid", "有效"],
    ["invalid", "无效"],
    ["awaiting", "等待反馈"],
    ["failed", "分析失败"],
    ["running", "分析中"],
    ["valid_rate", "有效诊断率"],
  ];

  function renderByProduct(panel, rows) {
    if (rows.length === 0) {
      panel.appendChild(el("div", "muted", "（暂无诊断记录）"));
      return;
    }
    const sorted = rows.slice();
    if (state.productSort.key) {
      const key = state.productSort.key;
      sorted.sort((a, b) => {
        const va = a[key];
        const vb = b[key];
        if (typeof va === "string" || typeof vb === "string") {
          return String(va).localeCompare(String(vb)) * state.productSort.dir;
        }
        return ((va || 0) - (vb || 0)) * state.productSort.dir;
      });
    }
    const table = el("table", "simple-table");
    const thead = el("thead");
    const head = el("tr");
    for (const col of PRODUCT_COLUMNS) {
      const th = el(
        "th",
        "sortable",
        col[1] +
          (state.productSort.key === col[0] ? (state.productSort.dir === 1 ? " ▲" : " ▼") : "")
      );
      th.addEventListener("click", () => {
        if (state.productSort.key === col[0]) state.productSort.dir = -state.productSort.dir;
        else {
          state.productSort.key = col[0];
          state.productSort.dir = 1;
        }
        if (dashboardCache) renderDashboard(dashboardCache, localStatsCache);
      });
      head.appendChild(th);
    }
    head.appendChild(el("th", "ta-right", "操作"));
    thead.appendChild(head);
    table.appendChild(thead);
    const tbody = el("tbody");
    for (const product of sorted) {
      const row = el("tr");
      for (const col of PRODUCT_COLUMNS) {
        const value = product[col[0]];
        row.appendChild(
          el("td", col[0] === "product_id" ? "mono" : "", col[0] === "valid_rate" ? pct(value) : String(value == null ? "-" : value))
        );
      }
      const opCell = el("td", "ta-right");
      const button = el("button", "btn link", "查看该产品");
      button.type = "button";
      button.addEventListener("click", () => {
        const input = $("product-filter");
        if (input) input.value = product.product_id;
        refreshDashboard();
        const panel = $("stats-panel");
        if (panel) panel.scrollIntoView({ block: "start" });
      });
      opCell.appendChild(button);
      row.appendChild(opCell);
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    panel.appendChild(table);
  }

  function renderMonitorChips(panel, data) {
    const runtime = data.runtime || {};
    const chips = el("div", "chip-row");
    for (const key of Object.keys(QUEUE_LABELS)) {
      chips.appendChild(el("span", "chip", QUEUE_LABELS[key] + "：" + ((runtime.queue_counts || {})[key] || 0)));
    }
    const paused = runtime.paused_users || 0;
    chips.appendChild(el("span", "chip" + (paused > 0 ? " warn" : ""), "暂停用户：" + paused));
    const monitoring = data.monitoring || {};
    const audit = monitoring.audit || {};
    if (audit.verified === false) chips.appendChild(el("span", "chip bad", "审计校验：失败"));
    else chips.appendChild(el("span", "chip", "审计校验：" + (audit.verified === true ? "通过" : "-")));
    const watermark = monitoring.watermark || {};
    chips.appendChild(
      el(
        "span",
        "chip" + (watermark.level === "FORCE" ? " bad" : watermark.level === "WARN" ? " warn" : ""),
        "存储水位：" + (watermark.level || "-") + (watermark.fraction != null ? "（" + Math.round(watermark.fraction * 100) + "%）" : "")
      )
    );
    const workers = monitoring.workers || {};
    chips.appendChild(el("span", "chip", "AI 并发：" + (workers.ai_running || 0) + "/" + (workers.width_w || "-")));
    panel.appendChild(chips);
  }

  function renderDashboard(data, local) {
    const panel = $("stats-panel");
    if (!panel) return;
    clear(panel);
    const overview = data.overview || {};

    sectionTitle(panel, "① 效能总览");
    const overviewCards = el("div", "cards");
    overviewCards.appendChild(card(overview.session_count, "诊断总数"));
    overviewCards.appendChild(card(overview.round_count, "诊断次数"));
    overviewCards.appendChild(card(pct(overview.valid_rate), "有效诊断率"));
    panel.appendChild(overviewCards);
    const roundDist = overview.round_distribution || {};
    pieBlock(panel, "诊断次数分布", [
      ["1 轮", roundDist["1"] || 0],
      ["2 轮", roundDist["2"] || 0],
      ["3 轮+", roundDist["3+"] || 0],
    ]);
    const feedbackDist = overview.feedback_distribution || {};
    pieBlock(
      panel,
      "反馈状态分布",
      Object.keys(FEEDBACK_LABELS).map((key) => [FEEDBACK_LABELS[key] + "（" + key + "）", feedbackDist[key] || 0])
    );

    sectionTitle(panel, "② 按产品汇总");
    renderByProduct(panel, data.by_product || []);

    sectionTitle(panel, "③ 根因大盘");
    const rootDist = data.root_cause_distribution || {};
    pieBlock(
      panel,
      "根因分布",
      Object.keys(ROOT_CAUSE_LABELS).map((key) => [ROOT_CAUSE_LABELS[key] + "（" + key + "）", rootDist[key] || 0])
    );

    const knowledge = data.knowledge || {};
    sectionTitle(panel, "④ 有效率与知识资产");
    const assetCards = el("div", "cards");
    assetCards.appendChild(card(pct(overview.valid_rate), "有效诊断率"));
    assetCards.appendChild(card(knowledge.case_count, "案例库案例数"));
    assetCards.appendChild(card(pct(knowledge.hot_memory_hit_rate), "热记忆命中率"));
    panel.appendChild(assetCards);

    sectionTitle(panel, "⑤ 实时监控台");
    renderMonitorChips(panel, data);

    sectionTitle(panel, "⑥ 置信度质量");
    const confidenceCards = el("div", "cards");
    confidenceCards.appendChild(card(num2(knowledge.avg_confidence), "平均置信度"));
    confidenceCards.appendChild(card(pct(knowledge.low_confidence_ratio), "低置信占比（<0.5）"));
    panel.appendChild(confidenceCards);
    const histogram = data.confidence_histogram || {};
    pieBlock(panel, "置信度直方图", HISTOGRAM_LABELS.map((label) => [label, histogram[label] || 0]));

    sectionTitle(panel, "Mock 本地统计（投递 / 回调）");
    if (!local) {
      panel.appendChild(el("div", "muted", "（Mock 本地统计不可用）"));
      return;
    }
    const localCards = el("div", "cards");
    localCards.appendChild(card(local.delivery_count, "累计投递"));
    localCards.appendChild(card(local.session_count, "知因会话"));
    localCards.appendChild(card(local.completed_count, "已完成会话"));
    panel.appendChild(localCards);
    const events = local.event_distribution || {};
    const eventNames = Object.keys(events);
    if (eventNames.length > 0) {
      panel.appendChild(
        el("div", "muted", "回调事件：" + eventNames.map((name) => name + "×" + events[name]).join("，"))
      );
    }
    const recent = local.recent_deliveries || [];
    if (recent.length > 0) {
      panel.appendChild(el("div", "k", "最近投递"));
      const table = el("table", "simple-table");
      const thead = el("thead");
      const head = el("tr");
      for (const text of ["时间", "批次号", "触发用户", "失败用例", "会话"]) head.appendChild(el("th", "", text));
      thead.appendChild(head);
      table.appendChild(thead);
      const tbody = el("tbody");
      for (const delivery of recent) {
        const row = el("tr");
        row.appendChild(el("td", "nowrap", fmtFullTime(delivery.at)));
        const batchCell = el("td");
        const link = el("button", "btn link mono", delivery.batch_id || "-");
        link.type = "button";
        link.addEventListener("click", () => {
          location.hash = "#/tasks/" + encodeURIComponent(delivery.batch_id);
        });
        batchCell.appendChild(link);
        row.appendChild(batchCell);
        row.appendChild(el("td", "", delivery.trigger_user_id || "-"));
        row.appendChild(el("td", "mono", (delivery.failed_case_ids || []).join("、") || "-"));
        row.appendChild(el("td", "mono", (delivery.session_ids || []).join("、") || "-"));
        tbody.appendChild(row);
      }
      table.appendChild(tbody);
      panel.appendChild(table);
    }
  }

  async function refreshDashboard(options) {
    const opts = options || {};
    const panel = $("stats-panel");
    if (!panel) return;
    if (!opts.quiet && panel.childElementCount === 0) {
      clear(panel);
      panel.appendChild(el("div", "skeleton"));
      panel.appendChild(el("div", "skeleton"));
      panel.appendChild(el("div", "skeleton"));
    }
    const filter = $("product-filter");
    const productId = filter ? filter.value.trim() : "";
    const url =
      "/api/v1/aitest/aitrace/dashboard" +
      (productId ? "?product_id=" + encodeURIComponent(productId) : "");
    try {
      const results = await Promise.all([api(url, { label: "运营看板" }), api("/__mock/stats").catch(() => null)]);
      dashboardCache = results[0];
      localStatsCache = results[1];
      state.dashboard = results[0];
      state.localStats = results[1];
      renderDashboard(results[0], results[1]);
    } catch (err) {
      clear(panel);
      const errorCard = el("div", "card");
      errorCard.appendChild(el("div", "empty-title", "看板数据加载失败"));
      errorCard.appendChild(
        el(
          "div",
          "empty-sub",
          (err.code ? err.code + " · " : "") +
            (err.message || "未知错误") +
            "（请确认知因服务已启动）"
        )
      );
      const retry = el("button", "btn ghost sm", "重试");
      retry.type = "button";
      retry.style.marginTop = "10px";
      retry.addEventListener("click", () => refreshDashboard());
      errorCard.appendChild(retry);
      panel.appendChild(errorCard);
      if (!opts.quiet) toastError(err, "加载运营看板失败");
    }
  }

  /* ---------------- tools ---------------- */

  function renderMarkdown(container, text) {
    const lines = String(text || "").split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const linkMatch = trimmed.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+|\/[^)]+)\)$/);
      if (linkMatch) {
        const anchor = document.createElement("a");
        anchor.href = linkMatch[2];
        anchor.textContent = linkMatch[1];
        if (linkMatch[2].startsWith("http")) {
          anchor.target = "_blank";
          anchor.rel = "noopener noreferrer";
        }
        const row = el("div");
        row.appendChild(anchor);
        container.appendChild(row);
        continue;
      }
      if (trimmed.startsWith("### ")) {
        container.appendChild(el("div", "markdown-head", trimmed.slice(4)));
      } else if (trimmed.startsWith("- ")) {
        const row = el("div", "markdown-bullet");
        row.appendChild(el("span", "markdown-dot", "·"));
        row.appendChild(el("span", "", trimmed.slice(2)));
        container.appendChild(row);
      } else {
        container.appendChild(el("div", "markdown-line", trimmed));
      }
    }
  }

  function rawDetails(container, payload) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "原始数据";
    details.appendChild(summary);
    const pre = el("pre", "code-block");
    pre.textContent = JSON.stringify(payload, null, 2);
    details.appendChild(pre);
    container.appendChild(details);
  }

  async function loadCards() {
    const panel = $("cards-panel");
    if (!panel) return;
    panel.className = "scroll-panel muted";
    clear(panel);
    panel.appendChild(el("div", "skeleton"));
    try {
      const data = await api("/__mock/cards", { label: "通知卡片" });
      panel.className = "scroll-panel";
      clear(panel);
      const items = (data.items || []).slice().reverse();
      if (items.length === 0) {
        panel.className = "scroll-panel muted";
        panel.textContent = "（暂无通知卡片）";
        return;
      }
      for (const item of items) {
        const card = el("div", "callback-card");
        const head = el("div", "head");
        head.appendChild(pill("通知", "blue"));
        head.appendChild(el("div", "cell-title", (item.markdown && item.markdown.title) || "通知卡片"));
        if (Array.isArray(item.at && item.at.atMobiles) && item.at.atMobiles.length > 0) {
          head.appendChild(el("span", "chip", "@ " + item.at.atMobiles.join("、")));
        }
        card.appendChild(head);
        const body = el("div");
        renderMarkdown(body, item.markdown ? item.markdown.text : "");
        card.appendChild(body);
        rawDetails(card, item);
        panel.appendChild(card);
      }
    } catch (err) {
      panel.className = "scroll-panel muted";
      panel.textContent = "加载失败：" + (err.message || "未知错误");
    }
  }

  async function loadCallbacks() {
    const panel = $("callbacks-panel");
    if (!panel) return;
    panel.className = "scroll-panel muted";
    clear(panel);
    panel.appendChild(el("div", "skeleton"));
    try {
      const data = await api("/__mock/callbacks", { label: "回调记录" });
      panel.className = "scroll-panel";
      clear(panel);
      const items = (data.items || []).slice().reverse();
      if (items.length === 0) {
        panel.className = "scroll-panel muted";
        panel.textContent = "（暂无回调记录）";
        return;
      }
      for (const item of items) {
        const card = el("div", "callback-card");
        const head = el("div", "head");
        const event = item.event || "EVENT";
        head.appendChild(pill(event, event === "RESULT" ? "green" : event === "PROGRESS" ? "blue" : "gray"));
        if (item.stage) head.appendChild(el("span", "chip", String(item.stage)));
        if (item.session_id) head.appendChild(el("span", "cell-mono", String(item.session_id)));
        head.appendChild(el("span", "time", item.at ? fmtFullTime(item.at) : "seq " + (item.seq == null ? "-" : item.seq)));
        card.appendChild(head);
        rawDetails(card, item);
        panel.appendChild(card);
      }
    } catch (err) {
      panel.className = "scroll-panel muted";
      panel.textContent = "加载失败：" + (err.message || "未知错误");
    }
  }

  function loadTools() {
    const tokenInput = $("token-input");
    if (tokenInput) tokenInput.value = state.token;
    const scenario = $("scenario-select");
    if (scenario) scenario.value = state.scenario;
    loadCards();
    loadCallbacks();
  }

  /* ---------------- routing ---------------- */

  function parseRoute() {
    const raw = location.hash.replace(/^#/, "") || "/tasks";
    const [pathPart, queryPart] = raw.split("?");
    const parts = pathPart.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
    const params = new URLSearchParams(queryPart || "");
    if (parts[0] === "dashboard") return { view: "dashboard" };
    if (parts[0] === "tools") return { view: "tools" };
    if (parts[0] === "tasks" && parts[1]) return { view: "batch", batchId: parts[1], caseId: params.get("case") };
    return { view: "tasks" };
  }

  function syncNav(view) {
    const group = view === "batch" ? "tasks" : view;
    for (const link of document.querySelectorAll(".nav-item")) {
      link.classList.toggle("active", link.dataset.view === group);
    }
  }

  function showView(view, batchId) {
    const sections = {
      tasks: $("view-tasks"),
      batch: $("view-batch"),
      dashboard: $("view-dashboard"),
      tools: $("view-tools"),
    };
    for (const [name, section] of Object.entries(sections)) {
      if (section) section.hidden = name !== view;
    }
    syncNav(view);
    const crumb = $("crumb");
    if (crumb) {
      if (view === "batch") crumb.textContent = "测试任务 / " + (batchId || "");
      else if (view === "dashboard") crumb.textContent = "运营看板";
      else if (view === "tools") crumb.textContent = "演示工具";
      else crumb.textContent = "测试任务";
    }
    window.scrollTo({ top: 0 });
  }

  async function openCaseFromRoute(caseId) {
    const batchId = state.activeBatchId;
    if (!batchId || !caseId) return;
    let sessionId = findSessionId(batchId, caseId);
    if (!sessionId) {
      const batch = state.batches.get(batchId);
      if (batch && batch.sessionIds.size > 0) {
        await ensureStatuses(Array.from(batch.sessionIds));
        sessionId = findSessionId(batchId, caseId);
      }
    }
    if (sessionId) openDrawer(batchId, caseId, { updateHash: false });
    else toast("该用例尚未生成诊断会话");
  }

  async function handleRoute() {
    const route = parseRoute();
    const seq = ++state.routeSeq;
    if (route.view === "batch") {
      state.view = "batch";
      await state.bootPromise;
      if (seq !== state.routeSeq) return;
      if (state.activeBatchId !== route.batchId) {
        await loadBatch(route.batchId);
        if (seq !== state.routeSeq) return;
      }
      showView("batch", route.batchId);
      renderBatchDetail();
      if (route.caseId) {
        await openCaseFromRoute(route.caseId);
      } else {
        teardownDrawer();
      }
      return;
    }
    if (route.view === "dashboard") {
      state.view = "dashboard";
      teardownDrawer();
      showView("dashboard");
      if (dashboardCache) renderDashboard(dashboardCache, localStatsCache);
      refreshDashboard({ quiet: Boolean(dashboardCache) });
      return;
    }
    if (route.view === "tools") {
      state.view = "tools";
      teardownDrawer();
      showView("tools");
      loadTools();
      return;
    }
    state.view = "tasks";
    teardownDrawer();
    showView("tasks");
    renderTasks();
    if (state.bootDone) refreshIndex({ quiet: true });
  }

  /* ---------------- ticker ---------------- */

  async function tick() {
    if (document.hidden || state.ticking) return;
    state.ticking = true;
    state.tickCount += 1;
    try {
      const live = Array.from(state.watched).filter((sessionId) => {
        const status = state.sessions.get(sessionId);
        return !status || !TERMINAL_STAGES.has(status.stage);
      });
      const changed = live.length > 0 ? await ensureStatuses(live, { force: true }) : 0;
      if (changed > 0) {
        if (state.view === "tasks") renderTasks();
        if (state.view === "batch") renderBatchDetail();
        if (state.drawer) {
          const status = state.sessions.get(state.drawer.sessionId);
          const stamp = drawerStamp(status);
          if (stamp !== state.drawer.stamp) {
            state.drawer.stamp = stamp;
            renderDrawer();
          }
        }
      }
      if (state.view === "tasks" && state.tickCount % 3 === 0) {
        refreshIndex({ quiet: true });
      }
    } finally {
      state.ticking = false;
    }
  }

  /* ---------------- bootstrap ---------------- */

  async function loadBootstrap() {
    try {
      const [casesData, env, stats] = await Promise.all([
        api("/api/v1/aitest/cases?batch_id=" + encodeURIComponent(DEFAULT_BATCH_ID), { label: "用例清单" }),
        api("/api/v1/aitest/tasks/" + encodeURIComponent(DEFAULT_BATCH_ID), { label: "批次环境" }).catch(() => null),
        api("/__mock/stats", { label: "批次统计" }).catch(() => null),
      ]);
      state.scenarioCases = casesData.cases || [];
      state.defaultEnv = env;
      ensureDefaultBatch();
      for (const record of loadCreatedRecords()) {
        if (!record || !record.batch_id) continue;
        const batch = ensureBatch(record.batch_id);
        batch.created = true;
        batch.created_at = record.created_at || batch.created_at;
      }
      applyStats(stats);
      state.bootDone = true;
      renderTasks();

      const sessionIds = [];
      for (const batch of state.batches.values()) {
        for (const sessionId of batch.sessionIds) sessionIds.push(sessionId);
      }
      const limited = sessionIds.slice(0, 40);
      addWatched(limited);
      if (limited.length > 0) {
        const changed = await ensureStatuses(limited);
        if (changed > 0) {
          if (state.view === "tasks") renderTasks();
          if (state.view === "batch") renderBatchDetail();
        }
      }
    } catch (err) {
      state.bootDone = true;
      renderTasks();
      toastError(err, "初始化 mock 控制台失败（请检查读取令牌）");
    }
  }

  function bindEvents() {
    const refreshBatches = $("refresh-batches-btn");
    if (refreshBatches) refreshBatches.addEventListener("click", () => refreshIndex({ notify: true }));

    const newBatch = $("new-batch-btn");
    if (newBatch) {
      newBatch.addEventListener("click", () => {
        const now = new Date();
        const stamp =
          String(now.getFullYear()) +
          String(now.getMonth() + 1).padStart(2, "0") +
          String(now.getDate()).padStart(2, "0");
        const suffix = String(Math.floor(1000 + Math.random() * 9000));
        const batchId = "BATCH-" + stamp + "-" + suffix;
        const records = loadCreatedRecords();
        records.unshift({ batch_id: batchId, created_at: now.toISOString() });
        saveCreatedRecords(records);
        const batch = ensureBatch(batchId);
        batch.created = true;
        batch.created_at = now.toISOString();
        batch.failed = new Set(allFailedIds());
        toast("已创建演示批次 " + batchId, "ok");
        location.hash = "#/tasks/" + encodeURIComponent(batchId);
      });
    }

    const search = $("tasks-search");
    if (search) {
      search.addEventListener("input", () => {
        state.taskSearch = search.value;
        renderTasks();
      });
    }
    const status = $("tasks-status");
    if (status) {
      status.addEventListener("change", () => {
        state.taskStatus = status.value;
        renderTasks();
      });
    }

    const batchIdInput = $("batch-id-input");
    const enterBatch = () => {
      const value = batchIdInput ? batchIdInput.value.trim() : "";
      if (!value) {
        toast("请输入批次号");
        return;
      }
      location.hash = "#/tasks/" + encodeURIComponent(value);
    };
    const enterBtn = $("enter-batch-btn");
    if (enterBtn) enterBtn.addEventListener("click", enterBatch);
    if (batchIdInput) {
      batchIdInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") enterBatch();
      });
    }

    const refreshBatch = $("refresh-batch-btn");
    if (refreshBatch) {
      refreshBatch.addEventListener("click", async () => {
        if (!state.activeBatchId) return;
        refreshBatch.disabled = true;
        refreshBatch.textContent = "刷新中…";
        try {
          await loadBatch(state.activeBatchId, { skipStats: false });
          toast("批次状态已刷新", "ok");
        } finally {
          refreshBatch.disabled = false;
          refreshBatch.textContent = "刷新";
        }
      });
    }

    const analyze = $("analyze-selected-btn");
    if (analyze) analyze.addEventListener("click", handleAnalyzeClick);

    const filter = $("batch-filter");
    if (filter) {
      filter.addEventListener("click", (event) => {
        const button = event.target.closest(".seg");
        if (!button) return;
        state.batchFilter = button.dataset.filter;
        for (const item of filter.querySelectorAll(".seg")) {
          item.classList.toggle("active", item === button);
        }
        renderBatchRows(state.batches.get(state.activeBatchId));
      });
    }

    const batchSearch = $("batch-search");
    if (batchSearch) {
      batchSearch.addEventListener("input", () => {
        state.batchSearch = batchSearch.value;
        renderBatchRows(state.batches.get(state.activeBatchId));
      });
    }

    const selectAll = $("select-all");
    if (selectAll) {
      selectAll.addEventListener("change", () => {
        const batch = state.batches.get(state.activeBatchId);
        if (!batch) return;
        state.selected.clear();
        if (selectAll.checked) {
          for (const caseId of batch.failed) state.selected.add(caseId);
        }
        renderBatchRows(batch);
        updateSelectionUI();
      });
    }

    const refreshStats = $("refresh-stats-btn");
    if (refreshStats) refreshStats.addEventListener("click", () => refreshDashboard());
    const productFilter = $("product-filter");
    if (productFilter) {
      productFilter.addEventListener("keydown", (event) => {
        if (event.key === "Enter") refreshDashboard();
      });
    }

    const saveToken = $("save-token-btn");
    if (saveToken) {
      saveToken.addEventListener("click", async () => {
        const input = $("token-input");
        state.token = (input && input.value.trim()) || "mock-read-token";
        localStorage.setItem(STORAGE_TOKEN, state.token);
        toast("读取令牌已保存", "ok");
        if (state.view === "batch" && state.activeBatchId) {
          await loadBatch(state.activeBatchId, { skipStats: true });
        } else if (state.view === "tasks") {
          refreshIndex();
        } else if (state.view === "dashboard") {
          refreshDashboard();
        }
      });
    }

    const applyScenario = $("apply-scenario-btn");
    if (applyScenario) {
      applyScenario.addEventListener("click", async () => {
        const select = $("scenario-select");
        const value = select ? select.value : "";
        try {
          await api("/__mock/scenario", {
            method: "POST",
            label: "切换场景",
            body: JSON.stringify({ token_scenario: value || null }),
          });
          state.scenario = value;
          toast(value ? "令牌场景已切换：" + value : "已恢复默认令牌场景", "ok");
        } catch (err) {
          toastError(err, "切换场景失败");
        }
      });
    }

    const reset = $("reset-mock-btn");
    if (reset) {
      reset.addEventListener("click", () => {
        openModal((modal) => {
          modal.appendChild(el("h3", "", "清空回调与投递？"));
          modal.appendChild(
            el("div", "sub", "将清空 mock 侧通知卡片、回调记录和投递统计；知因侧会话与批次不会被删除。")
          );
          const actions = el("div", "modal-actions");
          const cancel = el("button", "btn ghost", "取消");
          cancel.type = "button";
          cancel.addEventListener("click", closeModal);
          const ok = el("button", "btn danger", "确认清空");
          ok.type = "button";
          ok.addEventListener("click", async () => {
            ok.disabled = true;
            ok.textContent = "清空中…";
            try {
              await api("/__mock/reset", { method: "POST", label: "清空演示数据" });
              localStorage.removeItem(STORAGE_CREATED);
              toast("演示数据已清空，即将刷新", "ok");
              closeModal();
              setTimeout(() => location.reload(), 500);
            } catch (err) {
              toastError(err, "清空失败");
              ok.disabled = false;
              ok.textContent = "确认清空";
            }
          });
          actions.appendChild(cancel);
          actions.appendChild(ok);
          modal.appendChild(actions);
        });
      });
    }

    const refreshCards = $("refresh-cards-btn");
    if (refreshCards) refreshCards.addEventListener("click", loadCards);
    const refreshCallbacks = $("refresh-callbacks-btn");
    if (refreshCallbacks) refreshCallbacks.addEventListener("click", loadCallbacks);

    window.addEventListener("hashchange", handleRoute);
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if ($("modal-root") && $("modal-root").childElementCount > 0) {
        closeModal();
      } else if (state.drawer) {
        closeDrawer();
      }
    });
  }

  async function init() {
    bindEvents();
    state.bootPromise = loadBootstrap();
    await handleRoute();
    setInterval(tick, 3000);
  }

  init();
})();
