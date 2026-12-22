// Pure board logic: no Cloudflare APIs here, so it can be unit-tested with node.

// Starting lists for a new board. The artist can rename, add, remove and reorder them.
// Cards in a list marked `done` count as finished (100%).
// `shown` = clients may see the list's name and how many projects it holds. Lists the
// artist adds are private until they choose to show them.
export const DEFAULT_COLUMNS = [
  { id: "queue", name: "Queue", done: false, shown: true },
  { id: "progress", name: "In progress", done: false, shown: true },
  { id: "review", name: "Review", done: false, shown: true },
  { id: "done", name: "Completed", done: true, shown: true },
];
const DEFAULT_IDS = new Set(DEFAULT_COLUMNS.map((c) => c.id));
// What a client sees instead of a private list's name, when their own project is in it.
export const PRIVATE_LIST_NAME = "In the works";
// "custom" shows clients whatever the artist typed in meta.customStatus.
export const STATUSES = ["offline", "working", "break", "custom"];
const MAX_CUSTOM_STATUS = 60;
const MAX_CARDS = 200;
const MAX_COLUMNS = 12;
const MAX_STAGES = 50;
const MAX_NOTES = 200;
const MAX_DESCRIPTION = 2000;

export function randomId(bytes = 9) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Constant-time-ish string compare for secrets.
export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// One tidy line of text: no line breaks, control characters or invisible text-direction
// overrides (which could scramble the words around it). Counts whole characters, so an
// accent or symbol is never cut in half. Pages show it as plain text, never as HTML.
const line = (v, max) =>
  typeof v === "string"
    ? [...v.slice(0, 1000).replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "").replace(/[\s\p{Cc}]+/gu, " ").trim()].slice(0, max).join("").trim()
    : "";

const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

// A studio is one board. Boards made from an artist account have an owner (the
// account's username) and no admin key: only that logged-in account can open them.
// Boards from before accounts existed have no owner and are opened with adminKey
// until the artist adds them to an account ("claims" them).
export function newStudio({ owner = null, artistName = "", name = "" } = {}, now = Date.now()) {
  return {
    meta: {
      owner,
      artistName: str(artistName, 60),
      adminKey: owner ? null : randomId(18),
      name: str(name, 60).trim() || "My board",
      status: "offline",
      customStatus: "",
      stage: "",
      activeCardId: null,
      discreet: false,
      live: false,
      incognito: false,
      streamCardId: null,
      updatedAt: now,
      columns: DEFAULT_COLUMNS.map((c) => ({ ...c })),
    },
    cards: [],
  };
}

// Boards saved before lists were editable have no meta.columns: give them the four
// fixed lists they always had, with the same ids, so every card stays where it was.
// Also puts any card whose list is missing into the first list. Returns true if it changed anything.
export function normalize(state) {
  if (!state?.meta) return false;
  let changed = false;
  if (!Array.isArray(state.meta.columns) || !state.meta.columns.length) {
    state.meta.columns = DEFAULT_COLUMNS.map((c) => ({ ...c }));
    changed = true;
  }
  for (const col of state.meta.columns) {
    // Lists from before this setting: the four starting lists stay visible, the
    // artist's own lists become private (their names may be notes to self).
    if (typeof col.shown !== "boolean") {
      col.shown = DEFAULT_IDS.has(col.id);
      changed = true;
    }
  }
  const ids = new Set(state.meta.columns.map((c) => c.id));
  for (const card of state.cards) {
    if (!ids.has(card.column)) {
      card.column = state.meta.columns[0].id;
      changed = true;
    }
    if (typeof card.description !== "string") {
      card.description = "";
      changed = true;
    }
  }
  return changed;
}

const columnName = (v) => str(v, 40).trim();

function findColumn(state, id) {
  const col = state.meta.columns.find((c) => c.id === id);
  if (!col) throw new BoardError("List not found");
  return col;
}

const isDoneColumn = (state, id) => !!state.meta.columns.find((c) => c.id === id)?.done;

export function newCard({ title, tag, due, description } = {}, now = Date.now(), column = "queue") {
  return {
    id: randomId(6),
    clientKey: randomId(15),
    title: str(title, 120).trim() || "Untitled project",
    tag: str(tag, 40).trim(),
    due: str(due, 10),
    description: str(description, MAX_DESCRIPTION),
    column,
    stages: [],
    notes: [],
    updatedAt: now,
  };
}

function findCard(state, id) {
  const card = state.cards.find((c) => c.id === id);
  if (!card) throw new BoardError("Card not found");
  return card;
}

export class BoardError extends Error {}

