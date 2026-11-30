// Ops page controller: 1/s compact polling, on-demand stack loading.
//
// The status poll (/api/status, no stack bodies) drives dispositions and probe
// tables; stack bodies are fetched only for the single expanded episode via
// /api/episodes/<id>/stacks.  All ordering/staleness rules live in StackStore.

import { StackStore } from "/static/stack_store.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));
const fmt = (ts) => (ts
  ? new Date(ts * 1000).toLocaleTimeString("zh-CN", { hour12: false })
    + "." + String(Math.floor((ts % 1) * 1000)).padStart(3, "0")
  : "—");
const phaseClass = { healthy: "ok", monitoring: "ok", collecting: "warn", restarting: "warn", restart_failed: "bad", error: "bad", stopped: "bad", starting: "warn" };
const phaseText = { healthy: "健康", monitoring: "监控中", collecting: "取栈中", restarting: "重启中", restart_failed: "重启失败", error: "异常", stopped: "已停止", starting: "启动中" };
const dispositionText = { collecting: "采集中", kept: "保留原进程", restarted: "已重启", restart_failed: "重启失败", superseded: "旧进程事件" };
const dispositionClass = { collecting: "collecting", kept: "kept", restarted: "restarted", restart_failed: "restarted", superseded: "late" };
const collectionText = { running: "进行中", done: "已取得", error: "取栈失败", timed_out: "超时未回报" };

const store = new StackStore();
let latestStatus = null;

let toastTimer = null;
function toast(msg, isErr) {
  const el = $("toast");
  el.textContent = msg;
  el.className = "toast show" + (isErr ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = "toast"; }, 3600);
}

