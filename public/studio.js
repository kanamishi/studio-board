import { connect, hashParams, el, toast, copy, ago, fmtDate, COLUMN_LABELS, renderNotes, ICE_SERVERS } from "/common.js";

const { s: studioId, k: adminKey } = hashParams();
if (!studioId || !adminKey) {
  document.body.replaceChildren(el("main", { class: "center" }, el("div", { class: "hero" },
    el("h1", {}, "This link is incomplete"), el("a", { href: "/" }, "Go to the start page"))));
  throw new Error("missing link params");
}
localStorage.setItem("studioLink", `/studio#s=${studioId}&k=${adminKey}`);

const $ = (id) => document.getElementById(id);
let state = null; // { meta, cards, viewers, you }
let openCardId = null;
let filter = "";

const sock = connect(studioId, { role: "artist", key: adminKey }, {
  onMessage(msg) {
    if (msg.t === "state") {
      state = msg;
      render();
      syncPeers();
    } else if (msg.t === "signal") onSignal(msg.from, msg.data);
    else if (msg.t === "error") toast(msg.error);
  },
  onStatus(s, reason) {
    $("conn").textContent = s === "online" ? "" : s === "denied" ? `Access denied: ${reason}` : "Reconnecting…";
    if (s === "denied") document.querySelector(".wrap").style.opacity = ".3";
  },
});
const op = (o) => sock.send({ t: "op", op: o });

const clientLink = (card) => `${location.origin}/view#s=${studioId}&c=${card.id}&k=${card.clientKey}`;

// ---------- rendering ----------
function render() {
  const { meta, cards } = state;
  document.title = `${meta.name} · Studio`;
  if (document.activeElement !== $("studioName")) $("studioName").value = meta.name;

  const pill = $("statusPill");
  const label = { working: "Working", break: "On a break", offline: "Offline" }[meta.status];
  const liveLabel = meta.incognito ? "incognito" : "live";
  pill.replaceChildren(el("span", { class: `dot ${meta.live && !meta.incognito ? "live" : meta.status}` }), el("span", {}, meta.live ? `${label} · ${liveLabel}` : label));

  for (const b of $("statusSeg").children) b.classList.toggle("on", b.dataset.v === meta.status);
  fillSelect($("activeCard"), cards, meta.activeCardId, "Nothing specific");
  if (document.activeElement !== $("stage")) $("stage").value = meta.stage;
  $("discreet").checked = meta.discreet;

  if (!sharing) fillSelect($("streamCard"), cards.filter((c) => c.column !== "done"), $("streamCard").value || meta.activeCardId, null);
  renderStreamInfo();
  renderBoard();
  if (openCardId) updateDrawer();
}

function fillSelect(select, cards, value, emptyLabel) {
  if (document.activeElement === select) return;
  const opts = [];
  if (emptyLabel !== null) opts.push(el("option", { value: "" }, emptyLabel));
  else if (!cards.length) opts.push(el("option", { value: "" }, "Create a project first"));
  for (const c of cards) opts.push(el("option", { value: c.id }, c.title));
  select.replaceChildren(...opts);
  select.value = cards.some((c) => c.id === value) ? value : emptyLabel !== null ? "" : cards[0]?.id ?? "";
}

function viewersOf(cardId) {
  return state.viewers.filter((v) => v.cardId === cardId).length;
}

function renderStreamInfo() {
  const info = $("streamInfo");
  const m = state.meta;
  let text;
  if (sharing && m.live && m.streamerId === state.you) {
    const card = state.cards.find((c) => c.id === m.streamCardId);
    const n = viewersOf(m.streamCardId);
    text = `Live for "${card?.title}" · ${n ? `${n} watching` : "nobody watching yet"}`;
  } else if (m.live) {
    text = "Streaming from another tab or device.";
  } else {
    text = "Only the client of the chosen project can watch.";
  }
  if (m.incognito) text += m.live ? " · Incognito is on, so they see a pause screen." : " · Incognito is on: turn it off when you want them to see.";
  info.textContent = text;
}

