// Pi Web Frontend - browser logic.
// Connects to the backend via SSE (events) and fetch (commands).

const $ = (id) => document.getElementById(id);

const state = {
  cwd: "",
  running: false,
  busy: false,
  // Current streaming assistant message element (null while idle).
  currentAssistantEl: null,
  // Map toolCallId -> { toolName, argsText, el } for live tool updates.
  tools: new Map(),
  // Accumulated log entries for each tab.
  timeline: [],
  payloads: [],
  raw: [],
  activeTab: "timeline",
  models: [],
};

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------
function connectSSE() {
  const es = new EventSource("/sse/events");
  es.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleBackendEvent(msg);
  };
  es.onerror = () => {
    setStatus(false);
    // EventSource auto-reconnects.
  };
}

function handleBackendEvent(msg) {
  const { channel, data } = msg;
  pushRaw(channel, data);

  if (channel === "process") {
    setStatus(!!data.running);
    if (data.cwd) { state.cwd = data.cwd; $("cwd-input").value = data.cwd; }
    if (data.running) {
      // Fresh process: reset streaming state, fetch state + messages.
      state.currentAssistantEl = null;
      state.tools.clear();
      fetchState();
      fetchMessages();
      loadModels();
    }
    return;
  }

  if (channel === "extension-event") {
    handleExtensionEvent(data);
    return;
  }

  if (channel === "agent-event") {
    handleAgentEvent(data);
    return;
  }
}

// ---------------------------------------------------------------------------
// Agent events (from RPC stream)
// ---------------------------------------------------------------------------
function handleAgentEvent(ev) {
  switch (ev.type) {
    case "agent_start":
      state.busy = true;
      setBusy(true);
      pushTimeline("agent", "agent_start", "开始运行 (agent_start)");
      break;

    case "agent_end":
      state.busy = false;
      setBusy(false);
      state.currentAssistantEl = null;
      state.tools.clear();
      pushTimeline("agent", "agent_end", `结束运行 (agent_end)${ev.willRetry ? " · 将重试" : ""}`);
      break;

    case "turn_start":
      pushTimeline("turn", "turn_start", "新一轮 (turn_start)");
      break;

    case "turn_end":
      pushTimeline("turn", "turn_end", `轮次结束 (turn_end)${ev.toolResults ? ` · 工具结果 ${ev.toolResults.length} 条` : ""}`);
      break;

    case "message_start": {
      const m = ev.message;
      if (m.role === "assistant") {
        const el = addMessage("assistant", "");
        state.currentAssistantEl = el;
      } else {
        renderMessage(m);
      }
      pushTimeline("msg", "message_start", `消息开始 (${m.role})`);
      break;
    }

    case "message_update": {
      const m = ev.message;
      const e = ev.assistantMessageEvent;
      if (state.currentAssistantEl && m.role === "assistant") {
        updateAssistantMessage(state.currentAssistantEl, m, e);
      }
      break;
    }

    case "message_end": {
      const m = ev.message;
      if (state.currentAssistantEl && m.role === "assistant") {
        // Final render to ensure complete content.
        renderAssistantInto(state.currentAssistantEl, m);
        state.currentAssistantEl = null;
      }
      pushTimeline("msg", "message_end", `消息完成 (${m.role})`);
      break;
    }

    case "tool_execution_start": {
      const argText = safeStringify(ev.args);
      state.tools.set(ev.toolCallId, { toolName: ev.toolName, argsText: argText });
      pushTimeline("tool", "tool_execution_start", `调用工具: ${ev.toolName}`, argText);
      break;
    }

    case "tool_execution_update":
      // Partial results; keep timeline light.
      break;

    case "tool_execution_end": {
      const entry = state.tools.get(ev.toolCallId);
      const name = entry?.toolName || ev.toolName;
      const resText = ev.result ? safeStringify(ev.result) : "";
      pushTimeline("tool", "tool_execution_end", `工具完成: ${name}${ev.isError ? " (错误)" : ""}`, resText);
      state.tools.delete(ev.toolCallId);
      break;
    }

    case "compaction_start":
      pushTimeline("agent", "compaction_start", `压缩上下文 (${ev.reason})`);
      break;
    case "compaction_end":
      pushTimeline("agent", "compaction_end", `压缩完成${ev.errorMessage ? ` · 错误: ${ev.errorMessage}` : ""}`);
      break;

    case "queue_update":
      // Steering / follow-up queue; not shown in timeline.
      break;

    case "auto_retry_start":
      pushTimeline("agent", "auto_retry_start", `自动重试 ${ev.attempt}/${ev.maxAttempts}`);
      break;

    default:
      pushTimeline("msg", ev.type, ev.type);
  }
}

