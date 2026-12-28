/* Herd console — dependency-free front end for the Herd HTTP API. */

const $ = (id) => document.getElementById(id);

const state = {
  key: localStorage.getItem("herd.apiKey") ?? "",
  me: null,
  overview: null,
  filter: "all",
  selectedId: null,
  drawerSandboxId: null,
  checkpoints: [],
  pollTimer: null,
  loading: false,
  lastError: null,
  pendingLaunchIdem: null,
  pendingTemplateIdem: null,
  stripAnimated: false,
  stripSignature: "",
  templateOptionsSignature: "",
  buildingTemplate: false,
  drawerBusy: false,
  terminalBusy: false,
  lastRenderAt: 0,
  loadPromise: null,
  drawerSeen: false,
};

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ESCAPES[character]);
}

function splitCommand(text) {
  const args = [];
  let current = "";
  let quote = null;
  let started = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && index + 1 < text.length) {
        index += 1;
        current += text[index];
      } else current += ch;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\" && index + 1 < text.length) {
      index += 1;
      current += text[index];
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) {
        args.push(current);
        current = "";
        started = false;
      }
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote !== null) throw new Error("Unterminated quote in command");
  if (started) args.push(current);
  return args;
}

async function api(method, path, options = {}) {
  const headers = { accept: "application/json", ...(options.headers ?? {}) };
  if (options.key !== false && state.key !== "") headers.authorization = `Bearer ${state.key}`;
  let body;
  if (options.raw !== undefined) body = options.raw;
  else if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  let response;
  try {
    response = await fetch(path, { method, headers, ...(body === undefined ? {} : { body }) });
  } catch (error) {
    throw new ApiError(0, "network_error", "Cannot reach the Herd server. Check that it is still running.", { cause: String(error) });
  }
  const text = await response.text();
  let payload = {};
  try {
    payload = text === "" ? {} : JSON.parse(text);
  } catch {
    payload = { raw: text };
  }
  if (!response.ok) {
    const error = payload?.error ?? {};
    throw new ApiError(response.status, error.code ?? "http_error", error.message ?? `Request failed with ${response.status}`, error.details);
  }
  return payload;
}

function showToast(message, kind = "ok") {
  const region = $("toast-region");
  const toast = document.createElement("div");
  toast.className = `toast${kind === "error" ? " error" : ""}`;
  toast.setAttribute("role", kind === "error" ? "alert" : "status");
  toast.textContent = message;
  region.appendChild(toast);
  while (region.children.length > 3) region.firstElementChild.remove();
  setTimeout(() => {
    toast.classList.add("leaving");
    setTimeout(() => toast.remove(), 220);
  }, 3600);
}

function showFormError(element, message) {
  if (!element) return;
  if (message) {
    element.textContent = message;
    element.hidden = false;
  } else {
    element.textContent = "";
    element.hidden = true;
  }
}

