// Shared helpers for the artist and client pages.

export const ICE_SERVERS = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
];

// How the live screen connects. Starts as direct (STUN only). When the server has a relay
// (TURN) set up, it sends one after login, and every stream then goes through the relay
// only, so the artist and the client never learn each other's IP address.
let rtc = { iceServers: ICE_SERVERS, iceTransportPolicy: "all" };
export const rtcConfig = () => ({ ...rtc, bundlePolicy: "max-bundle" });
export const relayOnly = () => rtc.iceTransportPolicy === "relay";

export function hashParams() {
  return Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
}

// A websocket that authenticates on open and reconnects with backoff.
export function connect(studioId, auth, { onMessage, onStatus }) {
  let ws;
  let delay = 500;
  let closedForGood = false;
  let pingTimer;

  function open() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/api/studios/${encodeURIComponent(studioId)}/ws`);
    onStatus?.("connecting");
    ws.onopen = () => {
      delay = 500;
      ws.send(JSON.stringify({ t: "auth", ...auth }));
      onStatus?.("online");
      clearInterval(pingTimer);
      pingTimer = setInterval(() => send({ t: "ping" }), 25000);
    };
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.t === "pong") return;
      if (msg.t === "ice") {
        if (Array.isArray(msg.iceServers) && msg.iceServers.length) rtc = { iceServers: msg.iceServers, iceTransportPolicy: "relay" };
        return;
      }
      onMessage(msg);
    };
    ws.onclose = (e) => {
      clearInterval(pingTimer);
      if (e.code === 4003 || e.code === 4004) {
        closedForGood = true;
        onStatus?.("denied", e.reason);
        return;
      }
      if (closedForGood) return;
      onStatus?.("offline");
      setTimeout(open, delay);
      delay = Math.min(delay * 2, 10000);
    };
  }

  function send(msg) {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  open();
  return { send };
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "style") node.style.cssText = v;
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export function toast(text) {
  let t = document.querySelector(".toast");
  if (!t) document.body.append((t = el("div", { class: "toast" })));
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), 2200);
}

export async function copy(text, label = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    prompt("Copy this link:", text);
  }
}

export function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

export function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso + "T00:00:00");
  return isNaN(d) ? "" : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export const COLUMN_LABELS = { queue: "Queue", progress: "In progress", review: "Review", done: "Completed" };

export function renderNotes(container, notes, mineFrom) {
  container.replaceChildren(
    ...notes.map((n) =>
      el("div", { class: "note" + (n.from === mineFrom ? " mine" : "") }, n.text, el("time", {}, new Date(n.at).toLocaleString()))
    )
  );
  if (!notes.length) container.append(el("div", { class: "muted small" }, "No messages yet."));
  container.scrollTop = container.scrollHeight;
}