// ---------------------------------------------------------------------------
// Extension events (LLM payloads etc.)
// ---------------------------------------------------------------------------
function handleExtensionEvent(ev) {
  if (!ev || !ev.kind) return;
  const ts = fmtTime(ev.ts);
  switch (ev.kind) {
    case "before_agent_start": {
      const d = ev.data || {};
      addPayload("before_agent_start", `用户输入 → ${truncate(d.prompt, 60)}`, {
        prompt: d.prompt,
        systemPrompt: d.systemPrompt,
      }, ts, { systemPrompt: d.systemPrompt });
      pushTimeline("turn", "before_agent_start", `组装系统提示词 + 用户输入 (${(d.systemPrompt || "").length} 字符)`, d.prompt);
      break;
    }
    case "context": {
      const d = ev.data || {};
      addPayload("context", `内部消息历史 (${d.messageCount} 条)`, d.messages, ts);
      break;
    }
    case "before_provider_request": {
      const d = ev.data || {};
      addPayload("before_provider_request", `发送给 LLM 的完整请求`, d.payload, ts);
      pushTimeline("agent", "before_provider_request", `发给 LLM provider (${estimateSize(d.payload)})`);
      break;
    }
    case "after_provider_response": {
      const d = ev.data || {};
      pushTimeline("agent", "after_provider_response", `provider 响应 HTTP ${d.status}`);
      break;
    }
    case "session_start":
      pushTimeline("agent", "session_start", `会话启动 (${ev.data?.cwd || ""})`);
      break;
    default:
      addPayload(ev.kind, ev.kind, ev.data, ts);
  }
}

// ---------------------------------------------------------------------------
// Message rendering
// ---------------------------------------------------------------------------
function addMessage(role, text) {
  const wrap = document.createElement("div");
  wrap.className = `msg msg-${role}`;
  const roleEl = document.createElement("div");
  roleEl.className = "msg-role";
  roleEl.textContent = ({ user: "你", assistant: "Pi", tool: "工具", error: "错误" })[role] || role;
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = text;
  wrap.appendChild(roleEl);
  wrap.appendChild(body);
  const cont = $("messages");
  cont.appendChild(wrap);
  cont.scrollTop = cont.scrollHeight;
  return { wrap, body };
}

function renderMessage(m) {
  const role = m.role === "toolResult" ? "tool" : m.role;
  const text = extractText(m);
  const el = addMessage(role === "user" ? "user" : role, text);
  if (role === "tool") el.wrap.classList.add("msg-tool");
  return el;
}

function renderAssistantInto(el, m) {
  const text = extractText(m);
  el.body.innerHTML = "";
  el.body.appendChild(formatContent(text, m));
  $("messages").scrollTop = $("messages").scrollHeight;
}

function updateAssistantMessage(el, m, e) {
  // Re-render from the authoritative message object for correctness.
  renderAssistantInto(el, m);
}

function extractText(m) {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((c) => {
      if (typeof c === "string") return c;
      if (c.type === "text") return c.text;
      if (c.type === "thinking") return "";
      if (c.type === "toolCall") return `[调用工具 ${c.toolName}(${safeStringify(c.args)})]`;
      if (c.type === "image") return "[image]";
      return safeStringify(c);
    }).join("");
  }
  return safeStringify(m.content);
}

function formatContent(text, m) {
  // Show thinking blocks separately if present.
  const thinking = Array.isArray(m?.content) ? m.content.filter((c) => c && c.type === "thinking").map((c) => c.text).join("\n") : "";
  const frag = document.createDocumentFragment();
  if (thinking) {
    const t = document.createElement("div");
    t.className = "msg-thinking";
    t.textContent = "💭 " + thinking;
    frag.appendChild(t);
  }
  const pre = document.createElement("div");
  pre.textContent = text;
  frag.appendChild(pre);
  return frag;
}