function formatError(error) {
  if (error instanceof ApiError) {
    if (error.code === "quota_exceeded" && error.details) {
      return `${error.message}`;
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

// ── formatting ──────────────────────────────────────────────────────────────────────────────────────────────

function templateName(id) {
  const template = state.overview?.templates.find((item) => item.id === id);
  return template?.name ?? id;
}

function sandboxTitle(sandbox) {
  if (sandbox.name) return sandbox.name;
  return `sandbox-${sandbox.id.slice(-6)}`;
}

function formatRemaining(ms) {
  if (ms <= 0) return "expiring";
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`;
}

function formatClock(ms) {
  return new Date(ms).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatDateTime(ms) {
  return new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

function formatAgo(ms) {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(1)} TiB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MiB`;
  return `${bytes} B`;
}

function formatGiB(mib) {
  return mib >= 1024 ? `${(mib / 1024).toFixed(mib % 1024 === 0 ? 0 : 1)} GiB` : `${mib} MiB`;
}

function formatEgress(egress) {
  if (egress === true) {
    return { text: "All outbound traffic is allowed.", className: "open-egress" };
  }
  if (egress === false) {
    return { text: "No outbound traffic. Only the control plane reaches this sandbox, through exec and files.", className: "deny-all" };
  }
  if (Array.isArray(egress)) {
    if (egress.length === 0) return { text: "No outbound traffic. The rule list is empty.", className: "deny-all" };
    const rules = egress.map((rule) => {
      const ports = Array.isArray(rule.ports) && rule.ports.length > 0
        ? " " + rule.ports.map((port) => (typeof port === "number" ? String(port) : `${port.from}-${port.to}`)).join(",")
        : "";
      const protocol = rule.protocol ? ` ${rule.protocol}${ports}` : "";
      return `${rule.action} ${rule.to}${protocol}`;
    });
    return { text: `Egress rules, in order: ${rules.join("; ")}. Anything unmatched is dropped.`, className: "" };
  }
  return { text: "Egress policy is unknown.", className: "" };
}

const ACTIVITY_LABELS = {
  "tenant.created": "Tenant created",
  "template.building": "Baking template",
  "template.ready": "Template ready",
  "template.failed": "Template failed",
  "template.deleted": "Template deleted",
  "warm.ready": "Warm machine ready",
  "sandbox.creating": "Starting sandbox",
  "sandbox.created": "Sandbox started",
  "sandbox.forking": "Forking sandbox",
  "sandbox.forked": "Sandbox forked",
  "sandbox.checkpoint": "Checkpoint captured",
  "checkpoint.deleted": "Checkpoint deleted",
  "sandbox.hibernated": "Sandbox hibernated",
  "sandbox.woke": "Sandbox woke",
  "sandbox.paused": "Sandbox paused",
  "sandbox.resumed": "Sandbox resumed",
  "sandbox.exec": "Command ran",
  "sandbox.file_written": "File written",
  "sandbox.deleted": "Sandbox deleted",
  "sandbox.expired": "Sandbox expired",
  "sandbox.failed": "Sandbox failed",
  "sandbox.delete_retry": "Delete will retry",
  "reconcile.orphan_machine": "Orphan machine removed",
  "reconcile.orphan_network": "Orphan network removed",
  "reconcile.completed": null,
  "reconcile.runs": null,
};

function activityDetail(event) {
  const detail = event.detail ?? {};
  switch (event.action) {
    case "sandbox.created":
      return detail.path === "warm" ? "from the warm pool" : "cloned from the point";
    case "sandbox.forked":
      return detail.checkpoint_id ? "from checkpoint" : "";
    case "sandbox.hibernated":
      return detail.reason === "idle" ? "idle timeout" : "requested";
    case "sandbox.woke":
      return detail.reason === "exec" ? "on command" : detail.reason ?? "";
    case "sandbox.exec":
      return detail.exit_code === 0 ? "exit 0" : `exit ${detail.exit_code}`;
    case "sandbox.deleted":
    case "sandbox.expired":
      return detail.reason === "ttl" ? "TTL reached" : "";
    case "warm.ready":
      return "pool topped up";
    default:
      return "";
  }
}

// ── sign in & shell ─────────────────────────────────────────────────────────────────────────────────────────

function showLogin(message = "") {
  stopPolling();
  state.me = null;
  state.overview = null;
  $("app-view").hidden = true;
  $("login-view").hidden = false;
  showFormError($("login-error"), message);
  const input = $("api-key-input");
  input.value = "";
  setTimeout(() => input.focus(), 30);
}

function showConsole() {
  $("login-view").hidden = true;
  $("app-view").hidden = false;
}

async function signIn(key) {
  state.key = key;
  const me = await api("GET", "/v1/me", { key: false, headers: { authorization: `Bearer ${key}` } });
  localStorage.setItem("herd.apiKey", key);
  state.me = me;
  await loadOverview({ first: true });
  showConsole();
  startPolling();
}

function signOut() {
  stopPolling();
  localStorage.removeItem("herd.apiKey");
  state.key = "";
  state.selectedId = null;
  closeDrawer();
  showLogin();
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(() => {
    if (document.visibilityState === "visible" && !state.loading) void loadOverview({ quiet: true });
  }, 3000);
}

function stopPolling() {
  if (state.pollTimer !== null) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

async function loadOverview({ quiet = false, first = false, queue = false } = {}) {
  if (state.loading) {
    if (!queue) return;
    // Mutations that just completed need a read that started after them, not a poll that was already in flight.
    await state.loadPromise.catch(() => {});
  }
  if (state.loading) return;
  state.loading = true;
  const task = (async () => {
    try {
      const overview = await api("GET", "/v1/overview");
      state.overview = overview;
      state.me = { ...overview.tenant, usage: overview.quota };
      state.lastError = null;
      renderAll(first);
      if (state.selectedId !== null) updateDrawerFromOverview();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        signOut();
        showFormError($("login-error"), "That API key was not accepted. Check the key and try again.");
        return;
      }
      state.lastError = formatError(error);
      renderConnectionBanner();
      if (!quiet) showToast(state.lastError, "error");
    } finally {
      state.loading = false;
      if (state.loadPromise === task) state.loadPromise = null;
    }
  })();
  state.loadPromise = task;
  await task;
}

function renderConnectionBanner() {
  const banner = $("connection-banner");
  const messages = [];
  if (state.lastError) {
    messages.push(`Cannot refresh from Herd: ${state.lastError} Showing the last known state.`);
  } else if (state.overview?.cluster?.stale) {
    messages.push("Virtax has not answered recently. Cluster numbers may be stale.");
  }
  if (messages.length === 0) {
    banner.hidden = true;
    banner.textContent = "";
    banner.classList.remove("error");
  } else {
    banner.hidden = false;
    banner.classList.toggle("error", Boolean(state.lastError));
    banner.textContent = messages.join(" ");
  }
}

// ── rendering the console ──────────────────────────────────────────────────────────────────────────────────

function renderAll(first = false) {
  const overview = state.overview;
  if (!overview) return;
  state.lastRenderAt = Date.now();
  renderTopbar(overview);
  renderConnectionBanner();
  renderHerd(overview, first);
  renderSandboxes(overview);
  renderLaunchOptions(overview);
  renderTemplates(overview);
  renderMeter(overview);
  renderActivity(overview);
  $("foot-cluster").textContent = overview.cluster
    ? `Virtax build ${overview.cluster.build} / ${overview.cluster.totals.workers} worker${overview.cluster.totals.workers === 1 ? "" : "s"} / ${overview.cluster.totals.machines} machines`
    : "Virtax cluster unavailable";
}

function renderTopbar(overview) {
  const cluster = overview.cluster;
  const chip = $("cluster-chip");
  if (cluster === null) {
    chip.className = "chip is-bad";
    chip.innerHTML = `<i class="dot"></i>Virtax offline`;
    chip.title = "The cluster did not answer";
  } else {
    chip.className = `chip${cluster.stale ? " is-stale" : ""}`;
    chip.innerHTML = `<i class="dot"></i>Virtax ${esc(cluster.build)} / ${cluster.totals.workers} worker${cluster.totals.workers === 1 ? "" : "s"}`;
    chip.title = cluster.stale
      ? "Showing the last cluster state; Virtax has not answered recently"
      : `Leader ${cluster.leader ?? "unknown"} / ${cluster.totals.cpus} vCPUs / ${formatBytes(cluster.totals.memory)} memory / ${formatBytes(cluster.totals.pool)} pool`;
  }
  const tenant = $("tenant-chip");
  tenant.textContent = `${overview.tenant.name} / ${overview.quota.sandboxes.used} of ${overview.quota.sandboxes.limit} sandboxes`;
}

function renderHerd(overview, first) {
  const now = Date.now();
  const sandboxes = overview.sandboxes;
  const running = sandboxes.filter((sandbox) => sandbox.state === "running").length;
  const paused = sandboxes.filter((sandbox) => sandbox.state === "paused").length;
  const hibernated = sandboxes.filter((sandbox) => sandbox.state === "hibernated").length;
  $("stat-running").textContent = String(running);
  $("stat-asleep").textContent = String(paused + hibernated);
  const warmReady = overview.templates.reduce((sum, template) => sum + template.warm.ready, 0);
  const warmWarming = overview.templates.reduce((sum, template) => sum + template.warm.warming, 0);
  const openPens = overview.templates.reduce((sum, template) => sum + Math.max(0, template.warm_pool - template.warm.ready - template.warm.warming), 0);
  $("stat-warm").textContent = String(warmReady);

  const pens = [];
  const stateOrder = { creating: 0, running: 1, paused: 2, hibernated: 3, deleting: 4, failed: 5 };
  const ordered = [...sandboxes].sort((a, b) => (stateOrder[a.state] ?? 9) - (stateOrder[b.state] ?? 9) || b.created_at - a.created_at);
  for (const sandbox of ordered.slice(0, 48)) {
    pens.push({ type: sandbox.state, sandbox, label: `${sandboxTitle(sandbox)} is ${sandbox.state}${sandbox.worker ? ` on ${sandbox.worker}` : ""}` });
  }
  for (const template of overview.templates) {
    for (let index = 0; index < template.warm.ready; index += 1) pens.push({ type: "warm", label: `Warm machine ready for ${template.name}` });
    for (let index = 0; index < template.warm.warming; index += 1) pens.push({ type: "warming", label: `Warming machine for ${template.name}` });
  }
  for (const template of overview.templates) {
    const open = Math.max(0, template.warm_pool - template.warm.ready - template.warm.warming);
    for (let index = 0; index < open; index += 1) pens.push({ type: "open", label: `Open pen in the warm pool for ${template.name}` });
  }

  const shown = pens.slice(0, 72);
  const hidden = pens.length - shown.length;
  const strip = $("herd-strip");
  if (shown.length === 0) {
    strip.innerHTML = `<span class="strip-empty">No sandboxes and no warm pool yet. Build a template to put machines on the board.</span>`;
  } else {
    const html = shown.map((pen) => {
      if (pen.sandbox) {
        return `<button type="button" class="pen ${esc(pen.type)}" data-sandbox-id="${esc(pen.sandbox.id)}" title="${esc(pen.label)}" aria-label="${esc(pen.label)}"></button>`;
      }
      return `<span class="pen ${esc(pen.type)}" title="${esc(pen.label)}"></span>`;
    }).join("");
    strip.innerHTML = html + (hidden > 0 ? `<span class="pen more" title="${hidden} more not shown">+${hidden}</span>` : "");
  }
  strip.setAttribute("aria-label", `${running} running, ${paused + hibernated} asleep, ${warmReady} warm and ready`);
  const signature = `${shown.map((pen) => `${pen.type}:${pen.sandbox?.id ?? ""}`).join(",")}|${hidden}`;
  if (!state.stripAnimated || (first && !state.stripAnimated)) {
    strip.classList.remove("animate");
    void strip.offsetWidth;
    strip.classList.add("animate");
    state.stripAnimated = true;
    setTimeout(() => strip.classList.remove("animate"), 1400);
  }
  state.stripSignature = signature;

  const parts = [`${running} running`, `${paused + hibernated} asleep`, `${warmReady} warm${warmWarming > 0 ? `, ${warmWarming} warming` : ""}`, `${openPens} open pen${openPens === 1 ? "" : "s"}`];
  $("strip-summary").textContent = parts.join(" / ");
  void now;
}

function currentFilterCounts(overview) {
  return {
    all: overview.sandboxes.length,
    running: overview.sandboxes.filter((sandbox) => sandbox.state === "running").length,
    asleep: overview.sandboxes.filter((sandbox) => sandbox.state === "paused" || sandbox.state === "hibernated").length,
    failed: overview.sandboxes.filter((sandbox) => sandbox.state === "failed").length,
  };
}

function renderSandboxes(overview) {
  const counts = currentFilterCounts(overview);
  for (const button of document.querySelectorAll("#filter-bar .filter")) {
    button.classList.toggle("is-active", button.dataset.filter === state.filter);
    const filter = button.dataset.filter;
    const base = button.dataset.label ?? button.textContent.replace(/\s*\(\d+\)$/, "");
    button.dataset.label = base;
    button.textContent = `${base} (${counts[filter] ?? 0})`;
    button.setAttribute("aria-pressed", button.dataset.filter === state.filter ? "true" : "false");
  }

  const list = $("sandbox-list");
  const now = Date.now();
  let visible = overview.sandboxes;
  if (state.filter === "running") visible = visible.filter((sandbox) => sandbox.state === "running");
  else if (state.filter === "asleep") visible = visible.filter((sandbox) => sandbox.state === "paused" || sandbox.state === "hibernated");
  else if (state.filter === "failed") visible = visible.filter((sandbox) => sandbox.state === "failed");

  if (overview.sandboxes.length === 0) {
    if (overview.templates.some((template) => template.state === "ready")) {
      list.innerHTML = `<div class="empty-state">
        <h3>The pens are empty</h3>
        <p>Start a sandbox from the warm pool. It gets its own private network and is ready for commands in milliseconds.</p>
        <button type="button" class="btn primary" id="empty-start-btn">Start a sandbox</button>
      </div>`;
    } else {
      list.innerHTML = `<div class="empty-state">
        <h3>Build your first template</h3>
        <p>A template bakes an OCI image once, captures a point with memory, pins it to every worker and keeps warm machines ready for claims.</p>
        <button type="button" class="btn primary" id="empty-template-btn">Build a template</button>
      </div>`;
    }
  } else if (visible.length === 0) {
    list.innerHTML = `<div class="empty-state">
      <h3>Nothing in this view</h3>
      <p>No sandboxes match this filter right now.</p>
      <button type="button" class="btn ghost" id="empty-clear-filter">Show all sandboxes</button>
    </div>`;
  } else {
    list.innerHTML = visible.map((sandbox) => {
      const path = sandbox.warm_claimed ? ["warm", "warm"] : sandbox.forked_from_checkpoint_id ? ["fork", "fork"] : ["cold", "cold"];
      const timeLeft = sandbox.expires_at === null ? "no expiry" : formatRemaining(sandbox.expires_at - now);
      const where = sandbox.state === "hibernated" ? "no worker, asleep" : sandbox.worker ?? "waiting for placement";
      return `<button type="button" class="sandbox-row" data-state="${esc(sandbox.state)}" data-sandbox-id="${esc(sandbox.id)}" title="Open ${esc(sandbox.id)}">
        <span class="cell-main">
          <span class="row-title"><strong>${esc(sandboxTitle(sandbox))}</strong></span>
          <code class="row-id">${esc(sandbox.id)}</code>
          ${sandbox.state === "failed" && sandbox.error ? `<span class="row-error">${esc(sandbox.error)}</span>` : ""}
        </span>
        <span class="cell-where">
          <span class="row-template">${esc(templateName(sandbox.template_id))}</span>
          <span class="row-worker">${esc(where)}</span>
        </span>
        <span class="cell-path"><span class="tag ${path[1]}">${path[0]}</span></span>
        <span class="cell-time">${esc(timeLeft)}</span>
        <span class="cell-state"><span class="pill ${esc(sandbox.state)}">${esc(sandbox.state)}</span></span>
      </button>`;
    }).join("");
  }

  const emptyStart = $("empty-start-btn");
  if (emptyStart) emptyStart.addEventListener("click", () => {
    document.querySelector(".launch-panel")?.scrollIntoView({ behavior: "smooth", block: "center" });
    $("launch-template").focus({ preventScroll: true });
  });
  const emptyTemplate = $("empty-template-btn");
  if (emptyTemplate) emptyTemplate.addEventListener("click", openTemplateDialog);
  const clearFilter = $("empty-clear-filter");
  if (clearFilter) clearFilter.addEventListener("click", () => {
    state.filter = "all";
    renderSandboxes(overview);
  });
}

function renderLaunchOptions(overview) {
  const select = $("launch-template");
  const ready = overview.templates.filter((template) => template.state === "ready");
  const signature = ready.map((template) => `${template.id}:${template.name}`).join("|");
  if (signature !== state.templateOptionsSignature) {
    const previous = select.value;
    state.templateOptionsSignature = signature;
    if (ready.length === 0) {
      select.innerHTML = `<option value="">No templates yet</option>`;
      select.disabled = true;
    } else {
      select.disabled = false;
      select.innerHTML = ready.map((template) => `<option value="${esc(template.id)}">${esc(template.name)} — ${template.vcpus} vCPU, ${formatGiB(template.memory_mib)}</option>`).join("");
      if (ready.some((template) => template.id === previous)) select.value = previous;
    }
  }
  $("launch-submit").disabled = ready.length === 0;
}

function poolPips(template) {
  const pips = [];
  const target = template.warm_pool;
  const ready = Math.min(template.warm.ready, target);
  const warming = Math.min(template.warm.warming, Math.max(0, target - ready));
  const open = Math.max(0, target - ready - warming);
  for (let index = 0; index < ready; index += 1) pips.push(`<i class="pool-pip ready" title="ready"></i>`);
  for (let index = 0; index < warming; index += 1) pips.push(`<i class="pool-pip warming" title="warming"></i>`);
  for (let index = 0; index < open; index += 1) pips.push(`<i class="pool-pip" title="open"></i>`);
  for (let index = 0; index < Math.min(template.warm.claimed, 12); index += 1) pips.push(`<i class="pool-pip claimed" title="claimed by a sandbox"></i>`);
  if (target === 0) pips.push(`<span class="pool-text">no warm pool</span>`);
  return pips.join("");
}

function renderTemplates(overview) {
  const container = $("template-list");
  if (overview.templates.length === 0) {
    container.innerHTML = `<p class="template-empty">No templates yet. A template bakes an OCI image, captures a point with memory, pins it across workers and keeps a warm pool ready.</p>`;
    return;
  }
  container.innerHTML = overview.templates.map((template) => {
    const poolText = template.warm_pool === 0
      ? "cold clones only"
      : `${template.warm.ready} ready of ${template.warm_pool}${template.warm.warming > 0 ? `, ${template.warm.warming} warming` : ""}${template.warm.claimed > 0 ? `, ${template.warm.claimed} claimed` : ""}`;
    return `<div class="template-card" data-template-id="${esc(template.id)}">
      <div class="template-top">
        <div class="template-title">
          <strong>${esc(template.name)}</strong>
          ${template.state !== "ready" ? `<span class="pill ${esc(template.state)}">${esc(template.state)}</span>` : ""}
        </div>
        <div class="template-actions">
          <button type="button" class="icon-btn" data-delete-template="${esc(template.id)}" title="Delete template ${esc(template.name)}" aria-label="Delete template ${esc(template.name)}"><svg viewBox="0 0 20 20"><use href="#i-trash"></use></svg></button>
        </div>
      </div>
      <p class="template-image mono">${esc(template.image)}</p>
      <div class="template-pool">
        <div class="pool-pips">${poolPips(template)}</div>
        <span class="pool-text">${esc(poolText)}</span>
      </div>
      <div class="template-meta">
        <span>${template.vcpus} vCPU</span>
        <span>${formatGiB(template.memory_mib)}</span>
        <span>${template.disk_gib} GiB disk</span>
        <span>${template.pin ? "pinned point" : "unpinned point"}</span>
        <span>${template.egress === false ? "no default egress" : template.egress === true ? "open egress" : "egress rules"}</span>
      </div>
      ${template.error ? `<p class="form-error" style="margin-top:8px">${esc(template.error)}</p>` : ""}
    </div>`;
  }).join("");
}

function renderMeter(overview) {
  const quota = overview.quota;
  const rows = [
    { key: "sandboxes", label: "Sandboxes", used: quota.sandboxes.used, limit: quota.sandboxes.limit, text: `${quota.sandboxes.used} / ${quota.sandboxes.limit}` },
    { key: "vcpu", label: "vCPUs", used: quota.vcpus.used, limit: quota.vcpus.limit, text: `${quota.vcpus.used} / ${quota.vcpus.limit}` },
    { key: "memory", label: "Memory", used: quota.memory_mib.used, limit: quota.memory_mib.limit, text: `${formatGiB(quota.memory_mib.used)} / ${formatGiB(quota.memory_mib.limit)}` },
  ];
  $("quota-list").innerHTML = rows.map((row) => {
    const percent = row.limit <= 0 ? 0 : Math.min(100, Math.round((row.used / row.limit) * 100));
    return `<div class="quota-row ${row.key}">
      <div class="quota-label"><span>${esc(row.label)}</span><strong>${esc(row.text)}</strong></div>
      <div class="quota-bar" role="presentation"><i style="width:${percent}%"></i></div>
    </div>`;
  }).join("");
  $("meter-tenant").textContent = `tenant ${overview.tenant.name}`;
  $("meter-vcpu").textContent = `${(overview.usage.vcpu_seconds / 3600).toFixed(2)} h`;
  $("meter-mem").textContent = `${(overview.usage.memory_gib_seconds / 3600).toFixed(2)} GiB·h`;
  $("meter-disk").textContent = `${(overview.usage.disk_gib_seconds / 3600).toFixed(2)} GiB·h`;
}

function renderActivity(overview) {
  const items = overview.activity
    .filter((event) => ACTIVITY_LABELS[event.action] !== null)
    .slice(0, 8);
  const list = $("activity-list");
  if (items.length === 0) {
    list.innerHTML = `<li class="activity-empty">Nothing has happened yet. Start a sandbox and its story shows up here.</li>`;
    return;
  }
  list.innerHTML = items.map((event) => {
    const label = ACTIVITY_LABELS[event.action] ?? event.action;
    const detail = activityDetail(event);
    const subject = event.subject ? `<code>${esc(event.subject.length > 28 ? `${event.subject.slice(0, 22)}…${event.subject.slice(-5)}` : event.subject)}</code>` : "";
    return `<li class="activity-item" title="${esc(JSON.stringify(event.detail))}">
      <span class="activity-time">${formatClock(event.created_at)}</span>
      <span class="activity-what"><strong>${esc(label)}</strong> ${subject}${detail ? `<span> ${esc(detail)}</span>` : ""}</span>
    </li>`;
  }).join("");
}

// ── launch, templates ───────────────────────────────────────────────────────────────────────────────────────

function parseAllowList(text) {
  const entries = text.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) throw new Error("Add at least one destination, such as 203.0.113.0/24:443.");
  const rules = entries.map((entry) => {
    const match = /^(.+?)(?::(\d{1,5}))?$/.exec(entry);
    if (!match) throw new Error(`Destination ${entry} is not valid. Use CIDR or CIDR:port.`);
    const to = match[1];
    const rule = { action: "allow", to };
    if (match[2] !== undefined) {
      const port = Number(match[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Port in ${entry} must be between 1 and 65535.`);
      rule.protocol = "tcp";
      rule.ports = [port];
    }
    return rule;
  });
  rules.push({ action: "deny", to: "0.0.0.0/0" });
  return rules;
}

async function handleLaunchSubmit(event) {
  event.preventDefault();
  const errorEl = $("launch-error");
  showFormError(errorEl, "");
  const submit = $("launch-submit");
  const template = $("launch-template").value;
  if (template === "") {
    showFormError(errorEl, "Build and select a template first.");
    return;
  }
  const ttl = Number($("launch-ttl").value);
  const idle = Number($("launch-idle").value);
  if (!Number.isInteger(ttl) || ttl < 1) {
    showFormError(errorEl, "Lifetime must be a whole number of seconds, at least 1.");
    return;
  }
  if (!Number.isInteger(idle) || idle < 0) {
    showFormError(errorEl, "Sleep-after must be a whole number of seconds, 0 to disable.");
    return;
  }
  const body = { template, ttl_seconds: ttl, idle_timeout_seconds: idle };
  const name = $("launch-name").value.trim();
  if (name !== "") body.name = name;
  const mode = $("launch-egress").value;
  try {
    if (mode === "none") body.egress = false;
    else if (mode === "all") body.egress = true;
    else if (mode === "allow") body.egress = parseAllowList($("launch-allow").value);
  } catch (error) {
    showFormError(errorEl, error.message);
    return;
  }
  if (state.pendingLaunchIdem === null) state.pendingLaunchIdem = `ui-${crypto.randomUUID()}`;
  submit.disabled = true;
  const originalLabel = submit.textContent;
  submit.textContent = "Starting…";
  const started = performance.now();
  try {
    const { sandbox } = await api("POST", "/v1/sandboxes", { body, headers: { "Idempotency-Key": state.pendingLaunchIdem } });
    state.pendingLaunchIdem = null;
    const elapsed = Math.round(performance.now() - started);
    $("launch-name").value = "";
    showToast(`${sandboxTitle(sandbox)} is ${sandbox.state} in ${elapsed} ms, ${sandbox.warm_claimed ? "claimed from the warm pool" : "cloned from the pinned point"}.`);
    await loadOverview({ quiet: true, queue: true });
    if (state.overview?.sandboxes.some((item) => item.id === sandbox.id)) {
      openDrawer(sandbox.id);
    } else {
      showToast("The sandbox was created, but the overview has not caught up yet. Refreshing.", "error");
      void loadOverview({ quiet: true, queue: true });
    }
  } catch (error) {
    showFormError(errorEl, formatError(error));
    if (error instanceof ApiError && error.status >= 400 && error.status < 500) state.pendingLaunchIdem = null;
  } finally {
    submit.disabled = false;
    submit.textContent = originalLabel;
  }
}

function openTemplateDialog() {
  const dialog = $("template-dialog");
  if (dialog.open) return;
  showFormError($("template-error"), "");
  const form = $("template-form");
  form.reset();
  $("tpl-image").value = "python:3.12-slim";
  $("tpl-vcpus").value = "2";
  $("tpl-memory").value = "1024";
  $("tpl-warm").value = "2";
  $("tpl-command").value = "sleep";
  $("tpl-args").value = "infinity";
  $("tpl-pin").checked = true;
  $("tpl-egress").value = "none";
  state.pendingTemplateIdem = null;
  dialog.showModal();
  setTimeout(() => $("tpl-name").focus(), 30);
}

async function handleTemplateSubmit(event) {
  event.preventDefault();
  if (state.buildingTemplate) return;
  const errorEl = $("template-error");
  showFormError(errorEl, "");
  const finish = () => {
    state.buildingTemplate = false;
    $("template-submit").disabled = false;
    $("dialog-cancel").disabled = false;
    $("dialog-close").disabled = false;
    $("template-submit").textContent = "Build template";
  };
  const name = $("tpl-name").value.trim();
  const image = $("tpl-image").value.trim();
  if (name === "" || image === "") {
    showFormError(errorEl, "Name and image are both required.");
    return;
  }
  let command = [];
  let args = [];
  const setup = [];
  try {
    if ($("tpl-command").value.trim() !== "") command = splitCommand($("tpl-command").value.trim());
    if ($("tpl-args").value.trim() !== "") args = splitCommand($("tpl-args").value.trim());
    for (const line of $("tpl-setup").value.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      setup.push(splitCommand(trimmed));
    }
  } catch (error) {
    showFormError(errorEl, error.message);
    return;
  }
  const body = {
    name,
    image,
    vcpus: Number($("tpl-vcpus").value),
    memory_mib: Number($("tpl-memory").value),
    warm_pool: Number($("tpl-warm").value),
    pin: $("tpl-pin").checked,
    egress: $("tpl-egress").value === "all" ? true : false,
    ...(command.length > 0 ? { command } : {}),
    args,
    ...(setup.length > 0 ? { setup } : {}),
  };
  if (state.pendingTemplateIdem === null) state.pendingTemplateIdem = `ui-tpl-${crypto.randomUUID()}`;
  state.buildingTemplate = true;
  $("template-submit").disabled = true;
  $("dialog-cancel").disabled = true;
  $("dialog-close").disabled = true;
  $("template-submit").textContent = body.warm_pool > 0 ? `Baking and warming ${body.warm_pool}…` : "Baking…";
  const started = performance.now();
  try {
    const { template } = await api("POST", "/v1/templates", { body, headers: { "Idempotency-Key": state.pendingTemplateIdem } });
    state.pendingTemplateIdem = null;
    $("template-dialog").close();
    showToast(`Template ${template.name} is ready with ${template.warm.ready} warm machine${template.warm.ready === 1 ? "" : "s"} in ${((performance.now() - started) / 1000).toFixed(1)} s.`);
    await loadOverview({ quiet: true, queue: true });
    state.templateOptionsSignature = "";
    renderLaunchOptions(state.overview);
    $("launch-template").value = template.id;
  } catch (error) {
    showFormError(errorEl, formatError(error));
    if (error instanceof ApiError && error.status >= 400 && error.status < 500) state.pendingTemplateIdem = null;
  } finally {
    finish();
  }
}

async function handleTemplateListClick(event) {
  const button = event.target.closest("[data-delete-template]");
  if (!button) return;
  const id = button.dataset.deleteTemplate;
  const template = state.overview?.templates.find((item) => item.id === id);
  if (!template) return;
  if (!window.confirm(`Delete template “${template.name}”? Its warm machines and point are removed. Sandboxes still using it must be deleted first.`)) return;
  button.disabled = true;
  try {
    await api("DELETE", `/v1/templates/${encodeURIComponent(id)}`);
    showToast(`Deleted template ${template.name}.`);
    state.templateOptionsSignature = "";
    await loadOverview({ quiet: true, queue: true });
  } catch (error) {
    button.disabled = false;
    showToast(formatError(error), "error");
  }
}

// ── drawer & terminal ──────────────────────────────────────────────────────────────────────────────────────

function buildDrawerSkeleton() {
  $("drawer-body").innerHTML = `
    <section class="drawer-section">
      <div id="drawer-actions" class="drawer-actions-top"></div>
      <dl id="drawer-meta" class="meta-grid" style="margin-top:14px"></dl>
      <p id="drawer-egress" class="egress-note"></p>
    </section>
    <section class="drawer-section">
      <div class="drawer-section-head">
        <h3>Terminal</h3>
        <span id="terminal-note" class="panel-note"></span>
      </div>
      <div class="terminal">
        <div id="terminal-out" class="terminal-out" tabindex="0" aria-live="polite"></div>
        <form id="terminal-form" class="terminal-input" autocomplete="off">
          <span aria-hidden="true">$</span>
          <input id="terminal-input" type="text" name="command" placeholder="python3 -c &quot;print(6 * 7)&quot;" aria-label="Command to run in this sandbox" spellcheck="false" autocomplete="off">
          <button id="terminal-run" class="btn marigold" type="submit">Run</button>
        </form>
      </div>
      <div id="quick-cmds" class="quick-cmds"></div>
    </section>
    <section class="drawer-section">
      <div class="drawer-section-head">
        <h3>Checkpoints</h3>
        <span class="panel-note">Fork a checkpoint into a fresh machine</span>
      </div>
      <form id="checkpoint-form" class="checkpoint-form" autocomplete="off">
        <input id="checkpoint-name" type="text" maxlength="128" placeholder="checkpoint name (optional)" aria-label="Checkpoint name">
        <label class="checkbox"><input id="checkpoint-pin" type="checkbox"> <span>Pin point</span></label>
        <button id="checkpoint-submit" class="btn dark small" type="submit">Checkpoint</button>
      </form>
      <div id="checkpoint-list" class="checkpoint-list"></div>
      <button id="fork-live-btn" class="btn ghost small" type="button">Fork live state</button>
    </section>`;
  const out = $("terminal-out");
  out.innerHTML = `<div class="t-empty">Try a command. Hibernated sandboxes wake on their first command; paused ones need Resume.</div>`;
  const quick = [
    ['python3 -c "print(6 * 7)"', "python3"],
    ["hostname", "hostname"],
    ["ls -la", "ls"],
    ["cat /workspace/hello.txt", "cat"],
  ];
  $("quick-cmds").innerHTML = quick.map(([command, label]) => `<button type="button" class="quick-cmd" data-cmd="${esc(command)}" title="${esc(command)}">${esc(label)}</button>`).join("");
  $("terminal-form").addEventListener("submit", handleTerminalSubmit);
  $("checkpoint-form").addEventListener("submit", handleCheckpointSubmit);
  $("quick-cmds").addEventListener("click", (event) => {
    const button = event.target.closest("[data-cmd]");
    if (!button) return;
    const input = $("terminal-input");
    input.value = button.dataset.cmd;
    input.focus();
  });
  $("drawer-body").addEventListener("click", handleDrawerClick);
}

function openDrawer(sandboxId) {
  const isNew = state.drawerSandboxId !== sandboxId;
  state.selectedId = sandboxId;
  if (isNew) {
    state.drawerSandboxId = sandboxId;
    state.checkpoints = [];
    state.drawerSeen = false;
    buildDrawerSkeleton();
    appendTerminal(`# ${sandboxId}`, "t-meta");
    void loadCheckpoints(sandboxId);
  }
  $("drawer-backdrop").hidden = false;
  requestAnimationFrame(() => $("drawer-backdrop").classList.add("open"));
  $("drawer").classList.add("open");
  $("drawer").setAttribute("aria-hidden", "false");
  document.body.classList.add("drawer-open");
  updateDrawer();
  setTimeout(() => {
    if (isNew) $("terminal-input")?.focus();
    else $("drawer").focus();
  }, 60);
}

function closeDrawer() {
  state.selectedId = null;
  state.drawerSandboxId = null;
  $("drawer").classList.remove("open");
  $("drawer").setAttribute("aria-hidden", "true");
  $("drawer-backdrop").classList.remove("open");
  setTimeout(() => {
    if (state.selectedId === null) $("drawer-backdrop").hidden = true;
  }, 210);
  document.body.classList.remove("drawer-open");
}

function selectedSandbox() {
  return state.overview?.sandboxes.find((sandbox) => sandbox.id === state.selectedId) ?? null;
}

function updateDrawer() {
  const sandbox = selectedSandbox();
  if (!sandbox) return;
  state.drawerSeen = true;
  $("drawer-title").textContent = sandboxTitle(sandbox);
  $("drawer-id").textContent = sandbox.id;
  const actions = [];
  const busy = state.drawerBusy ? " disabled" : "";
  if (sandbox.state === "running") actions.push(`<button type="button" class="btn ghost small" data-action="hibernate"${busy}>Hibernate</button>`, `<button type="button" class="btn ghost small" data-action="pause"${busy}>Pause</button>`);
  else if (sandbox.state === "paused") actions.push(`<button type="button" class="btn primary small" data-action="resume"${busy}>Resume</button>`, `<button type="button" class="btn ghost small" data-action="hibernate"${busy}>Hibernate</button>`);
  else if (sandbox.state === "hibernated") actions.push(`<button type="button" class="btn primary small" data-action="wake"${busy}>Wake</button>`);
  if (sandbox.state !== "deleted") actions.push(`<button type="button" class="btn danger small" data-action="delete"${busy}>Delete sandbox</button>`);
  $("drawer-actions").innerHTML = actions.join("");

  const template = state.overview?.templates.find((item) => item.id === sandbox.template_id);
  const path = sandbox.warm_claimed ? "claimed from warm pool" : sandbox.forked_from_checkpoint_id ? `forked from ${sandbox.forked_from_checkpoint_id}` : "cloned from pinned point";
  const timeLeft = sandbox.expires_at === null ? "no expiry" : `${formatRemaining(sandbox.expires_at - Date.now())} left (${formatDateTime(sandbox.expires_at)})`;
  const rows = [
    ["Template", template ? `${template.name} (${template.vcpus} vCPU, ${formatGiB(template.memory_mib)})` : sandbox.template_id],
    ["Machine", sandbox.machine_id ?? "none", true],
    ["Worker", sandbox.state === "hibernated" ? "none, hibernated" : sandbox.worker ?? "waiting"],
    ["Network", sandbox.network_id ?? "none", true],
    ["Path", path],
    ["Expires", timeLeft],
    ["Last active", `${formatAgo(sandbox.last_active_at)} (${formatClock(sandbox.last_active_at)})`],
    ["Sleep after", sandbox.idle_timeout_seconds === 0 ? "disabled" : `${sandbox.idle_timeout_seconds}s idle`],
  ];
  $("drawer-meta").innerHTML = rows.map(([label, value, mono]) => `<div><dt>${esc(label)}</dt><dd${mono ? ' class="mono"' : ""}>${esc(value)}</dd></div>`).join("");
  const egress = formatEgress(sandbox.egress);
  const egressEl = $("drawer-egress");
  egressEl.className = `egress-note ${egress.className}`.trim();
  egressEl.textContent = egress.text;
  const note = $("terminal-note");
  if (note) {
    note.textContent = sandbox.state === "hibernated" ? "asleep; a command wakes it" : sandbox.state === "paused" ? "paused; resume to run commands" : sandbox.state === "running" ? "commands run inside the sandbox" : sandbox.state;
  }
  const terminalInput = $("terminal-input");
  const terminalRun = $("terminal-run");
  const commandsBlocked = sandbox.state === "failed" || sandbox.state === "deleted" || sandbox.state === "paused" || sandbox.state === "creating" || sandbox.state === "deleting";
  if (terminalInput) terminalInput.disabled = commandsBlocked || state.terminalBusy;
  if (terminalRun) terminalRun.disabled = commandsBlocked || state.terminalBusy;
  const liveFork = $("fork-live-btn");
  if (liveFork) liveFork.disabled = Boolean(commandsBlocked || state.drawerBusy);
  const cpSubmit = $("checkpoint-submit");
  if (cpSubmit) cpSubmit.disabled = Boolean(commandsBlocked || state.drawerBusy);
}

function updateDrawerFromOverview() {
  const sandbox = selectedSandbox();
  if (!sandbox) {
    // Only close once the sandbox was actually seen. A poll that began before the create committed must not
    // close a drawer that was opened from the create response.
    if (state.drawerSeen) closeDrawer();
    return;
  }
  if (state.drawerSandboxId !== sandbox.id) return;
  updateDrawer();
}

function appendTerminal(text, className = "t-stdout") {
  const out = $("terminal-out");
  if (!out) return;
  const empty = out.querySelector(".t-empty");
  if (empty) empty.remove();
  const lines = String(text).replace(/\n$/, "").split("\n");
  for (const line of lines) {
    const div = document.createElement("div");
    div.className = className;
    div.textContent = line;
    out.appendChild(div);
  }
  out.scrollTop = out.scrollHeight;
}

async function handleTerminalSubmit(event) {
  event.preventDefault();
  if (state.terminalBusy || state.selectedId === null) return;
  const input = $("terminal-input");
  const text = input.value.trim();
  if (text === "") return;
  let command;
  try {
    command = splitCommand(text);
  } catch (error) {
    appendTerminal(error.message, "t-error");
    return;
  }
  if (command.length === 0) return;
  const sandboxId = state.selectedId;
  input.value = "";
  appendTerminal(`$ ${text}`, "t-cmd");
  state.terminalBusy = true;
  input.disabled = true;
  $("terminal-run").disabled = true;
  const pending = document.createElement("div");
  pending.className = "t-meta";
  pending.textContent = "running…";
  $("terminal-out").appendChild(pending);
  $("terminal-out").scrollTop = $("terminal-out").scrollHeight;
  try {
    const result = await api("POST", `/v1/sandboxes/${encodeURIComponent(sandboxId)}/exec`, { body: { command } });
    pending.remove();
    if (state.selectedId !== sandboxId) return;
    if (result.stdout) appendTerminal(result.stdout, "t-stdout");
    if (result.stderr) appendTerminal(result.stderr, "t-stderr");
    appendTerminal(`${result.woke ? "woke from hibernation, " : ""}exit ${result.exit_code} in ${result.duration_ms} ms${result.truncated ? ", output truncated" : ""}`, "t-meta");
    void loadOverview({ quiet: true });
  } catch (error) {
    pending.remove();
    if (state.selectedId === sandboxId) {
      appendTerminal(formatError(error), "t-error");
      void loadOverview({ quiet: true });
    }
  } finally {
    state.terminalBusy = false;
    if (state.selectedId === sandboxId) {
      const sandbox = selectedSandbox();
      const blocked = !sandbox || sandbox.state === "failed" || sandbox.state === "deleted" || sandbox.state === "paused" || sandbox.state === "creating" || sandbox.state === "deleting";
      const field = $("terminal-input");
      const button = $("terminal-run");
      if (field) {
        field.disabled = blocked;
        if (!blocked) field.focus();
      }
      if (button) button.disabled = blocked;
    }
  }
}

async function loadCheckpoints(sandboxId) {
  try {
    const { checkpoints } = await api("GET", `/v1/sandboxes/${encodeURIComponent(sandboxId)}/checkpoints`);
    if (state.selectedId !== sandboxId) return;
    state.checkpoints = checkpoints;
    renderCheckpoints();
  } catch (error) {
    if (state.selectedId === sandboxId) {
      $("checkpoint-list").innerHTML = `<p class="hint-empty">Could not load checkpoints: ${esc(formatError(error))}</p>`;
    }
  }
}

function renderCheckpoints() {
  const list = $("checkpoint-list");
  if (!list) return;
  if (state.checkpoints.length === 0) {
    list.innerHTML = `<p class="hint-empty">No checkpoints yet. A checkpoint captures memory and disk as a point you can fork into new sandboxes.</p>`;
    return;
  }
  list.innerHTML = state.checkpoints.map((checkpoint) => `<div class="checkpoint-item">
    <div class="checkpoint-info">
      <strong>${esc(checkpoint.name ?? "checkpoint")}</strong>
      <span title="point ${esc(checkpoint.point_id)}">${esc(checkpoint.point_id)}${checkpoint.pinned ? " / pinned" : ""}</span>
    </div>
    <div class="checkpoint-buttons">
      <button type="button" class="btn ghost small" data-fork-cp="${esc(checkpoint.id)}">Fork</button>
      <button type="button" class="icon-btn" data-delete-cp="${esc(checkpoint.id)}" title="Delete checkpoint" aria-label="Delete checkpoint ${esc(checkpoint.name ?? checkpoint.id)}" style="width:30px;height:30px"><svg viewBox="0 0 20 20"><use href="#i-trash"></use></svg></button>
    </div>
  </div>`).join("");
}

async function handleDrawerClick(event) {
  const actionButton = event.target.closest("[data-action]");
  if (actionButton) {
    await runSandboxAction(actionButton.dataset.action);
    return;
  }
  const forkButton = event.target.closest("[data-fork-cp]");
  if (forkButton) {
    await forkSandbox(forkButton.dataset.forkCp);
    return;
  }
  const deleteCpButton = event.target.closest("[data-delete-cp]");
  if (deleteCpButton) {
    if (!window.confirm("Delete this checkpoint? Any sandbox forked from it is not affected.")) return;
    deleteCpButton.disabled = true;
    try {
      await api("DELETE", `/v1/checkpoints/${encodeURIComponent(deleteCpButton.dataset.deleteCp)}`);
      showToast("Checkpoint deleted.");
      if (state.selectedId) await loadCheckpoints(state.selectedId);
    } catch (error) {
      deleteCpButton.disabled = false;
      showToast(formatError(error), "error");
    }
    return;
  }
  if (event.target.closest("#fork-live-btn")) {
    await forkSandbox(undefined);
  }
}

async function runSandboxAction(action) {
  const sandbox = selectedSandbox();
  if (!sandbox || state.drawerBusy) return;
  if (action === "delete" && !window.confirm(`Delete ${sandboxTitle(sandbox)}? Its machine and network are removed. Checkpoints stay.`)) return;
  state.drawerBusy = true;
  updateDrawer();
  try {
    if (action === "delete") {
      await api("DELETE", `/v1/sandboxes/${encodeURIComponent(sandbox.id)}`);
      showToast(`Deleted ${sandboxTitle(sandbox)}.`);
      closeDrawer();
    } else {
      const { sandbox: updated } = await api("POST", `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/${action}`, { body: {} });
      showToast(`${sandboxTitle(updated)} is now ${updated.state}.`);
    }
    await loadOverview({ quiet: true });
  } catch (error) {
    showToast(formatError(error), "error");
  } finally {
    state.drawerBusy = false;
    updateDrawer();
  }
}

async function handleCheckpointSubmit(event) {
  event.preventDefault();
  if (state.drawerBusy || state.selectedId === null) return;
  const sandboxId = state.selectedId;
  const name = $("checkpoint-name").value.trim();
  const pin = $("checkpoint-pin").checked;
  state.drawerBusy = true;
  updateDrawer();
  try {
    const body = { pin, ...(name === "" ? {} : { name }) };
    const { checkpoint } = await api("POST", `/v1/sandboxes/${encodeURIComponent(sandboxId)}/checkpoints`, { body });
    $("checkpoint-name").value = "";
    $("checkpoint-pin").checked = false;
    showToast(`Checkpoint ${checkpoint.name ?? checkpoint.id} captured${checkpoint.pinned ? " and pinned" : ""}.`);
    if (state.selectedId === sandboxId) await loadCheckpoints(sandboxId);
    await loadOverview({ quiet: true });
  } catch (error) {
    showToast(formatError(error), "error");
  } finally {
    state.drawerBusy = false;
    updateDrawer();
  }
}

async function forkSandbox(checkpointId) {
  if (state.drawerBusy || state.selectedId === null) return;
  const sourceId = state.selectedId;
  state.drawerBusy = true;
  updateDrawer();
  const started = performance.now();
  try {
    const { sandbox } = await api("POST", `/v1/sandboxes/${encodeURIComponent(sourceId)}/fork`, {
      body: { ...(checkpointId === undefined ? {} : { checkpoint_id: checkpointId }) },
      headers: { "Idempotency-Key": `fork-${crypto.randomUUID()}` },
    });
    showToast(`Forked ${sandbox.id.slice(-8)} in ${Math.round(performance.now() - started)} ms on its own network.`);
    await loadOverview({ quiet: true });
    openDrawer(sandbox.id);
  } catch (error) {
    showToast(formatError(error), "error");
  } finally {
    state.drawerBusy = false;
    updateDrawer();
  }
}

// ── wiring ─────────────────────────────────────────────────────────────────────────────────────────────────

function wireEvents() {
  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const key = $("api-key-input").value.trim();
    if (key === "") {
      showFormError($("login-error"), "Enter a tenant API key.");
      return;
    }
    const button = $("login-submit");
    button.disabled = true;
    button.textContent = "Checking key…";
    try {
      await signIn(key);
    } catch (error) {
      showFormError($("login-error"), formatError(error));
      state.key = "";
    } finally {
      button.disabled = false;
      button.textContent = "Enter console";
    }
  });

  $("signout-btn").addEventListener("click", signOut);
  $("refresh-btn").addEventListener("click", async () => {
    const button = $("refresh-btn");
    button.classList.add("spinning");
    await loadOverview();
    if (state.selectedId) await loadCheckpoints(state.selectedId);
    setTimeout(() => button.classList.remove("spinning"), 350);
  });

  $("filter-bar").addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    state.filter = button.dataset.filter;
    if (state.overview) renderSandboxes(state.overview);
  });

  $("sandbox-list").addEventListener("click", (event) => {
    const row = event.target.closest("[data-sandbox-id]");
    if (row) openDrawer(row.dataset.sandboxId);
  });
  $("herd-strip").addEventListener("click", (event) => {
    const pen = event.target.closest("[data-sandbox-id]");
    if (pen) openDrawer(pen.dataset.sandboxId);
  });

  $("launch-form").addEventListener("submit", handleLaunchSubmit);
  $("launch-form").addEventListener("input", () => {
    state.pendingLaunchIdem = null;
  });
  $("launch-form").addEventListener("change", () => {
    state.pendingLaunchIdem = null;
  });
  $("launch-egress").addEventListener("change", () => {
    $("allow-field").hidden = $("launch-egress").value !== "allow";
  });

  $("open-template-btn").addEventListener("click", openTemplateDialog);
  $("dialog-close").addEventListener("click", () => $("template-dialog").close());
  $("dialog-cancel").addEventListener("click", () => $("template-dialog").close());
  $("template-form").addEventListener("submit", handleTemplateSubmit);
  $("template-form").addEventListener("input", () => {
    state.pendingTemplateIdem = null;
  });
  $("template-list").addEventListener("click", handleTemplateListClick);

  $("drawer-close").addEventListener("click", closeDrawer);
  $("drawer-backdrop").addEventListener("click", () => {
    if (state.selectedId !== null) closeDrawer();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("template-dialog").open && state.selectedId !== null) closeDrawer();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.key !== "" && $("app-view").hidden === false && !state.loading) {
      void loadOverview({ quiet: true });
    }
  });
}

async function boot() {
  wireEvents();
  const stored = localStorage.getItem("herd.apiKey");
  if (stored !== null && stored !== "") {
    state.key = stored;
    try {
      const me = await api("GET", "/v1/me");
      state.me = me;
      await loadOverview({ first: true });
      showConsole();
      startPolling();
      return;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        localStorage.removeItem("herd.apiKey");
        showLogin("That saved API key was not accepted. Enter it again.");
        return;
      }
      // Server temporarily unreachable: show console with the stored key and let polling recover.
      state.lastError = formatError(error);
      showConsole();
      renderConnectionBanner();
      startPolling();
      return;
    }
  }
  showLogin();
}

void boot();