function renderBoard() {
  const board = $("board");
  const q = filter.toLowerCase();
  board.replaceChildren(
    ...Object.entries(COLUMN_LABELS).map(([col, label]) => {
      const list = state.cards.filter((c) => c.column === col && (!q || c.title.toLowerCase().includes(q) || c.tag.toLowerCase().includes(q)));
      const cardsEl = el("div", { class: "cards" }, list.map(cardEl));
      const colEl = el("div", { class: "col", "data-col": col }, el("div", { class: "col-head" }, el("span", {}, label), el("span", { class: "count" }, list.length)), cardsEl);
      wireDrop(colEl, cardsEl, col);
      return colEl;
    })
  );
}

function cardEl(card) {
  const m = state.meta;
  const watching = viewersOf(card.id);
  const lastClientNote = [...card.notes].reverse().find((n) => n.from === "client");
  const unread = card.notes.length && card.notes[card.notes.length - 1].from === "client";
  const node = el("div", { class: "card" + (m.activeCardId === card.id ? " active" : ""), draggable: "true", "data-id": card.id },
    card.tag && el("span", { class: "tag" }, card.tag),
    el("div", { class: "title" }, card.title),
    el("div", { class: "bar" }, el("i", { style: `width:${card.progress}%` })),
    el("div", { class: "meta" },
      el("span", {}, card.stages.length ? `${card.stages.filter((s) => s.done).length}/${card.stages.length} stages` : "No stages"),
      el("span", {}, `${card.progress}%`)),
    el("div", { class: "meta" },
      el("span", {}, card.due ? `Due ${fmtDate(card.due)}` : `Updated ${ago(card.updatedAt)}`),
      watching ? el("span", { class: "badge" }, `● ${watching} watching`) : unread ? el("span", { class: "badge" }, "New message") : lastClientNote ? el("span", {}, "💬") : null),
    el("div", { class: "actions" },
      el("button", { class: "btn small", onclick: (e) => { e.stopPropagation(); copy(clientLink(card), "Client link copied"); } }, "Copy client link"),
      el("button", { class: "btn small", onclick: (e) => { e.stopPropagation(); openDrawer(card.id); } }, "Open"))
  );
  node.addEventListener("dblclick", () => openDrawer(card.id));
  node.addEventListener("dragstart", (e) => {
    e.dataTransfer.setData("text/plain", card.id);
    e.dataTransfer.effectAllowed = "move";
    node.classList.add("dragging");
  });
  node.addEventListener("dragend", () => node.classList.remove("dragging"));
  return node;
}

function wireDrop(colEl, cardsEl, col) {
  colEl.addEventListener("dragover", (e) => { e.preventDefault(); colEl.classList.add("drop"); });
  colEl.addEventListener("dragleave", (e) => { if (!colEl.contains(e.relatedTarget)) colEl.classList.remove("drop"); });
  colEl.addEventListener("drop", (e) => {
    e.preventDefault();
    colEl.classList.remove("drop");
    const id = e.dataTransfer.getData("text/plain");
    if (!id) return;
    // index among the column's cards (excluding the dragged one), based on pointer Y
    const others = [...cardsEl.children].filter((c) => c.dataset.id !== id);
    let index = others.findIndex((c) => e.clientY < c.getBoundingClientRect().top + c.offsetHeight / 2);
    if (index < 0) index = others.length;
    if (filter) index = undefined; // filtered view: just append
    op({ op: "moveCard", id, column: col, index });
  });
}

