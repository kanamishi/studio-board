import { test } from "node:test";
import assert from "node:assert/strict";
import { newStudio, applyOp, clientView, artistView, progress, safeEqual, BoardError, addNote, markRead, unreadFor, normalize } from "../src/board.js";

function studioWith(n = 3) {
  const s = newStudio();
  for (let i = 0; i < n; i++) applyOp(s, { op: "createCard", title: `P${i}` });
  return s;
}

test("creates cards in the queue with secret client keys", () => {
  const s = studioWith(2);
  assert.equal(s.cards.length, 2);
  assert.ok(s.cards.every((c) => c.column === "queue" && c.clientKey.length >= 20));
  assert.notEqual(s.cards[0].clientKey, s.cards[1].clientKey);
});

test("moveCard changes column and order", () => {
  const s = studioWith(3);
  const [a, b, c] = s.cards;
  applyOp(s, { op: "moveCard", id: a.id, column: "progress" });
  applyOp(s, { op: "moveCard", id: c.id, column: "progress", index: 0 });
  assert.deepEqual(s.cards.filter((x) => x.column === "progress").map((x) => x.title), ["P2", "P0"]);
  applyOp(s, { op: "moveCard", id: b.id, column: "queue", index: 0 });
  assert.deepEqual(s.cards.filter((x) => x.column === "queue").map((x) => x.title), ["P1"]);
  assert.throws(() => applyOp(s, { op: "moveCard", id: a.id, column: "nope" }), BoardError);
});

test("progress comes from stages, and done column is 100%", () => {
  const s = studioWith(1);
  const card = s.cards[0];
  applyOp(s, { op: "addStage", id: card.id, title: "Sketch" });
  applyOp(s, { op: "addStage", id: card.id, title: "Rig" });
  assert.equal(progress(card, s), 0);
  applyOp(s, { op: "toggleStage", id: card.id, stageId: card.stages[0].id });
  assert.equal(progress(card, s), 50);
  applyOp(s, { op: "moveCard", id: card.id, column: "done" });
  assert.equal(progress(card, s), 100);
});

test("client view never leaks other clients or secrets", () => {
  const s = studioWith(2);
  const [mine, other] = s.cards;
  applyOp(s, { op: "note", id: other.id, text: "secret for other" });
  applyOp(s, { op: "setStudio", status: "working", activeCardId: other.id, stage: "Other's hair" });
  const v = clientView(s, mine.id);
  const blob = JSON.stringify(v);
  assert.ok(!blob.includes(other.title));
  assert.ok(!blob.includes("Other's hair"));
  assert.ok(!blob.includes("secret for other"));
  assert.ok(!blob.includes(s.meta.adminKey));
  assert.ok(!blob.includes(mine.clientKey));
  assert.deepEqual(v.studio.activity, { yours: false });
});

test("client sees their own stage, unless discreet", () => {
  const s = studioWith(1);
  const id = s.cards[0].id;
  applyOp(s, { op: "setStudio", status: "working", activeCardId: id, stage: "Hair physics" });
  assert.deepEqual(clientView(s, id).studio.activity, { yours: true, stage: "Hair physics" });
  applyOp(s, { op: "setStudio", discreet: true });
  assert.equal(clientView(s, id).studio.activity, null);
});

test("stream is only live for the chosen card", () => {
  const s = studioWith(2);
  const [a, b] = s.cards;
  applyOp(s, { op: "setStream", live: true, cardId: a.id });
  assert.equal(clientView(s, a.id).live, true);
  assert.equal(clientView(s, b.id).live, false);
  applyOp(s, { op: "deleteCard", id: a.id });
  assert.equal(s.meta.live, false);
});

test("artist view hides admin key; rotateLink changes key", () => {
  const s = studioWith(1);
  assert.ok(!JSON.stringify(artistView(s)).includes(s.meta.adminKey));
  const old = s.cards[0].clientKey;
  applyOp(s, { op: "rotateLink", id: s.cards[0].id });
  assert.notEqual(s.cards[0].clientKey, old);
});

test("input is trimmed and bounded", () => {
  const s = studioWith(0);
  applyOp(s, { op: "createCard", title: "x".repeat(500) });
  assert.equal(s.cards[0].title.length, 120);
  assert.throws(() => applyOp(s, { op: "setStudio", status: "party" }), BoardError);
  assert.throws(() => applyOp(s, { op: "bogus" }), BoardError);
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
});