// Applies one artist operation in place. Returns the state.
export function applyOp(state, op, now = Date.now()) {
  if (!op || typeof op.op !== "string") throw new BoardError("Bad operation");
  normalize(state);
  const { meta, cards } = state;
  switch (op.op) {
    case "setStudio": {
      if (op.name !== undefined) meta.name = str(op.name, 60).trim() || "My board";
      if (op.status !== undefined) {
        if (!STATUSES.includes(op.status)) throw new BoardError("Bad status");
      }
      // The text is kept when switching to another status, so it can be picked again later.
      const customStatus = op.customStatus !== undefined ? line(op.customStatus, MAX_CUSTOM_STATUS) : meta.customStatus || "";
      if ((op.status ?? meta.status) === "custom" && !customStatus) throw new BoardError("Type your status first");
      meta.customStatus = customStatus;
      if (op.status !== undefined) meta.status = op.status;
      if (op.stage !== undefined) meta.stage = str(op.stage, 120);
      if (op.discreet !== undefined) meta.discreet = !!op.discreet;
      if (op.activeCardId !== undefined) {
        meta.activeCardId = op.activeCardId === null ? null : findCard(state, op.activeCardId).id;
      }
      meta.updatedAt = now;
      break;
    }
    case "setStream": {
      if (op.live) {
        const card = findCard(state, op.cardId);
        meta.live = true;
        meta.streamCardId = card.id;
      } else {
        meta.live = false;
        meta.streamCardId = null;
      }
      break;
    }
    case "setIncognito": {
      // Hides the live screen from every client. Kept on until the artist turns it off.
      meta.incognito = !!op.on;
      break;
    }
    case "createCard": {
      if (cards.length >= MAX_CARDS) throw new BoardError("Too many cards");
      cards.push(newCard(op, now, meta.columns[0].id));
      break;
    }
    case "updateCard": {
      const card = findCard(state, op.id);
      if (op.title !== undefined) card.title = str(op.title, 120).trim() || "Untitled project";
      if (op.tag !== undefined) card.tag = str(op.tag, 40).trim();
      if (op.due !== undefined) card.due = str(op.due, 10);
      if (op.description !== undefined) card.description = str(op.description, MAX_DESCRIPTION).trim();
      card.updatedAt = now;
      break;
    }
    case "moveCard": {
      const card = findCard(state, op.id);
      findColumn(state, op.column);
      cards.splice(cards.indexOf(card), 1);
      card.column = op.column;
      card.updatedAt = now;
      // index = position among cards of the target column
      const inCol = cards.filter((c) => c.column === op.column);
      const idx = Number.isInteger(op.index) ? Math.max(0, Math.min(op.index, inCol.length)) : inCol.length;
      const anchor = inCol[idx];
      cards.splice(anchor ? cards.indexOf(anchor) : cards.length, 0, card);
      break;
    }
    case "deleteCard": {
      const card = findCard(state, op.id);
      cards.splice(cards.indexOf(card), 1);
      if (meta.activeCardId === card.id) meta.activeCardId = null;
      if (meta.streamCardId === card.id) {
        meta.live = false;
        meta.streamCardId = null;
      }
      break;
    }
    case "addColumn": {
      if (meta.columns.length >= MAX_COLUMNS) throw new BoardError(`A board can have up to ${MAX_COLUMNS} lists`);
      const name = columnName(op.name);
      if (!name) throw new BoardError("The list needs a name");
      meta.columns.push({ id: randomId(5), name, done: !!op.done, shown: !!op.shown });
      break;
    }
    case "updateColumn": {
      const col = findColumn(state, op.colId);
      if (op.name !== undefined) {
        const name = columnName(op.name);
        if (!name) throw new BoardError("The list needs a name");
        col.name = name;
      }
      if (op.done !== undefined) col.done = !!op.done;
      if (op.shown !== undefined) col.shown = !!op.shown;
      break;
    }
    case "moveColumn": {
      const col = findColumn(state, op.colId);
      if (!Number.isInteger(op.index)) throw new BoardError("Bad position");
      meta.columns.splice(meta.columns.indexOf(col), 1);
      meta.columns.splice(Math.max(0, Math.min(op.index, meta.columns.length)), 0, col);
      break;
    }
    case "deleteColumn": {
      const col = findColumn(state, op.colId);
      if (meta.columns.length <= 1) throw new BoardError("A board needs at least one list");
      const i = meta.columns.indexOf(col);
      meta.columns.splice(i, 1);
      // Cards are never deleted with a list: they move to the chosen list, or the one next to it.
      const target = meta.columns.find((c) => c.id === op.moveTo) || meta.columns[Math.max(0, i - 1)];
      const moving = cards.filter((c) => c.column === col.id);
      for (const card of moving) {
        cards.splice(cards.indexOf(card), 1);
        card.column = target.id;
        card.updatedAt = now;
      }
      cards.push(...moving); // keep their order, at the end of the target list
      break;
    }
    case "rotateLink": {
      findCard(state, op.id).clientKey = randomId(15);
      break;
    }
    case "addStage": {
      const card = findCard(state, op.id);
      if (card.stages.length >= MAX_STAGES) throw new BoardError("Too many stages");
      const title = str(op.title, 80).trim();
      if (!title) throw new BoardError("Stage needs a name");
      card.stages.push({ id: randomId(5), title, done: false });
      card.updatedAt = now;
      break;
    }
    case "toggleStage": {
      const card = findCard(state, op.id);
      const stage = card.stages.find((s) => s.id === op.stageId);
      if (!stage) throw new BoardError("Stage not found");
      stage.done = !stage.done;
      card.updatedAt = now;
      break;
    }
    case "removeStage": {
      const card = findCard(state, op.id);
      card.stages = card.stages.filter((s) => s.id !== op.stageId);
      card.updatedAt = now;
      break;
    }
    case "note": {
      addNote(findCard(state, op.id), "artist", op.text, now);
      break;
    }
    default:
      throw new BoardError("Unknown operation");
  }
  return state;
}

