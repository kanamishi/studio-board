// Pure board logic: no Cloudflare APIs here, so it can be unit-tested with node.

export const COLUMNS = ["queue", "progress", "review", "done"];
export const STATUSES = ["offline", "working", "break"];
const MAX_CARDS = 200;
const MAX_STAGES = 50;
const MAX_NOTES = 200;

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
      stage: "",
      activeCardId: null,
      discreet: false,
      live: false,
      incognito: false,
      streamCardId: null,
      updatedAt: now,
    },
    cards: [],
  };
}

export function newCard({ title, tag, due } = {}, now = Date.now()) {
  return {
    id: randomId(6),
    clientKey: randomId(15),
    title: str(title, 120).trim() || "Untitled project",
    tag: str(tag, 40).trim(),
    due: str(due, 10),
    column: "queue",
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
  const { meta, cards } = state;
  switch (op.op) {
    case "setStudio": {
      if (op.name !== undefined) meta.name = str(op.name, 60).trim() || "My board";
      if (op.status !== undefined) {
        if (!STATUSES.includes(op.status)) throw new BoardError("Bad status");
        meta.status = op.status;
      }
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
      cards.push(newCard(op, now));
      break;
    }
    case "updateCard": {
      const card = findCard(state, op.id);
      if (op.title !== undefined) card.title = str(op.title, 120).trim() || "Untitled project";
      if (op.tag !== undefined) card.tag = str(op.tag, 40).trim();
      if (op.due !== undefined) card.due = str(op.due, 10);
      card.updatedAt = now;
      break;
    }
    case "moveCard": {
      const card = findCard(state, op.id);
      if (!COLUMNS.includes(op.column)) throw new BoardError("Bad column");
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

export function progress(card) {
  if (card.column === "done") return 100;
  if (!card.stages.length) return 0;
  return Math.round((card.stages.filter((s) => s.done).length / card.stages.length) * 100);
}

// What the artist sees: everything except the admin key.
export function artistView(state) {
  const { adminKey, ...meta } = state.meta;
  return {
    meta,
    cards: state.cards.map((c) => ({
      ...c,
      progress: progress(c),
      unread: unreadFor(c, "artist"),
      seenByClient: c.read?.client ?? 0,
    })),
  };
}

// What one client sees: their own card and a filtered studio status. No other client's data.
export function clientView(state, cardId) {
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
    studio: { name: m.artistName || m.name, status: m.status, activity, updatedAt: m.updatedAt },
    live: m.live && m.streamCardId === cardId,
    // While incognito the artist sends no video at all; this only tells the page what to show.
    paused: !!(m.live && m.streamCardId === cardId && m.incognito),
    card: { ...pub, progress: progress(card), unread: unreadFor(card, "client"), seenByArtist: read?.artist ?? 0 },
  };
}
