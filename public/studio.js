import { connect, hashParams, el, toast, copy, ago, fmtDate, rtcConfig } from "/common.js";
import { createChat } from "/chat.js";

// ---------- account and board ----------
const $ = (id) => document.getElementById(id);
const api = async (path, opts = {}) => {
  const res = await fetch(path, {
    ...opts,
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) location.replace("/" + location.hash);
  if (!res.ok) throw new Error(data.error || "Something went wrong");
  return data;
};

let me;
try {
  me = await api("/api/me");
} catch {
  throw new Error("not logged in"); // api() is already sending them to the log in page
}

// An old private artist link (from before accounts) was opened: add that board to this account.
const params = hashParams();
if (params.s && params.k) {
  try {
    me = await api("/api/boards/claim", { method: "POST", body: { link: location.href } });
    localStorage.removeItem("studioLink");
    toast("That board is now part of your account. Its old artist link no longer works.");
  } catch (e) {
    toast(e.message);
  }
  history.replaceState(null, "", `/studio#b=${params.s}`);
}

if (!me.boards.length) me = await api("/api/boards", { method: "POST", body: { name: "My board" } });
const wanted = hashParams().b || localStorage.getItem("lastBoard");
const studioId = (me.boards.find((b) => b.id === wanted) || me.boards[0]).id;
localStorage.setItem("lastBoard", studioId);
if (hashParams().b !== studioId) history.replaceState(null, "", `/studio#b=${studioId}`);
window.addEventListener("hashchange", () => location.reload());

function renderAccount() {
  $("artistName").textContent = me.displayName;
  const sel = $("boardSelect");
  sel.replaceChildren(...me.boards.map((b) => el("option", { value: b.id }, b.name)));
  sel.value = studioId;
}
renderAccount();

let state = null; // { meta, cards, viewers, you }
let openCardId = null;
let filter = "";
let editingCustom = false; // "Custom" was picked but no status has been typed yet

const sock = connect(studioId, { role: "artist" }, {
  onMessage(msg) {
    if (msg.t === "state") {
      state = msg;
      render();
      syncPeers();
    } else if (msg.t === "chat") chat.onMessage(msg);
    else if (msg.t === "typing") chat.onTyping(msg);
    else if (msg.t === "signal") onSignal(msg.from, msg.data);
    else if (msg.t === "error") toast(msg.error);
  },
  onStatus(s, reason) {
    $("conn").textContent = s === "online" ? "" : s === "denied" ? `Access denied: ${reason}` : "Reconnecting…";
    if (s === "denied") document.querySelector(".wrap").style.opacity = ".3";
  },
});
const op = (o) => sock.send({ t: "op", op: o });
const chat = createChat({ role: "artist", send: sock.send });

const clientLink = (card) => `${location.origin}/view#s=${studioId}&c=${card.id}&k=${card.clientKey}`;

// ---------- rendering ----------
function render() {
  const { meta, cards } = state;
  document.title = `${meta.name} · ${me.displayName}`;
  const listed = me.boards.find((b) => b.id === studioId);
  if (listed && listed.name !== meta.name) {
    listed.name = meta.name;
    renderAccount();
  }

  const pill = $("statusPill");
  const label = { working: "Working", break: "On a break", offline: "Offline", custom: meta.customStatus }[meta.status];
  const liveLabel = meta.incognito ? "incognito" : "live";
  pill.replaceChildren(el("span", { class: `dot ${meta.live && !meta.incognito ? "live" : meta.status}` }), el("span", { class: "pill-text" }, meta.live ? `${label} · ${liveLabel}` : label));

  for (const b of $("statusSeg").children) b.classList.toggle("on", b.dataset.v === (editingCustom ? "custom" : meta.status));
  $("customField").classList.toggle("hidden", meta.status !== "custom" && !editingCustom);
  if (document.activeElement !== $("customStatus")) $("customStatus").value = meta.customStatus || "";
  fillSelect($("activeCard"), cards, meta.activeCardId, "Nothing specific");
  if (document.activeElement !== $("stage")) $("stage").value = meta.stage;
  $("discreet").checked = meta.discreet;

  if (!sharing) fillSelect($("streamCard"), cards.filter((c) => !doneCols().has(c.column)), $("streamCard").value || meta.activeCardId, null);
  renderStreamInfo();
  renderBoard();
  if (openCardId) updateDrawer();
  chat.update(cards.map((c) => ({ id: c.id, title: c.title, notes: c.notes, unread: c.unread, seen: c.seenByClient })));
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

const doneCols = () => new Set(state.meta.columns.filter((c) => c.done).map((c) => c.id));
let openMenu = null; // id of the list whose ⋯ menu is open
let renaming = null; // id of the list whose name is being edited

function renderBoard() {
  const board = $("board");
  // Don't rebuild under the artist's fingers while they type a list name.
  if (board.contains(document.activeElement) && document.activeElement.matches("input")) return;
  const q = filter.toLowerCase();
  const cols = state.meta.columns;
  board.style.setProperty("--cols", cols.length);
  board.replaceChildren(
    ...cols.map((col, i) => {
      const list = state.cards.filter((c) => c.column === col.id && (!q || c.title.toLowerCase().includes(q) || c.tag.toLowerCase().includes(q)));
      const cardsEl = el("div", { class: "cards" }, list.map(cardEl));
      const colEl = el("div", { class: "col" + (col.done ? " col-done" : ""), "data-col": col.id }, columnHead(col, i, list.length), cardsEl);
      wireDrop(colEl, cardsEl, col.id);
      return colEl;
    }),
    addListEl()
  );
  if (renaming) board.querySelector(".col-rename")?.select();
}

function columnHead(col, i, count) {
  const cols = state.meta.columns;
  const name = renaming === col.id
    ? el("input", { class: "col-rename", value: col.name, maxlength: 40, "aria-label": "List name",
        onkeydown: (e) => {
          if (e.key === "Enter") e.target.blur();
          if (e.key === "Escape") { e.target.value = col.name; e.target.blur(); }
        },
        onblur: (e) => {
          renaming = null;
          const v = e.target.value.trim();
          if (v && v !== col.name) op({ op: "updateColumn", colId: col.id, name: v });
          setTimeout(renderBoard);
        } })
    : el("span", { class: "col-name", title: "Click to rename", onclick: () => { renaming = col.id; renderBoard(); } }, col.name);
  const menu = openMenu === col.id && el("div", { class: "col-menu", role: "menu" },
    el("button", { onclick: () => { openMenu = null; renaming = col.id; renderBoard(); } }, "Rename"),
    el("button", { disabled: i === 0, onclick: () => { openMenu = null; op({ op: "moveColumn", colId: col.id, index: i - 1 }); } }, "← Move left"),
    el("button", { disabled: i === cols.length - 1, onclick: () => { openMenu = null; op({ op: "moveColumn", colId: col.id, index: i + 1 }); } }, "Move right →"),
    el("label", { class: "col-menu-check", title: "Projects here show as 100% done" },
      el("input", { type: "checkbox", checked: col.done, onchange: (e) => op({ op: "updateColumn", colId: col.id, done: e.target.checked }) }),
      "Counts as finished"),
    el("label", { class: "col-menu-check", title: "Clients see this list's name and how many projects are in it" },
      el("input", { type: "checkbox", checked: col.shown, onchange: (e) => op({ op: "updateColumn", colId: col.id, shown: e.target.checked }) }),
      "Clients can see this list"),
    el("button", { class: "danger-text", disabled: cols.length <= 1, onclick: () => {
      openMenu = null;
      const n = state.cards.filter((c) => c.column === col.id).length;
      const to = cols[i - 1] || cols[i + 1];
      if (n && !confirm(`Remove the list "${col.name}"? Its ${n} project${n > 1 ? "s" : ""} will move to "${to.name}".`)) return renderBoard();
      op({ op: "deleteColumn", colId: col.id, moveTo: to.id });
    } }, "Remove list"));
  const head = el("div", { class: "col-head", draggable: renaming === col.id ? null : "true" },
    el("span", { class: "col-title" }, name,
      !col.shown && el("span", { class: "col-private", title: `Clients don't see this list. A client whose project is here sees "In the works".` }, "Private")),
    el("span", { class: "col-tools" },
      el("span", { class: "count" }, count),
      el("button", { class: "col-more", title: "List options", "aria-haspopup": "menu", onclick: (e) => {
        e.stopPropagation();
        openMenu = openMenu === col.id ? null : col.id;
        renderBoard();
      } }, "⋯")),
    menu);
  // Drag a list by its title bar to move it, like Trello.
  head.addEventListener("dragstart", (e) => {
    if (e.target !== head) return;
    e.dataTransfer.setData("application/x-list", col.id);
    e.dataTransfer.effectAllowed = "move";
    head.parentElement.classList.add("dragging");
  });
  head.addEventListener("dragend", () => head.parentElement?.classList.remove("dragging"));
  return head;
}

function addListEl() {
  return el("form", { class: "col col-add", onsubmit: (e) => {
    e.preventDefault();
    const input = e.target.elements.name;
    const name = input.value.trim();
    if (!name) return;
    input.value = "";
    input.blur();
    op({ op: "addColumn", name });
  } },
    el("input", { name: "name", maxlength: 40, placeholder: "+ Add another list", "aria-label": "New list name" }),
    el("button", { class: "btn small" }, "Add list"));
}

document.addEventListener("click", (e) => {
  if (openMenu && !e.target.closest(".col-menu, .col-more")) { openMenu = null; renderBoard(); }
});

function cardEl(card) {
  const m = state.meta;
  const watching = viewersOf(card.id);
  const node = el("div", { class: "card" + (m.activeCardId === card.id ? " active" : ""), draggable: "true", "data-id": card.id },
    card.tag && el("span", { class: "tag" }, card.tag),
    el("div", { class: "title" }, card.title),
    el("div", { class: "bar" }, el("i", { style: `width:${card.progress}%` })),
    el("div", { class: "meta" },
      el("span", {}, card.stages.length ? `${card.stages.filter((s) => s.done).length}/${card.stages.length} stages` : "No stages"),
      el("span", {}, `${card.progress}%`)),
    el("div", { class: "meta" },
      el("span", {}, card.due ? `Due ${fmtDate(card.due)}` : `Updated ${ago(card.updatedAt)}`),
      watching ? el("span", { class: "badge" }, `● ${watching} watching`) : null),
    el("div", { class: "actions" },
      el("button", { class: "btn small", onclick: (e) => { e.stopPropagation(); copy(clientLink(card), "Client link copied"); } }, "Copy client link"),
      el("button", { class: "btn small", onclick: (e) => { e.stopPropagation(); openDrawer(card.id); } }, "Open"),
      el("button", { class: "btn small" + (card.unread ? " primary" : ""), title: "Chat with this client", onclick: (e) => { e.stopPropagation(); chat.open(card.id); } },
        card.unread ? `Chat · ${card.unread} new` : "Chat"))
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
  const dropList = (e) => {
    const listId = e.dataTransfer.getData("application/x-list");
    if (!listId || listId === col) return true;
    const cols = state.meta.columns.map((c) => c.id);
    const r = colEl.getBoundingClientRect();
    let index = cols.indexOf(col) + (e.clientX > r.left + r.width / 2 ? 1 : 0);
    if (cols.indexOf(listId) < index) index--;
    op({ op: "moveColumn", colId: listId, index });
    return true;
  };
  colEl.addEventListener("dragleave", (e) => { if (!colEl.contains(e.relatedTarget)) colEl.classList.remove("drop"); });
  colEl.addEventListener("drop", (e) => {
    e.preventDefault();
    colEl.classList.remove("drop");
    if (e.dataTransfer.types.includes("application/x-list")) return dropList(e);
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
  d.classList.remove("account-panel");
  d.replaceChildren(
    el("div", { class: "row", style: "justify-content:space-between" },
      el("h2", { style: "margin:0;font-size:15px" }, "Project"),
      el("button", { class: "btn small", onclick: closeDrawer }, "Close")),
    el("label", { class: "field" }, "Title", el("input", { id: "dTitle", maxlength: 120, onchange: (e) => op({ op: "updateCard", id, title: e.target.value }) })),
    el("div", { class: "row", style: "flex-wrap:nowrap" },
      el("label", { class: "field", style: "flex:1" }, "Tag", el("input", { id: "dTag", maxlength: 40, placeholder: "e.g. Live2D rig", onchange: (e) => op({ op: "updateCard", id, tag: e.target.value }) })),
      el("label", { class: "field", style: "flex:1" }, "Due date", el("input", { id: "dDue", type: "date", onchange: (e) => op({ op: "updateCard", id, due: e.target.value }) }))),
    el("label", { class: "field" }, "Description (your client sees this)",
      el("textarea", { id: "dDesc", maxlength: 2000, rows: 4, placeholder: "What you're making, what's included, anything the client should know.",
        onchange: (e) => op({ op: "updateCard", id, description: e.target.value }) })),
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
      el("h2", {}, "Chat"),
      el("div", {}, el("button", { class: "btn", id: "dChat", onclick: () => { closeDrawer(); chat.open(id); } }, "Chat with this client"))),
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
  set("dDesc", card.description || "");
  $("dPreview").href = clientLink(card);
  $("dStages").replaceChildren(
    ...card.stages.map((s) =>
      el("label", { class: "stage" + (s.done ? " done" : "") },
        el("input", { type: "checkbox", checked: s.done, onchange: () => op({ op: "toggleStage", id: card.id, stageId: s.id }) }),
        el("span", {}, s.title),
        el("button", { class: "x", title: "Remove stage", onclick: (e) => { e.preventDefault(); op({ op: "removeStage", id: card.id, stageId: s.id }); } }, "✕")))
  );
  if (!card.stages.length) $("dStages").append(el("div", { class: "muted small" }, "No stages yet. Progress is based on finished stages."));
  $("dChat").textContent = card.unread ? `Chat with this client · ${card.unread} new` : "Chat with this client";
}

function closeDrawer() {
  openCardId = null;
  $("drawer").classList.remove("open");
  $("backdrop").classList.remove("open");
}

// ---------- account panel (uses the same side drawer) ----------
function openAccount() {
  openCardId = null;
  const d = $("drawer");
  const form = (onsubmit, ...kids) => el("form", { class: "stack", onsubmit: async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button");
    btn.disabled = true;
    try { await onsubmit(e.target.elements, e.target); } catch (err) { toast(err.message); }
    btn.disabled = false;
  } }, ...kids);
  const board = me.boards.find((b) => b.id === studioId);
  d.replaceChildren(
    el("div", { class: "row", style: "justify-content:space-between" },
      el("h2", { style: "margin:0;font-size:15px" }, "Account"),
      el("button", { class: "btn small", onclick: closeDrawer }, "Close")),
    el("div", { class: "muted small" }, `Logged in as @${me.username}`),
    form(async (f) => {
      me = await api("/api/me", { method: "PATCH", body: { displayName: f.displayName.value } });
      renderAccount();
      toast("Name saved. Your clients see it now.");
    },
      el("label", { class: "field" }, "Artist name (clients see this)",
        el("input", { name: "displayName", maxlength: 60, value: me.displayName })),
      el("button", { class: "btn" }, "Save name")),
    form(async (f, node) => {
      await api("/api/me/password", { method: "POST", body: { current: f.current.value, next: f.next.value } });
      node.reset();
      toast("Password changed. Other devices were logged out.");
    },
      el("h3", {}, "Change password"),
      el("input", { name: "current", type: "password", placeholder: "Current password", autocomplete: "current-password", required: true }),
      el("input", { name: "next", type: "password", placeholder: "New password (8+ characters)", autocomplete: "new-password", minlength: 8, required: true }),
      el("button", { class: "btn" }, "Change password")),
    form(async (f) => {
      const res = await api("/api/boards/claim", { method: "POST", body: { link: f.link.value } });
      localStorage.removeItem("studioLink");
      location.hash = `b=${res.boardId}`;
    },
      el("h3", {}, "Add a board from an old artist link"),
      el("div", { class: "muted small" }, "Made a studio before accounts existed? Paste its private artist link to keep it here. The old link stops working."),
      el("input", { name: "link", placeholder: "https://…/studio#s=…&k=…", value: localStorage.getItem("studioLink") || "", required: true }),
      el("button", { class: "btn" }, "Add board")),
    el("div", { class: "row" },
      el("button", { class: "btn", onclick: async () => {
        await fetch("/api/logout", { method: "POST" });
        location.href = "/";
      } }, "Log out"),
      el("button", { class: "btn danger", onclick: async () => {
        if (!confirm(`Delete the board "${board?.name}" and every project on it? Client links stop working. This cannot be undone.`)) return;
        try {
          me = await api(`/api/boards/${studioId}`, { method: "DELETE" });
          localStorage.removeItem("lastBoard");
          location.hash = me.boards[0] ? `b=${me.boards[0].id}` : "";
          if (!me.boards[0]) location.reload();
        } catch (e) { toast(e.message); }
      } }, "Delete this board"))
  );
  d.classList.add("account-panel");
  $("backdrop").classList.add("open");
  d.classList.add("open");
}

// ---------- controls ----------
$("backdrop").addEventListener("click", closeDrawer);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("drawer").classList.contains("open")) closeDrawer(); });
$("boardSelect").addEventListener("change", (e) => {
  if (sharing && !confirm("Switching boards stops your live screen. Switch anyway?")) return renderAccount();
  location.hash = `b=${e.target.value}`;
});
$("renameBoard").addEventListener("click", () => {
  const name = prompt("Board name (only you see this):", state?.meta.name ?? "");
  if (name && name.trim()) op({ op: "setStudio", name });
});
$("newBoard").addEventListener("click", async () => {
  const name = prompt("Name for the new board, for example \"Live2D commissions\":");
  if (!name || !name.trim()) return;
  try {
    const res = await api("/api/boards", { method: "POST", body: { name } });
    location.hash = `b=${res.boardId}`;
  } catch (e) {
    toast(e.message);
  }
});
$("accountBtn").addEventListener("click", openAccount);
$("statusSeg").addEventListener("click", (e) => {
  const status = e.target.dataset.v;
  if (!status || !state) return;
  // Custom goes live right away with the last text used, or once something is typed.
  editingCustom = status === "custom" && !state.meta.customStatus;
  if (!editingCustom) op({ op: "setStudio", status });
  render();
  if (status === "custom") {
    $("customField").classList.remove("hidden");
    $("customStatus").focus();
    $("customStatus").select();
  }
});
$("customStatus").addEventListener("change", (e) => {
  const text = e.target.value.trim();
  if (!text) { e.target.value = state.meta.customStatus || ""; return; } // left empty: keep the last one
  editingCustom = false;
  op({ op: "setStudio", status: "custom", customStatus: text });
});
// Walked away without typing anything: show the real status again. The short wait keeps
// the page from shifting under a click that is still in progress.
$("customStatus").addEventListener("blur", () => {
  if (editingCustom) setTimeout(() => {
    if (!editingCustom || document.activeElement === $("customStatus")) return;
    editingCustom = false;
    render();
  }, 250);
});
$("customStatus").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
$("activeCard").addEventListener("change", (e) => op({ op: "setStudio", activeCardId: e.target.value || null }));
$("stage").addEventListener("change", (e) => op({ op: "setStudio", stage: e.target.value }));
$("stage").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
$("discreet").addEventListener("change", (e) => op({ op: "setStudio", discreet: e.target.checked }));
$("search").addEventListener("input", (e) => { filter = e.target.value; renderBoard(); });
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
  btn.textContent = hidden ? "Show my screen again" : "Go incognito";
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
  const pc = new RTCPeerConnection(rtcConfig());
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