async function post(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

$("btn-hang").onclick = async () => {
  try {
    await post("/api/sample/mode", { mode: "hang" });
    toast("样例已切到无响应；下次探测超时后开始限时取栈。");
  } catch (e) { toast("切换失败：" + e.message, true); }
  refresh();
};
$("btn-ok").onclick = async () => {
  try {
    await post("/api/sample/mode", { mode: "ok" });
    toast("样例已恢复响应；若正在采集，新探测成功后保留原进程。");
  } catch (e) { toast("恢复失败：" + e.message, true); }
  refresh();
};
$("btn-delay").onclick = async () => {
  const seconds = parseFloat($("delay").value || "0");
  try {
    await post("/api/report-delay", { seconds });
    toast("取栈回报延迟已设为 " + seconds + "s（只影响之后开始的采集）。");
  } catch (e) { toast("设置失败：" + e.message, true); }
  refresh();
};

function probeRow(p) {
  const cls = p.ok ? "ok" : "bad";
  const stale = p.stale
    ? ' <span class="tag late">旧进程</span>'
    : (p.final ? ' <span class="tag">收尾探测</span>' : "");
  return `<tr>
    <td>${esc(fmt(p.started_at))}</td>
    <td class="${cls}">${p.ok ? "成功" : "失败"}</td>
    <td>${esc(p.error || (p.pid ? "PID " + p.pid : "—"))}${stale}</td>
    <td>${(p.completed_at - p.started_at).toFixed(2)}s</td>
  </tr>`;
}

function stackBlock(s) {
  const lateTag = s.late
    ? '<span class="tag late">迟到 · 只归档到原进程</span>'
    : '<span class="tag" style="color:var(--ok);border-color:#3fb95055">时限内</span>';
  const meta = `#${esc(s.index ?? 0)} · PID ${esc(s.pid)} · gen ${esc(s.generation)} · 采集于 ${esc(fmt(s.captured_at))} · 回报于 ${esc(fmt(s.reported_at))} · 线程 ${esc(s.thread_count)} ${lateTag}`;
  if (s.pending) {
    // Metadata (pid/times) is not filled in for placeholders; show a neutral line.
    return `<div><div class="kv">线程栈 #${esc(s.index ?? 0)} · 正文按需加载中…</div><pre>线程栈正文加载中…</pre></div>`;
  }
  if (s.text) {
    return `<div><div class="kv">${meta}</div><pre>${esc(s.text)}</pre></div>`;
  }
  return `<div><div class="kv">${meta}</div><pre class="bad">${esc(s.error || "未取得线程栈")}</pre></div>`;
}

function renderEpisode(ep) {
  const expanded = store.isExpanded(ep.id);
  const probes = ep.probes.slice().sort((a, b) => a.started_at - b.started_at);
  const probeTable = probes.length ? `<table>
      <thead><tr><th>开始</th><th>结果</th><th>说明</th><th>耗时</th></tr></thead>
      <tbody>${probes.map(probeRow).join("")}</tbody>
    </table>` : '<div class="empty" style="padding:6px 0">采集期间尚无探测回报。</div>';
  let stacksHtml;
  if (!expanded) {
    const count = ep.stacks.length;
    stacksHtml = `<div class="empty" style="padding:6px 0">${
      count ? `已归档 ${count} 份线程栈，展开事件按需加载正文。` : (ep.timed_out ? "时限内未取得线程栈。" : "取栈尚未回报…")
    }</div>`;
  } else {
    const entries = store.viewEntries(ep);
    stacksHtml = entries.length
      ? entries.map(stackBlock).join("")
      : `<div class="empty" style="padding:6px 0">${ep.timed_out ? "时限内未取得线程栈。" : "取栈尚未回报…"}</div>`;
  }
  const disp = `<span class="tag ${dispositionClass[ep.disposition] || ""}">${esc(dispositionText[ep.disposition] || ep.disposition)}</span>`;
  return `<div class="episode" data-episode-id="${ep.id}">
    <div class="episode-head clickable" role="button" tabindex="0" aria-expanded="${expanded}">
      <strong>#${ep.id} ${esc(ep.cause)}</strong>
      ${disp}
      <span class="kv"><span>原进程 <b>PID ${esc(ep.pid)}</b></span><span>gen <b>${esc(ep.generation)}</b></span>
        <span>触发 <b>${esc(fmt(ep.triggered_at))}</b></span><span>时限 <b>${ep.collection_timeout}s</b></span>
        <span>取栈 <b>${esc(collectionText[ep.collection_status] || ep.collection_status)}</b>${ep.timed_out ? "（到时未回报）" : ""}</span></span>
      <span class="chev">${expanded ? "▾" : "▸"}</span>
    </div>
    <div class="episode-body"${expanded ? "" : ' hidden'}>
      <div class="kv" style="color:var(--text)">处置：<b>${esc(ep.reason)}</b></div>
      <div>
        <div class="kv" style="margin-bottom:6px">采集期间探测（继续探测，不被取栈阻塞）</div>
        ${probeTable}
      </div>
      <div>
        <div class="kv" style="margin-bottom:6px">实际取得的线程栈（点开时按需加载，轮询不带正文）</div>
        ${stacksHtml}
      </div>
    </div>
  </div>`;
}

function render(data) {
  const w = data.worker;
  $("pid").textContent = w ? "PID " + w.pid : "—";
  $("pid-sub").textContent = w
    ? `gen ${w.generation} · 端口 ${w.port} · 启动 ${fmt(w.started_at)} · ${w.alive ? "存活" : "已退出"}`
    : (data.last_error || "样例进程不可用");
  const phase = data.phase;
  $("phase").className = "pill " + (phaseClass[phase] || "");
  $("phase").innerHTML = `<span class="dot"></span><span>${esc(phaseText[phase] || phase)}</span>`;
  $("phase-sub").textContent = data.last_error ? "最近错误：" + data.last_error : "";

  const lp = data.last_probe;
  if (lp) {
    $("probe").className = "metric small " + (lp.ok ? "ok" : "bad");
    $("probe").textContent = lp.ok ? "成功" : "超时/失败";
    $("probe-sub").textContent = `${fmt(lp.started_at)} · ${lp.error || ("PID " + lp.pid)} · ${(lp.completed_at - lp.started_at).toFixed(2)}s`;
  } else {
    $("probe").className = "metric small";
    $("probe").textContent = "—";
    $("probe-sub").textContent = "";
  }

  $("gen").textContent = "gen " + data.generation;
  const cfg = data.config;
  $("gen-sub").textContent = `探测 ${cfg.probe_timeout}s / ${cfg.probe_interval}s · 取栈限时 ${cfg.collection_timeout}s · 回报延迟 ${data.report_delay}s · ${cfg.py_spy ? "py-spy 就绪" : "无 py-spy"}`;
  $("delay").value = data.report_delay;

  const box = $("episodes");
  if (!data.episodes.length) {
    box.innerHTML = '<div class="empty">尚无事件。点击「让样例失去响应」，下次探测超时后会开始限时取栈。</div>';
  } else {
    box.innerHTML = data.episodes.map(renderEpisode).join("");
  }
  $("foot").textContent = "服务器时间 " + new Date(data.server_time * 1000).toLocaleString("zh-CN", { hour12: false });
}

$("episodes").addEventListener("click", (event) => {
  const head = event.target.closest(".episode-head");
  if (!head) return;
  const card = head.closest(".episode");
  const id = Number(card.dataset.episodeId);
  let need = null;
  if (store.isExpanded(id)) {
    store.collapse(id);
  } else {
    // expand() returns the fetch descriptor (and reserves the in-flight
    // token); use it directly rather than polling again.
    need = store.expand(id);
  }
  if (latestStatus) render(latestStatus);
  if (need) void fetchStacks(need);
});
$("episodes").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const head = event.target.closest && event.target.closest(".episode-head");
  if (!head) return;
  event.preventDefault();
  head.click();
});

async function fetchStacks(need) {
  let payload;
  try {
    const res = await fetch(`/api/episodes/${need.id}/stacks?since=${need.since}`, { cache: "no-store" });
    if (res.status === 404) {
      payload = { notFound: true, service_id: store.serviceId };
    } else {
      const body = await res.json();
      if (!res.ok || body.ok === false) throw new Error(body.error || ("HTTP " + res.status));
      payload = body;
    }
  } catch (e) {
    // Network hiccup: release the in-flight slot so the next 1/s poll retries,
    // instead of wedging the expanded card.
    store.fail(need.id, need.token);
    toast("线程栈详情请求失败，将在下个轮询重试：" + e.message, true);
    return;
  }
  const renderedId = store.receiveDetail(need.id, need.token, payload);
  if (renderedId !== null && latestStatus) render(latestStatus);
}

async function refresh() {
  try {
    const res = await fetch("/api/status", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    store.syncStatus(data);
    latestStatus = data;
    render(data);
    const need = store.poll();
    if (need) await fetchStacks(need);
  } catch (e) {
    $("foot").textContent = "状态刷新失败：" + e.message;
  }
}

void refresh();
setInterval(refresh, 1000);