// Adds a chat message to a project. Returns the stored message.
export function addNote(card, from, text, now = Date.now()) {
  const t = str(text, 1000).trim();
  if (!t) throw new BoardError("Empty note");
  const note = { id: randomId(6), from, text: t, at: now };
  card.notes.push(note);
  if (card.notes.length > MAX_NOTES) card.notes.splice(0, card.notes.length - MAX_NOTES);
  card.updatedAt = now;
  // Writing in a chat means you've read it.
  markRead(card, from, now);
  return note;
}

// Remembers when the artist or the client last read a project's chat.
// Returns true if anything changed (so callers can skip a save).
export function markRead(card, who, now = Date.now()) {
  if (who !== "artist" && who !== "client") return false;
  card.read ??= { artist: 0, client: 0 };
  const last = card.notes[card.notes.length - 1];
  if (!last || card.read[who] >= last.at) return false;
  card.read[who] = Math.max(now, last.at);
  return true;
}

// How many messages from the other side `who` has not read yet.
export function unreadFor(card, who) {
  const since = card.read?.[who] ?? 0;
  return card.notes.filter((n) => n.from !== who && n.at > since).length;
}

export function progress(card, state) {
  if (state ? isDoneColumn(state, card.column) : card.column === "done") return 100;
  if (!card.stages.length) return 0;
  return Math.round((card.stages.filter((s) => s.done).length / card.stages.length) * 100);
}

// What the artist sees: everything except the admin key.
export function artistView(state) {
  normalize(state);
  const { adminKey, ...meta } = state.meta;
  return {
    meta,
    cards: state.cards.map((c) => ({
      ...c,
      progress: progress(c, state),
      unread: unreadFor(c, "artist"),
      seenByClient: c.read?.client ?? 0,
    })),
  };
}

// What one client sees: their own card and a filtered studio status. No other client's data.
export function clientView(state, cardId) {
  normalize(state);
  const card = state.cards.find((c) => c.id === cardId);
  if (!card) return null;
  const m = state.meta;
  let activity = null; // null when discreet or idle
  if (!m.discreet && m.status === "working" && m.activeCardId) {
    activity = m.activeCardId === cardId ? { yours: true, stage: m.stage } : { yours: false };
  }
  const { clientKey, read, ...pub } = card;
  return {
    // Clients see the artist's name, not the board's (boards are the artist's own filing).
    studio: { name: m.artistName || m.name, status: m.status, ...(m.status === "custom" ? { statusText: m.customStatus } : {}), activity, updatedAt: m.updatedAt },
    live: m.live && m.streamCardId === cardId,
    // While incognito the artist sends no video at all; this only tells the page what to show.
    paused: !!(m.live && m.streamCardId === cardId && m.incognito),
    // The whole board, with every other client's project reduced to a blank slot, so a
    // client can see where they stand in line without learning anything about anyone else.
    queue: queueFor(state, card),
    card: { ...pub, columnName: clientListName(findColumn(state, card.column)), progress: progress(card, state), unread: unreadFor(card, "client"), seenByArtist: read?.artist ?? 0 },
  };
}

const clientListName = (col) => (col.shown ? col.name : PRIVATE_LIST_NAME);

// The lists the artist shows clients, in order, each with how many projects it holds and,
// in the client's own list, their place in it (1 = next up). Private lists are left out,
// except the client's own, which appears under a neutral name. Never any titles, tags,
// dates or ids of other projects.
export function queueFor(state, card) {
  const out = [];
  for (const col of state.meta.columns) {
    const inCol = state.cards.filter((c) => c.column === col.id);
    const i = inCol.indexOf(card);
    if (!col.shown && i < 0) continue;
    out.push({ name: clientListName(col), done: !!col.done, count: inCol.length, ...(i >= 0 ? { yours: i + 1 } : {}) });
  }
  return out;
}