// ---------------------------------------------------------------------------
// Log panel
// ---------------------------------------------------------------------------
function pushRaw(channel, data) {
  state.raw.push({ ts: Date.now(), channel, data });
  if (state.raw.length > 2000) state.raw.shift();
  if (state.activeTab === "raw") renderRaw();
}

function pushTimeline(cls, type, label, detail) {
  state.timeline.push({ ts: Date.now(), cls, type, label, detail });
  if (state.timeline.length > 2000) state.timeline.shift();
  if (state.activeTab === "timeline") renderTimeline();
}

function addPayload(kind, title, data, ts, opts = {}) {
  state.payloads.push({ kind, title, data, ts, opts });
  if (state.payloads.length > 500) state.payloads.shift();
  if (state.activeTab === "payloads") renderPayloads();
}

function renderTimeline() {
  const el = $("log-timeline");
  if (state.timeline.length === 0) { el.innerHTML = '<div class="empty-hint">尚无执行事件。发送消息后，Pi 的 harness 执行流程会出现在这里。</div>'; return; }
  el.innerHTML = "";
  for (const item of state.timeline) {
    const row = document.createElement("div");
    row.className = `tl-item tl-${item.cls}`;
    row.innerHTML = `<span class="tl-time">${fmtTime(item.ts)}</span><span class="tl-type">${escapeHtml(item.label)}</span>` +
      (item.detail ? `<div class="tl-args">${escapeHtml(truncate(item.detail, 400))}</div>` : "");
    el.appendChild(row);
  }
  el.scrollTop = el.scrollHeight;
}

function renderPayloads() {
  const el = $("log-payloads");
  if (state.payloads.length === 0) { el.innerHTML = '<div class="empty-hint">尚无 LLM 请求。每次发给模型的完整提示词（系统提示词、消息、工具定义）会出现在这里。</div>'; return; }
  el.innerHTML = "";
  for (const p of state.payloads) {
    const card = document.createElement("div");
    card.className = "payload-card";
    const head = document.createElement("div");
    head.className = "payload-head";
    head.innerHTML = `<span class="payload-kind">${escapeHtml(p.kind)}</span><span class="payload-meta">${escapeHtml(p.title)} · ${fmtTime(p.ts)}</span>`;
    const body = document.createElement("div");
    body.className = "payload-body";
    if (p.opts.systemPrompt != null) {
      const lbl = document.createElement("div");
      lbl.style.cssText = "font-size:11px;color:var(--muted);margin-bottom:4px";
      lbl.textContent = "系统提示词 (system prompt):";
      const sp = document.createElement("div");
      sp.className = "sysprompt";
      sp.textContent = p.opts.systemPrompt || "(空)";
      body.appendChild(lbl);
      body.appendChild(sp);
      const lbl2 = document.createElement("div");
      lbl2.style.cssText = "font-size:11px;color:var(--muted);margin:8px 0 4px";
      lbl2.textContent = "完整数据:";
      body.appendChild(lbl2);
    }
    const pre = document.createElement("pre");
    pre.textContent = safeStringify(p.data, 2);
    body.appendChild(pre);
    head.onclick = () => card.classList.toggle("open");
    card.appendChild(head);
    card.appendChild(body);
    el.appendChild(card);
  }
  el.scrollTop = el.scrollHeight;
}