// ---------- drawer ----------
function openDrawer(id) {
  openCardId = id;
  const card = state.cards.find((c) => c.id === id);
  if (!card) return;
  const d = $("drawer");
  d.replaceChildren(
    el("div", { class: "row", style: "justify-content:space-between" },
      el("h2", { style: "margin:0;font-size:15px" }, "Project"),
      el("button", { class: "btn small", onclick: closeDrawer }, "Close")),
    el("label", { class: "field" }, "Title", el("input", { id: "dTitle", maxlength: 120, onchange: (e) => op({ op: "updateCard", id, title: e.target.value }) })),
    el("div", { class: "row", style: "flex-wrap:nowrap" },
      el("label", { class: "field", style: "flex:1" }, "Tag", el("input", { id: "dTag", maxlength: 40, placeholder: "e.g. Live2D rig", onchange: (e) => op({ op: "updateCard", id, tag: e.target.value }) })),
      el("label", { class: "field", style: "flex:1" }, "Due date", el("input", { id: "dDue", type: "date", onchange: (e) => op({ op: "updateCard", id, due: e.target.value }) }))),
    el("div", { class: "stack" },
      el("h2", {}, "Stages"),
      el("div", { class: "stages", id: "dStages" }),
      el("form", { class: "row", style: "flex-wrap:nowrap", onsubmit: (e) => {
        e.preventDefault();
        const input = e.target.elements.stage;
        if (input.value.trim()) op({ op: "addStage", id, title: input.value });
        input.value = "";
      } }, el("input", { name: "stage", maxlength: 80, placeholder: "Add a stage, e.g. Sketch" }), el("button", { class: "btn" }, "Add"))),
    el("div", { class: "stack" },
      el("h2", {}, "Messages with this client"),
      el("div", { class: "notes", id: "dNotes" }),
      el("form", { class: "row", style: "flex-wrap:nowrap", onsubmit: (e) => {
        e.preventDefault();
        const input = e.target.elements.note;
        if (input.value.trim()) op({ op: "note", id, text: input.value });
        input.value = "";
      } }, el("input", { name: "note", maxlength: 1000, placeholder: "Write to the client…" }), el("button", { class: "btn" }, "Send"))),
    el("div", { class: "stack" },
      el("h2", {}, "Client link"),
      el("div", { class: "row" },
        el("button", { class: "btn", onclick: () => copy(clientLink(state.cards.find((c) => c.id === id)), "Client link copied") }, "Copy client link"),
        el("a", { class: "btn", id: "dPreview", target: "_blank", rel: "noopener" }, "Open as client"),
        el("button", { class: "btn", onclick: () => {
          if (confirm("Make a new client link? The old link stops working immediately.")) op({ op: "rotateLink", id });
        } }, "Reset link"))),
    el("div", {}, el("button", { class: "btn danger", onclick: () => {
      if (confirm(`Delete "${card.title}"? This cannot be undone.`)) { op({ op: "deleteCard", id }); closeDrawer(); }
    } }, "Delete project"))
  );
  $("backdrop").classList.add("open");
  d.classList.add("open");
  updateDrawer();
}

function updateDrawer() {
  const card = state.cards.find((c) => c.id === openCardId);
  if (!card) return closeDrawer();
  const set = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  set("dTitle", card.title);
  set("dTag", card.tag);
  set("dDue", card.due);
  $("dPreview").href = clientLink(card);
  $("dStages").replaceChildren(
    ...card.stages.map((s) =>
      el("label", { class: "stage" + (s.done ? " done" : "") },
        el("input", { type: "checkbox", checked: s.done, onchange: () => op({ op: "toggleStage", id: card.id, stageId: s.id }) }),
        el("span", {}, s.title),
        el("button", { class: "x", title: "Remove stage", onclick: (e) => { e.preventDefault(); op({ op: "removeStage", id: card.id, stageId: s.id }); } }, "✕")))
  );
  if (!card.stages.length) $("dStages").append(el("div", { class: "muted small" }, "No stages yet. Progress is based on finished stages."));
  renderNotes($("dNotes"), card.notes, "artist");
}

function closeDrawer() {
  openCardId = null;
  $("drawer").classList.remove("open");
  $("backdrop").classList.remove("open");
}

// ---------- controls ----------
$("backdrop").addEventListener("click", closeDrawer);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });
$("studioName").addEventListener("change", (e) => op({ op: "setStudio", name: e.target.value }));
$("statusSeg").addEventListener("click", (e) => { if (e.target.dataset.v) op({ op: "setStudio", status: e.target.dataset.v }); });
$("activeCard").addEventListener("change", (e) => op({ op: "setStudio", activeCardId: e.target.value || null }));
$("stage").addEventListener("change", (e) => op({ op: "setStudio", stage: e.target.value }));
$("stage").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
$("discreet").addEventListener("change", (e) => op({ op: "setStudio", discreet: e.target.checked }));
$("search").addEventListener("input", (e) => { filter = e.target.value; renderBoard(); });
$("copyMine").addEventListener("click", () => copy(location.href, "Your private artist link was copied. Don't share it."));
$("newCard").addEventListener("click", () => {
  const title = prompt("Project name (for example the client's name and what you're making):");
  if (title && title.trim()) op({ op: "createCard", title, tag: "" });
});
setInterval(() => state && renderBoard(), 60000); // refresh "updated x min ago"

