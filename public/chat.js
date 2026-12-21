// Little live chat between the artist and each client, with pop-up notifications.
// Used by both pages:
//   artist: one conversation per project, with a list to switch between them
//   client: a single conversation with the artist
import { el } from "/common.js";

const MUTE_KEY = "chatMuted";
const TYPING_SEND_MS = 2500; // send "typing" at most this often
const TYPING_SHOW_MS = 4000; // hide the indicator if nothing new arrives

/**
 * @param {object} o
 * @param {"artist"|"client"} o.role
 * @param {(msg: object) => void} o.send  websocket send
 */
export function createChat({ role, send }) {
  const other = role === "artist" ? "client" : "artist";
  let convos = []; // [{ id, title, notes, unread, seen }]
  let openId = null; // conversation shown in the window (artist); client always has one
  let isOpen = false;
  let peerName = role === "artist" ? "Client" : "Artist";
  let typingTimers = new Map(); // convoId -> timeout
  let lastTypingSent = 0;
  let muted = localStorage.getItem(MUTE_KEY) === "1";
  let hiddenCount = 0; // new messages while the tab was in the background
  const baseTitle = () => document.title.replace(/^\(\d+\) /, "");

  // ---------- DOM ----------
  const badge = el("span", { class: "chat-badge hidden" });
  const fab = el("button", { class: "chat-fab", "aria-label": "Messages", title: "Messages", onclick: () => (isOpen ? close() : open()) },
    el("span", { class: "chat-fab-icon", "aria-hidden": "true" }, "💌"), el("span", { class: "chat-fab-label" }, "Messages"), badge);

  const title = el("span", { class: "chat-title" }, "messages");
  const backBtn = el("button", { class: "chat-tb-btn hidden", title: "All chats", "aria-label": "All chats", onclick: () => showList() }, "‹");
  const muteBtn = el("button", { class: "chat-tb-btn", onclick: () => setMuted(!muted) });
  const closeBtn = el("button", { class: "chat-tb-btn", title: "Close", "aria-label": "Close chat", onclick: () => close() }, "✕");
  const list = el("div", { class: "chat-list" });
  const log = el("div", { class: "chat-log", role: "log", "aria-live": "polite" });
  const typing = el("div", { class: "chat-typing hidden" }, el("i"), el("i"), el("i"));
  const input = el("textarea", { rows: 1, maxlength: 1000, placeholder: role === "artist" ? "Write to your client…" : "Write to the artist…", "aria-label": "Message" });
  const form = el("form", { class: "chat-form" }, input, el("button", { class: "chat-send", title: "Send", "aria-label": "Send" }, "♡"));
  const alertsLink = el("button", { class: "chat-alerts hidden", onclick: askDesktopAlerts }, "Get alerts even when this tab is in the background");
  const convoView = el("div", { class: "chat-convo" }, log, typing, form);
  const win = el("section", { class: "chat-win", role: "dialog", "aria-label": "Chat", "aria-hidden": "true" },
    el("header", { class: "chat-titlebar" }, backBtn, el("span", { class: "chat-heart", "aria-hidden": "true" }, "♥"), title, el("span", { class: "chat-tb-gap" }), muteBtn, closeBtn),
    list, convoView, alertsLink);
  const pops = el("div", { class: "chat-pops", "aria-live": "polite" });
  document.body.append(win, fab, pops);
  setMuted(muted);

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || !current()) return;
    send(role === "artist" ? { t: "chat", cardId: openId, text } : { t: "chat", text });
    input.value = "";
    lastTypingSent = 0; // the next thing they type is a new message
    autoGrow();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  input.addEventListener("input", () => {
    autoGrow();
    const now = Date.now();
    if (input.value.trim() && now - lastTypingSent > TYPING_SEND_MS && current()) {
      lastTypingSent = now;
      send(role === "artist" ? { t: "typing", cardId: openId } : { t: "typing" });
    }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && isOpen && win.contains(document.activeElement)) close(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      hiddenCount = 0;
      document.title = baseTitle();
      markReadIfVisible();
    }
  });

  function autoGrow() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 120) + "px";
  }

  // ---------- state ----------
  const current = () => convos.find((c) => c.id === openId);

  /** Called with fresh conversations whenever the board state changes. */
  function update(next, { peer } = {}) {
    if (peer) peerName = peer;
    const prevLen = new Map(convos.map((c) => [c.id, c.notes.length]));
    convos = next;
    if (role === "client") openId = convos[0]?.id ?? null;
    if (openId && !current()) showList();
    const total = convos.reduce((n, c) => n + c.unread, 0);
    badge.textContent = total > 9 ? "9+" : String(total);
    badge.classList.toggle("hidden", !total);
    fab.classList.toggle("has-unread", !!total);
    if (isOpen) {
      if (openId) {
        const c = current();
        if (prevLen.get(openId) !== c.notes.length) renderLog();
        else renderSeen();
        title.textContent = role === "artist" ? c.title : peerName;
      } else renderList();
    }
    markReadIfVisible();
  }

  function markReadIfVisible() {
    const c = current();
    if (isOpen && c && c.unread && document.visibilityState === "visible") {
      send(role === "artist" ? { t: "read", cardId: c.id } : { t: "read" });
      c.unread = 0; // optimistic, avoids sending twice
    }
  }

  // ---------- window ----------
  function open(id) {
    isOpen = true;
    win.classList.add("open");
    win.setAttribute("aria-hidden", "false");
    fab.classList.add("active");
    if (role === "client") showConvo(openId);
    else if (id) showConvo(id);
    else if (openId) showConvo(openId);
    else if (convos.length === 1) showConvo(convos[0].id);
    else showList();
    alertsLink.classList.toggle("hidden", !("Notification" in window) || Notification.permission !== "default");
  }

  function close() {
    isOpen = false;
    win.classList.remove("open");
    win.setAttribute("aria-hidden", "true");
    fab.classList.remove("active");
    if (win.contains(document.activeElement)) fab.focus();
  }

  function showList() {
    openId = null;
    title.textContent = "messages";
    backBtn.classList.add("hidden");
    list.classList.remove("hidden");
    convoView.classList.add("hidden");
    renderList();
  }

  function showConvo(id) {
    openId = id;
    const c = current();
    if (!c) return showList();
    title.textContent = role === "artist" ? c.title : peerName;
    backBtn.classList.toggle("hidden", role !== "artist");
    list.classList.add("hidden");
    convoView.classList.remove("hidden");
    typing.classList.add("hidden");
    renderLog();
    markReadIfVisible();
    setTimeout(() => input.focus({ preventScroll: true }), 50);
  }

  function renderList() {
    if (!convos.length) {
      list.replaceChildren(el("div", { class: "chat-empty" }, "No projects yet. Each client project gets its own little chat ♡"));
      return;
    }
    // Unread first, then most recent activity.
    const sorted = [...convos].sort((a, b) => (b.unread > 0) - (a.unread > 0) || lastAt(b) - lastAt(a));
    list.replaceChildren(
      ...sorted.map((c) => {
        const last = c.notes[c.notes.length - 1];
        return el("button", { class: "chat-row" + (c.unread ? " unread" : ""), onclick: () => showConvo(c.id) },
          el("span", { class: "chat-avatar", "aria-hidden": "true" }, initial(c.title)),
          el("span", { class: "chat-row-main" },
            el("span", { class: "chat-row-title" }, c.title),
            el("span", { class: "chat-row-last" }, last ? (last.from === role ? "You: " : "") + last.text : "No messages yet")),
          el("span", { class: "chat-row-side" },
            last ? el("time", {}, shortTime(last.at)) : null,
            c.unread ? el("span", { class: "chat-dot" }, c.unread) : null));
      })
    );
  }

  function renderLog() {
    const c = current();
    if (!c) return;
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    const items = [];
    let lastDay = "";
    for (const n of c.notes) {
      const day = new Date(n.at).toDateString();
      if (day !== lastDay) {
        items.push(el("div", { class: "chat-day" }, dayLabel(n.at)));
        lastDay = day;
      }
      items.push(el("div", { class: "chat-msg " + (n.from === role ? "mine" : "theirs") },
        el("div", { class: "chat-bubble" }, n.text),
        el("time", { datetime: new Date(n.at).toISOString(), title: new Date(n.at).toLocaleString() }, shortTime(n.at))));
    }
    if (!c.notes.length) items.push(el("div", { class: "chat-empty" }, role === "artist" ? "Say hi to your client ♡" : "Say hi to the artist ♡ They'll see your message right away."));
    items.push(el("div", { class: "chat-seen" }));
    log.replaceChildren(...items);
    renderSeen();
    if (nearBottom || c.notes[c.notes.length - 1]?.from === role || !log.dataset.shown) log.scrollTop = log.scrollHeight;
    log.dataset.shown = "1";
  }

  function renderSeen() {
    const c = current();
    const seenEl = log.querySelector(".chat-seen");
    if (!c || !seenEl) return;
    const last = c.notes[c.notes.length - 1];
    seenEl.textContent = last && last.from === role && c.seen >= last.at ? "Seen ♡" : "";
  }

  // ---------- incoming ----------
  /** A new message arrived over the socket ({ t: "chat", cardId, note, cardTitle? }). */
  function onMessage(msg) {
    const id = role === "artist" ? msg.cardId : openId ?? msg.cardId;
    hideTyping(id);
    if (!msg.note || msg.note.from === role) return; // our own echo: state update re-renders
    const viewing = isOpen && openId === id && document.visibilityState === "visible";
    if (viewing) return; // they're looking at it, no need to interrupt
    const from = role === "artist" ? msg.cardTitle || current()?.title || "Your client" : peerName;
    popUp(id, from, msg.note.text);
    if (!muted) chime();
    if (document.visibilityState !== "visible") {
      hiddenCount++;
      document.title = `(${hiddenCount}) ${baseTitle()}`;
      desktopAlert(from, msg.note.text, id);
    }
  }

  function onTyping(msg) {
    const id = role === "artist" ? msg.cardId : openId;
    if (isOpen && openId === id) {
      typing.classList.remove("hidden");
      log.scrollTop = log.scrollHeight;
    }
    clearTimeout(typingTimers.get(id));
    typingTimers.set(id, setTimeout(() => hideTyping(id), TYPING_SHOW_MS));
  }

  function hideTyping(id) {
    clearTimeout(typingTimers.get(id));
    if (openId === id) typing.classList.add("hidden");
  }

  // ---------- pop-ups ----------
  function popUp(id, from, text) {
    // One pop-up per conversation: replace the old one.
    pops.querySelector(`[data-id="${CSS.escape(id ?? "")}"]`)?.remove();
    while (pops.children.length >= 3) pops.firstElementChild.remove();
    const pop = el("div", { class: "chat-pop", "data-id": id ?? "", role: "status" },
      el("div", { class: "chat-pop-bar" }, el("span", {}, "new message!"), el("button", { class: "chat-tb-btn", "aria-label": "Dismiss", onclick: (e) => { e.stopPropagation(); dismiss(); } }, "✕")),
      el("div", { class: "chat-pop-body" },
        el("span", { class: "chat-pop-env", "aria-hidden": "true" }, "💌"),
        el("span", { class: "chat-pop-text" }, el("b", {}, from), el("span", {}, text.length > 90 ? text.slice(0, 90) + "…" : text))),
      el("div", { class: "chat-pop-actions" }, el("button", { class: "chat-ok", onclick: (e) => { e.stopPropagation(); dismiss(); open(id); } }, "reply")));
    pop.addEventListener("click", () => { dismiss(); open(id); });
    pops.append(pop);
    let timer = setTimeout(dismiss, 7000);
    pop.addEventListener("mouseenter", () => clearTimeout(timer));
    pop.addEventListener("mouseleave", () => (timer = setTimeout(dismiss, 3000)));
    function dismiss() {
      clearTimeout(timer);
      pop.classList.add("bye");
      setTimeout(() => pop.remove(), 250);
    }
  }

  function setMuted(m) {
    muted = m;
    localStorage.setItem(MUTE_KEY, m ? "1" : "0");
    muteBtn.textContent = m ? "🔕" : "🔔";
    muteBtn.title = m ? "Sound off · click to turn on" : "Sound on · click to mute";
    muteBtn.setAttribute("aria-label", muteBtn.title);
  }

  async function askDesktopAlerts() {
    try { await Notification.requestPermission(); } catch {}
    alertsLink.classList.add("hidden");
  }

  function desktopAlert(from, text, id) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    try {
      const n = new Notification(`💌 ${from}`, { body: text.slice(0, 140), icon: "/favicon.svg", tag: `chat-${id}` });
      n.onclick = () => { window.focus(); open(id); n.close(); };
    } catch {}
  }

  return { update, onMessage, onTyping, open, close };
}

// Two soft notes. Browsers only allow sound after the person has clicked the page once.
let audio;
function chime() {
  try {
    audio ??= new AudioContext();
    if (audio.state === "suspended") audio.resume();
    const t = audio.currentTime;
    for (const [i, f] of [[0, 880], [1, 1318.5]]) {
      const o = audio.createOscillator();
      const g = audio.createGain();
      o.type = "triangle";
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + i * 0.11);
      g.gain.exponentialRampToValueAtTime(0.12, t + i * 0.11 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.11 + 0.35);
      o.connect(g).connect(audio.destination);
      o.start(t + i * 0.11);
      o.stop(t + i * 0.11 + 0.4);
    }
  } catch {}
}

const lastAt = (c) => c.notes[c.notes.length - 1]?.at ?? 0;
const initial = (s) => (s.trim()[0] || "♡").toUpperCase();

function shortTime(ts) {
  const d = new Date(ts);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}
