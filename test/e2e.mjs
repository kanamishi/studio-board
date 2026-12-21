// End-to-end check against a running `wrangler dev` (BASE env var, default localhost:8787).
import assert from "node:assert/strict";
const BASE = process.env.BASE || "http://127.0.0.1:8787";
const WS = BASE.replace(/^http/, "ws");

function open(studioId, auth) {
  const ws = new WebSocket(`${WS}/api/studios/${studioId}/ws`);
  const inbox = [];
  const waiters = [];
  ws.closed = new Promise((r) => ws.addEventListener("close", (e) => r(e)));
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    const w = waiters.findIndex((x) => x.pred(m));
    if (w >= 0) waiters.splice(w, 1)[0].resolve(m);
    else inbox.push(m);
  });
  ws.next = (pred = () => true, ms = 3000) => {
    const i = inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout waiting for message")), ms);
      waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
    });
  };
  ws.drain = () => inbox.splice(0);
  ws.json = (m) => ws.send(JSON.stringify(m));
  return new Promise((r) => ws.addEventListener("open", () => { ws.json({ t: "auth", ...auth }); r(ws); }));
}

const { studioId, adminKey } = await (await fetch(`${BASE}/api/studios`, { method: "POST" })).json();
const artist = await open(studioId, { role: "artist", key: adminKey });
let st = await artist.next((m) => m.t === "state");
assert.equal(st.cards.length, 0);
assert.ok(!JSON.stringify(st).includes(adminKey), "admin key not echoed");

artist.json({ t: "op", op: { op: "createCard", title: "Alice rig" } });
artist.json({ t: "op", op: { op: "createCard", title: "Bob emotes" } });
st = await artist.next((m) => m.t === "state" && m.cards.length === 2);
const [alice, bob] = st.cards;

// Wrong key is rejected
const bad = await open(studioId, { role: "client", cardId: alice.id, key: "nope" });
assert.equal((await bad.closed).code, 4003);
const badArtist = await open(studioId, { role: "artist", key: "nope" });
assert.equal((await badArtist.closed).code, 4003);

// Client connects and only sees their card
const client = await open(studioId, { role: "client", cardId: alice.id, key: alice.clientKey });
let cs = await client.next((m) => m.t === "state");
assert.equal(cs.card.title, "Alice rig");
assert.ok(!JSON.stringify(cs).includes("Bob"), "no other client data");
assert.equal(cs.live, false);
st = await artist.next((m) => m.t === "state" && m.viewers.length === 1);
assert.equal(st.viewers[0].cardId, alice.id);
const viewerId = st.viewers[0].id;

// Client note reaches the artist
client.json({ t: "note", text: "Love it!" });
st = await artist.next((m) => m.t === "state" && m.cards.some((c) => c.notes.length));
assert.equal(st.cards.find((c) => c.id === alice.id).notes[0].text, "Love it!");

// Clients can't run artist ops
client.json({ t: "op", op: { op: "deleteCard", id: alice.id } });

// Status + stage
artist.json({ t: "op", op: { op: "setStudio", status: "working", activeCardId: alice.id, stage: "Hair physics" } });
cs = await client.next((m) => m.t === "state" && m.studio.status === "working");
assert.deepEqual(cs.studio.activity, { yours: true, stage: "Hair physics" });

// Signals are not relayed before going live
artist.json({ t: "signal", to: viewerId, data: { sdp: { type: "offer", sdp: "x" } } });

// Go live for Bob: Alice must not see live, and signals to Alice are blocked
artist.json({ t: "op", op: { op: "setStream", live: true, cardId: bob.id } });
cs = await client.next((m) => m.t === "state" && m.studio.status === "working" && m.live === false);
artist.json({ t: "signal", to: viewerId, data: { sdp: { type: "offer", sdp: "blocked" } } });

// Go live for Alice: signals flow both ways
artist.json({ t: "op", op: { op: "setStream", live: true, cardId: alice.id } });
cs = await client.next((m) => m.t === "state" && m.live === true);
artist.json({ t: "signal", to: viewerId, data: { sdp: { type: "offer", sdp: "ok" } } });
const sig = await client.next((m) => m.t === "signal");
assert.equal(sig.data.sdp.sdp, "ok", "only the allowed offer arrives");
client.json({ t: "signal", data: { sdp: { type: "answer", sdp: "ans" } } });
const back = await artist.next((m) => m.t === "signal");
assert.equal(back.from, viewerId);
assert.equal(back.data.sdp.sdp, "ans");

// Incognito: client is told to show the pause screen, and back
artist.json({ t: "op", op: { op: "setIncognito", on: true } });
cs = await client.next((m) => m.t === "state" && m.paused === true);
assert.equal(cs.live, true);
artist.json({ t: "op", op: { op: "setIncognito", on: false } });
cs = await client.next((m) => m.t === "state" && m.paused === false);

// Artist tab closing ends the stream
artist.close();
cs = await client.next((m) => m.t === "state" && m.live === false);

// Card still exists (client delete attempt was ignored); rotating the link kicks the client
const artist2 = await open(studioId, { role: "artist", key: adminKey });
st = await artist2.next((m) => m.t === "state");
assert.equal(st.cards.length, 2);
assert.equal(st.meta.live, false);
artist2.json({ t: "op", op: { op: "rotateLink", id: alice.id } });
assert.equal((await client.closed).code, 4003);

// State persisted
artist2.close();
const artist3 = await open(studioId, { role: "artist", key: adminKey });
st = await artist3.next((m) => m.t === "state");
assert.equal(st.meta.stage, "Hair physics");
artist3.close();
console.log("E2E OK");
process.exit(0);