// ---------- streaming (artist side) ----------
let sharing = null; // MediaStream
let streamConfirmed = false; // server has acknowledged this tab as the streamer
const peers = new Map(); // viewerId -> RTCPeerConnection

// Two presets. Both cap the capture size: encoding a full 4K screen is the main cause of lag.
const QUALITY = {
  smooth: { hint: "motion", degradation: "maintain-framerate", width: 1920, height: 1080, fps: 30, bitrate: 4_000_000 },
  sharp: { hint: "detail", degradation: "maintain-resolution", width: 2560, height: 1440, fps: 30, bitrate: 6_000_000 },
};
let quality = localStorage.getItem("streamQuality") === "sharp" ? "sharp" : "smooth";
const preset = () => QUALITY[quality];
const incognito = () => !!state?.meta.incognito;
let incognitoLocal = null; // set on click so frames stop before the server answers

$("qualitySeg").addEventListener("click", async (e) => {
  const v = e.target.dataset.v;
  if (!v || v === quality) return;
  quality = v;
  localStorage.setItem("streamQuality", v);
  renderStreamControls();
  if (!sharing) return;
  const track = sharing.getVideoTracks()[0];
  const p = preset();
  if ("contentHint" in track) track.contentHint = p.hint;
  await track.applyConstraints(captureConstraints(p)).catch(() => {});
  for (const pc of peers.values()) for (const s of pc.getSenders()) tuneSender(s);
});

$("incognitoBtn").addEventListener("click", () => {
  const on = !(incognitoLocal ?? incognito());
  incognitoLocal = on;
  applyIncognito(); // stop or resume frames right away, on this device
  op({ op: "setIncognito", on });
  renderStreamControls();
});

function captureConstraints(p) {
  return { width: { max: p.width }, height: { max: p.height }, frameRate: { ideal: p.fps, max: p.fps } };
}

function renderStreamControls() {
  const hidden = incognitoLocal ?? incognito();
  for (const b of $("qualitySeg").children) b.classList.toggle("on", b.dataset.v === quality);
  const btn = $("incognitoBtn");
  btn.setAttribute("aria-pressed", String(hidden));
  btn.textContent = hidden ? "👀 Show my screen again" : "🙈 Go incognito";
  $("incognitoVeil").classList.toggle("hidden", !hidden);
}

// While incognito, every client connection sends nothing (no frames leave this computer),
// but stays open so the picture comes back instantly.
function applyIncognito() {
  if (!sharing) return;
  const track = (incognitoLocal ?? incognito()) ? null : sharing.getVideoTracks()[0];
  for (const pc of peers.values()) for (const s of pc.getSenders()) if (s.track !== track) s.replaceTrack(track).catch(() => {});
}

$("shareBtn").addEventListener("click", async () => {
  const cardId = $("streamCard").value;
  if (!cardId) return toast("Create a project first");
  const p = preset();
  try {
    sharing = await navigator.mediaDevices.getDisplayMedia({ video: captureConstraints(p), audio: false });
  } catch {
    return; // user cancelled the picker
  }
  const track = sharing.getVideoTracks()[0];
  if ("contentHint" in track) track.contentHint = p.hint;
  track.addEventListener("ended", stopSharing);
  $("preview").srcObject = sharing;
  $("previewWrap").classList.remove("hidden");
  $("shareBtn").classList.add("hidden");
  $("stopBtn").classList.remove("hidden");
  $("streamCard").disabled = true;
  op({ op: "setStream", live: true, cardId });
});
$("stopBtn").addEventListener("click", stopSharing);
window.addEventListener("beforeunload", () => sharing && op({ op: "setStream", live: false }));

