import { test } from "node:test";
import assert from "node:assert/strict";
import { newStudio, applyOp, clientView, artistView, progress, safeEqual, BoardError } from "../src/board.js";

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
  assert.equal(progress(card), 0);
  applyOp(s, { op: "toggleStage", id: card.id, stageId: card.stages[0].id });
  assert.equal(progress(card), 50);
  applyOp(s, { op: "moveCard", id: card.id, column: "done" });
  assert.equal(progress(card), 100);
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