test("chat messages get ids and unread counts follow who has read what", () => {
  const s = studioWith(2);
  const [a, b] = s.cards;
  const n1 = addNote(a, "client", "hi!", 1000);
  addNote(a, "client", "are you there?", 2000);
  assert.ok(n1.id);
  assert.equal(unreadFor(a, "artist"), 2);
  assert.equal(unreadFor(a, "client"), 0, "your own messages are never unread");
  assert.equal(artistView(s).cards.find((c) => c.id === a.id).unread, 2);
  assert.equal(artistView(s).cards.find((c) => c.id === b.id).unread, 0);

  assert.equal(markRead(a, "artist", 3000), true);
  assert.equal(markRead(a, "artist", 3500), false, "nothing new, nothing to save");
  assert.equal(unreadFor(a, "artist"), 0);

  addNote(a, "artist", "yes ♡", 4000);
  const cv = clientView(s, a.id);
  assert.equal(cv.card.unread, 1);
  assert.equal(cv.card.seenByArtist, 4000);
  assert.ok(!("read" in cv.card));
  assert.ok(!JSON.stringify(cv).includes(b.clientKey));
  assert.throws(() => addNote(a, "client", "   "), BoardError);
});

test("incognito pauses the live screen for the streamed client only, and stays on", () => {
  const s = studioWith(2);
  const [a, b] = s.cards;
  applyOp(s, { op: "setStream", live: true, cardId: a.id });
  assert.equal(clientView(s, a.id).paused, false);
  applyOp(s, { op: "setIncognito", on: true });
  assert.equal(clientView(s, a.id).live, true);
  assert.equal(clientView(s, a.id).paused, true);
  assert.equal(clientView(s, b.id).paused, false);
  applyOp(s, { op: "setStream", live: false });
  assert.equal(s.meta.incognito, true, "incognito survives the stream ending");
  assert.equal(clientView(s, a.id).paused, false);
  applyOp(s, { op: "setIncognito", on: false });
  assert.equal(s.meta.incognito, false);
});

test("old boards without editable lists keep every card where it was", () => {
  const s = studioWith(3);
  delete s.meta.columns; // what boards saved before this change look like
  for (const c of s.cards) delete c.description;
  s.cards[1].column = "review";
  s.cards[2].column = "done";
  assert.equal(normalize(s), true);
  assert.deepEqual(s.meta.columns.map((c) => c.name), ["Queue", "In progress", "Review", "Completed"]);
  assert.deepEqual(s.cards.map((c) => c.column), ["queue", "review", "done"]);
  assert.equal(progress(s.cards[2], s), 100);
  assert.equal(s.cards[0].description, "");
  assert.equal(normalize(s), false, "second run changes nothing");
});

test("artist can add, rename, reorder and remove lists", () => {
  const s = studioWith(2);
  const [a, b] = s.cards;
  applyOp(s, { op: "addColumn", name: "  Sketch approved  " });
  const sketch = s.meta.columns.at(-1);
  assert.equal(sketch.name, "Sketch approved");
  applyOp(s, { op: "moveColumn", colId: sketch.id, index: 1 });
  assert.deepEqual(s.meta.columns.map((c) => c.id).slice(0, 2), ["queue", sketch.id]);
  applyOp(s, { op: "updateColumn", colId: "queue", name: "Waiting list" });
  assert.equal(s.meta.columns[0].name, "Waiting list");
  assert.throws(() => applyOp(s, { op: "updateColumn", colId: "queue", name: "  " }), BoardError);

  applyOp(s, { op: "moveCard", id: a.id, column: sketch.id });
  assert.equal(progress(a, s), 0);
  applyOp(s, { op: "updateColumn", colId: sketch.id, done: true });
  assert.equal(progress(a, s), 100, "a list can count as finished");

  // Removing a list moves its cards, never deletes them.
  applyOp(s, { op: "deleteColumn", colId: sketch.id });
  assert.equal(s.cards.length, 2);
  assert.equal(a.column, "queue");
  applyOp(s, { op: "deleteColumn", colId: "progress", moveTo: "review" });
  assert.deepEqual(s.meta.columns.map((c) => c.id), ["queue", "review", "done"]);

  applyOp(s, { op: "deleteColumn", colId: "review" });
  applyOp(s, { op: "deleteColumn", colId: "done" });
  assert.throws(() => applyOp(s, { op: "deleteColumn", colId: "queue" }), BoardError, "keeps at least one list");
  assert.ok(s.cards.every((c) => c.column === "queue"));
  assert.equal(b.column, "queue");

  // New projects go in the first list, whatever it is called now.
  applyOp(s, { op: "addColumn", name: "Inbox" });
  applyOp(s, { op: "moveColumn", colId: s.meta.columns[1].id, index: 0 });
  applyOp(s, { op: "createCard", title: "New" });
  assert.equal(s.cards.at(-1).column, s.meta.columns[0].id);
  assert.throws(() => applyOp(s, { op: "moveCard", id: a.id, column: "progress" }), BoardError);
  for (let i = s.meta.columns.length; i < 12; i++) applyOp(s, { op: "addColumn", name: `L${i}` });
  assert.throws(() => applyOp(s, { op: "addColumn", name: "too many" }), BoardError);
});