function stopSharing(tellServer = true) {
  if (!sharing) return;
  sharing.getTracks().forEach((t) => t.stop());
  sharing = null;
  streamConfirmed = false;
  for (const pc of peers.values()) pc.close();
  peers.clear();
  $("preview").srcObject = null;
  $("previewWrap").classList.add("hidden");
  $("shareBtn").classList.remove("hidden");
  $("stopBtn").classList.add("hidden");
  $("streamCard").disabled = false;
  if (tellServer) op({ op: "setStream", live: false });
  if (state) render();
}

// Keep one peer connection per client watching the streamed project.
function syncPeers() {
  const m = state.meta;
  if (incognitoLocal !== null && incognitoLocal === !!m.incognito) incognitoLocal = null; // server caught up
  renderStreamControls();
  const iAmStreaming = sharing && m.live && m.streamerId === state.you;
  if (iAmStreaming) streamConfirmed = true;
  else if (sharing && streamConfirmed) {
    // The server ended our stream (project deleted, or another tab took over).
    stopSharing(false);
    return;
  }
  const wanted = new Set(iAmStreaming ? state.viewers.filter((v) => v.cardId === m.streamCardId).map((v) => v.id) : []);
  for (const [id, pc] of peers) if (!wanted.has(id)) { pc.close(); peers.delete(id); }
  for (const id of wanted) if (!peers.has(id)) startPeer(id);
  applyIncognito(); // also follows a change made from another tab
}

async function tuneSender(sender) {
  try {
    const p = preset();
    const params = sender.getParameters();
    params.degradationPreference = p.degradation;
    params.encodings = params.encodings?.length ? params.encodings : [{}];
    params.encodings[0].maxBitrate = p.bitrate;
    params.encodings[0].maxFramerate = p.fps;
    params.encodings[0].networkPriority = params.encodings[0].priority = "high";
    await sender.setParameters(params);
  } catch {}
}

// Ask for a fast start (Chrome/Edge): without this the browser begins around 300 kbps and the
// first seconds look blurry while it ramps up.
function fastStart(sdp) {
  return sdp.replace(/a=fmtp:(\d+) (.*)/g, (line, pt, rest) =>
    /x-google-/.test(rest) || !new RegExp(`a=rtpmap:${pt} (VP8|VP9|H264|AV1)/`).test(sdp)
      ? line
      : `a=fmtp:${pt} ${rest};x-google-start-bitrate=1500;x-google-min-bitrate=300`
  );
}

async function startPeer(viewerId) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: "max-bundle" });
  pc.pid = Math.random().toString(36).slice(2); // lets the viewer tell a restart from a new connection
  peers.set(viewerId, pc);
  const track = sharing.getVideoTracks()[0];
  const sender = pc.addTrack(track, sharing);
  if (incognitoLocal ?? incognito()) await sender.replaceTrack(null);
  pc.onicecandidate = (e) => e.candidate && sock.send({ t: "signal", to: viewerId, data: { candidate: e.candidate } });
  let restartTimer = null;
  pc.onconnectionstatechange = () => {
    if (peers.get(viewerId) !== pc) return;
    if (pc.connectionState === "disconnected") {
      // Often a short network blip: try an ICE restart before tearing down.
      clearTimeout(restartTimer);
      restartTimer = setTimeout(() => pc.connectionState === "disconnected" && negotiate(pc, viewerId, true), 2000);
    } else if (pc.connectionState === "failed") {
      pc.close();
      peers.delete(viewerId);
      setTimeout(() => state && syncPeers(), 1000); // start over
    }
  };
  await tuneSender(sender);
  await negotiate(pc, viewerId, false);
}

async function negotiate(pc, viewerId, iceRestart) {
  try {
    const offer = await pc.createOffer({ iceRestart });
    await pc.setLocalDescription(offer);
    sock.send({ t: "signal", to: viewerId, data: { sdp: pc.localDescription, pid: pc.pid } });
  } catch (err) {
    console.warn("offer error", err);
  }
}

async function onSignal(from, data) {
  const pc = peers.get(from);
  if (!pc || !data) return;
  try {
    // The sender reads its bitrate hints from the answer, so add them there.
    if (data.sdp?.type === "answer") await pc.setRemoteDescription({ type: "answer", sdp: fastStart(data.sdp.sdp) });
    else if (data.candidate) await pc.addIceCandidate(data.candidate);
  } catch (err) {
    console.warn("signal error", err);
  }
}