function renderRaw() {
  const el = $("log-raw");
  if (state.raw.length === 0) { el.innerHTML = '<div class="empty-hint">尚无原始事件。</div>'; return; }
  el.innerHTML = "";
  const frag = document.createDocumentFragment();
  for (const item of state.raw) {
    const row = document.createElement("div");
    row.className = "raw-line";
    row.innerHTML = `<span class="raw-chan">[${fmtTime(item.ts)}][${item.channel}]</span> ${escapeHtml(truncate(safeStringify(item.data), 500))}`;
    frag.appendChild(row);
  }
  el.appendChild(frag);
  el.scrollTop = el.scrollHeight;
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
  $(`log-${tab}`).classList.add("active");
  if (tab === "timeline") renderTimeline();
  if (tab === "payloads") renderPayloads();
  if (tab === "raw") renderRaw();
}

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------
async function api(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

async function fetchState() {
  const r = await api("/api/state");
  if (r.running) { setStatus(true); if (r.cwd) { state.cwd = r.cwd; $("cwd-input").value = r.cwd; } }
  else setStatus(false);
  if (r.state && r.state.model) {
    // Could reflect model in select; left as-is.
  }
}

async function fetchMessages() {
  try {
    const r = await api("/api/messages");
    $("messages").innerHTML = "";
    if (Array.isArray(r.messages)) {
      for (const m of r.messages) renderMessage(m);
    }
  } catch { /* ignore */ }
}

async function loadModels() {
  try {
    const r = await api("/api/models");
    const sel = $("model-select");
    sel.innerHTML = "";
    state.models = r.models || [];
    for (const m of state.models) {
      const opt = document.createElement("option");
      opt.value = `${m.provider}/${m.id}`;
      opt.textContent = `${m.provider}/${m.id}`;
      sel.appendChild(opt);
    }
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------
function setStatus(running) {
  state.running = running;
  const dot = $("status-dot");
  dot.className = "dot " + (running ? "dot-on" : "dot-off");
  $("abort-btn").disabled = !running;
}

function setBusy(busy) {
  state.busy = busy;
  const dot = $("status-dot");
  if (state.running) dot.className = "dot " + (busy ? "dot-busy" : "dot-on");
  $("send-btn").disabled = false;
  $("abort-btn").disabled = !busy;
}

function safeStringify(v, indent) {
  try { return JSON.stringify(v, null, indent); } catch { return String(v); }
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function truncate(s, n) { s = String(s ?? ""); return s.length > n ? s.slice(0, n) + "…" : s; }
function fmtTime(ts) { const d = new Date(ts || Date.now()); return d.toTimeString().slice(0, 8); }
function estimateSize(v) { try { return `${(JSON.stringify(v).length / 1024).toFixed(1)} KB`; } catch { return "?"; } }

// ---------------------------------------------------------------------------
// Wire up controls
// ---------------------------------------------------------------------------
$("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("input");
  const msg = input.value.trim();
  if (!msg) return;
  if (!state.running) { alert("Pi 进程未运行，请先设置工作目录。"); return; }
  input.value = "";
  addMessage("user", msg);
  const r = await api("/api/prompt", { message: msg });
  if (r.error) addMessage("error", r.error);
});

$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
});

$("cwd-apply").addEventListener("click", async () => {
  const cwd = $("cwd-input").value.trim();
  if (!cwd) return;
  if (!confirm(`切换工作目录到？\n${cwd}\n\n这将重启 Pi 子进程（当前对话会切换到新目录的会话）。`)) return;
  const r = await api("/api/cwd", { cwd });
  if (r.error) alert(r.error);
});

$("cwd-pick").addEventListener("click", () => {
  alert("由于浏览器安全限制，无法直接选择文件夹。\n请直接在输入框中粘贴或输入工作目录的绝对路径，然后点击「切换」。");
});

$("new-session-btn").addEventListener("click", async () => {
  if (!state.running) { alert("Pi 进程未运行。"); return; }
  if (!confirm("新建对话？当前上下文将不再显示（会话仍保存在磁盘，可恢复）。")) return;
  const r = await api("/api/new-session");
  if (r.error) { alert(r.error); return; }
  $("messages").innerHTML = "";
  state.timeline = []; state.payloads = []; state.raw = [];
  renderTimeline(); renderPayloads(); renderRaw();
});

$("abort-btn").addEventListener("click", async () => {
  const r = await api("/api/abort");
  if (r.error) alert(r.error);
});

$("model-select").addEventListener("change", async (e) => {
  const [provider, ...rest] = e.target.value.split("/");
  const modelId = rest.join("/");
  const r = await api("/api/set-model", { provider, modelId });
  if (r.error) alert(r.error);
});

$("log-toggle").addEventListener("click", () => {
  $("log-panel").classList.toggle("collapsed");
});

document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));

$("log-clear").addEventListener("click", () => {
  state.timeline = []; state.payloads = []; state.raw = [];
  renderTimeline(); renderPayloads(); renderRaw();
});

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
connectSSE();
fetchState();
renderTimeline();
renderPayloads();
renderRaw();