test("clients see the queue as blank slots plus their own place, and the description", () => {
  const s = studioWith(4);
  const [a, b, c, d] = s.cards;
  applyOp(s, { op: "updateCard", id: b.id, description: "  Full body model, 3 expressions  " });
  applyOp(s, { op: "updateCard", id: a.id, tag: "SECRET-TAG", due: "2027-01-02", description: "private brief for A" });
  applyOp(s, { op: "moveCard", id: d.id, column: "progress" });
  const v = clientView(s, c.id);
  assert.deepEqual(v.queue.map((q) => [q.name, q.count, q.yours]), [
    ["Queue", 3, 3],
    ["In progress", 1, undefined],
    ["Review", 0, undefined],
    ["Completed", 0, undefined],
  ]);
  assert.equal(v.card.columnName, "Queue");
  const blob = JSON.stringify(v);
  for (const leak of [a.title, b.title, d.title, "SECRET-TAG", "2027-01-02", "private brief for A", a.id, b.id, d.id]) {
    assert.ok(!blob.includes(leak), `leaked ${leak}`);
  }
  assert.equal(clientView(s, b.id).card.description, "Full body model, 3 expressions");
  applyOp(s, { op: "updateCard", id: b.id, description: "x".repeat(5000) });
  assert.equal(b.description.length, 2000);
});

test("custom status shows the artist's own text, tidied and bounded", () => {
  const s = studioWith(1);
  const id = s.cards[0].id;
  assert.throws(() => applyOp(s, { op: "setStudio", status: "custom" }), BoardError);
  assert.throws(() => applyOp(s, { op: "setStudio", status: "custom", customStatus: " \n " }), BoardError);
  assert.equal(s.meta.status, "offline");

  applyOp(s, { op: "setStudio", status: "custom", customStatus: "  At a\nconvention\u202E <b>until</b> Friday " });
  assert.equal(clientView(s, id).studio.status, "custom");
  assert.equal(clientView(s, id).studio.statusText, "At a convention <b>until</b> Friday");
  assert.throws(() => applyOp(s, { op: "setStudio", customStatus: "" }), BoardError);

  applyOp(s, { op: "setStudio", customStatus: "\u{1D11E}".repeat(100) });
  assert.equal(s.meta.customStatus, "\u{1D11E}".repeat(60));

  // Remembered for next time, but not sent to clients while another status is on
  applyOp(s, { op: "setStudio", status: "break" });
  assert.ok(!("statusText" in clientView(s, id).studio));
  applyOp(s, { op: "setStudio", status: "custom" });
  assert.equal(clientView(s, id).studio.statusText.length, 120);

  // Boards saved before custom statuses existed
  delete s.meta.customStatus;
  s.meta.status = "working";
  applyOp(s, { op: "setStudio", status: "break" });
  assert.throws(() => applyOp(s, { op: "setStudio", status: "custom" }), BoardError);
});

test("clients only see the lists the artist shows them", () => {
  const s = newStudio();
  applyOp(s, { op: "addColumn", name: "Waiting on payment" });
  const priv = s.meta.columns[4];
  assert.equal(priv.shown, false, "new lists start private");
  applyOp(s, { op: "createCard", title: "Alice" });
  applyOp(s, { op: "createCard", title: "Bob" });
  const [alice, bob] = s.cards;
  applyOp(s, { op: "moveCard", id: alice.id, column: priv.id });
  const forBob = clientView(s, bob.id);
  assert.ok(!JSON.stringify(forBob).includes("Waiting on payment"));
  assert.deepEqual(forBob.queue.map((q) => q.name), ["Queue", "In progress", "Review", "Completed"]);
  const forAlice = clientView(s, alice.id);
  assert.ok(!JSON.stringify(forAlice).includes("Waiting on payment"));
  assert.equal(forAlice.card.columnName, "In the works");
  assert.deepEqual(forAlice.queue.at(-1), { name: "In the works", done: false, count: 1, yours: 1 });
  applyOp(s, { op: "updateColumn", colId: priv.id, shown: true });
  assert.equal(clientView(s, bob.id).queue.at(-1).name, "Waiting on payment");
});

test("lists from before the setting: starting lists shown, the artist's own private", () => {
  const s = newStudio();
  s.meta.columns.push({ id: "mine1", name: "Notes to self", done: false });
  for (const c of s.meta.columns) delete c.shown;
  normalize(s);
  assert.deepEqual(s.meta.columns.map((c) => c.shown), [true, true, true, true, false]);
});
