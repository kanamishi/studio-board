// End-to-end check against a running `wrangler dev` (BASE env var, default localhost:8787).
import assert from "node:assert/strict";
const BASE = process.env.BASE || "http://127.0.0.1:8787";
const WS = BASE.replace(/^http/, "ws");

function open(studioId, auth, headers) {
  const ws = new WebSocket(`${WS}/api/studios/${studioId}/ws`, headers ? { headers } : undefined);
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
      const t = setTimeout(() => reject(new Error("timeout waiting for message: " + pred)), ms);
      waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
    });
  };
  ws.drain = () => inbox.splice(0);
  ws.json = (m) => ws.send(JSON.stringify(m));
  return new Promise((r) => ws.addEventListener("open", () => { ws.json({ t: "auth", ...auth }); r(ws); }));
}

// ---------- accounts ----------
const ORIGIN = new URL(BASE).origin;
async function call(path, { method = "POST", body, cookie, origin = ORIGIN } = {}) {
  const headers = { "content-type": "application/json" };
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const setCookie = res.headers.get("set-cookie");
  return { status: res.status, data: await res.json().catch(() => ({})), cookie: setCookie?.split(";")[0] };
}
const uname = `mia${Date.now().toString(36)}`;
const password = "hunter2hunter2";

assert.equal((await call("/api/signup", { body: { username: uname, password: "short" } })).status, 400);
assert.equal((await call("/api/signup", { body: { username: uname, password }, origin: "https://evil.example" })).status, 403);
const signup = await call("/api/signup", { body: { username: uname.toUpperCase(), password, displayName: "Mia Draws" } });
assert.equal(signup.status, 200);
assert.equal(signup.data.username, uname, "usernames are lowercased");
assert.equal((await call("/api/signup", { body: { username: uname, password } })).status, 409, "taken");
let cookie = signup.cookie;
assert.match(cookie, /^sb_session=/);

assert.equal((await call("/api/me", { method: "GET" })).status, 401, "no cookie, no account");
assert.equal((await call("/api/login", { body: { username: uname, password: "wrongwrong" } })).status, 401);
const login = await call("/api/login", { body: { username: uname, password } });
assert.equal(login.status, 200);
assert.ok(!JSON.stringify(login.data).includes("hash"), "no password hash leaks");
cookie = login.cookie;

let me = (await call("/api/boards", { body: { name: "Live2D commissions" }, cookie })).data;
const studioId = me.boardId;
me = (await call("/api/boards", { body: { name: "Illustrations" }, cookie })).data;
const otherBoard = me.boardId;
assert.deepEqual(me.boards.map((b) => b.name), ["Live2D commissions", "Illustrations"]);

const artistHeaders = { cookie, origin: ORIGIN };
const artist = await open(studioId, { role: "artist" }, artistHeaders);
let st = await artist.next((m) => m.t === "state");
assert.equal(st.cards.length, 0);
assert.equal(st.meta.artistName, "Mia Draws");

// No cookie, a cookie from another site, or someone else's account: no artist access
const noCookie = await open(studioId, { role: "artist" });
assert.equal((await noCookie.closed).code, 4003);
const crossSite = await open(studioId, { role: "artist" }, { cookie, origin: "https://evil.example" });
assert.equal((await crossSite.closed).code, 4003);
const intruder = await call("/api/signup", { body: { username: `${uname}x`, password } });
const intruderWs = await open(studioId, { role: "artist" }, { cookie: intruder.cookie, origin: ORIGIN });
assert.equal((await intruderWs.closed).code, 4003);
// Forged internal header from outside is ignored
const forged = await open(studioId, { role: "artist" }, { "x-sb-artist": uname, origin: ORIGIN });
assert.equal((await forged.closed).code, 4003);

artist.json({ t: "op", op: { op: "createCard", title: "Alice rig" } });
artist.json({ t: "op", op: { op: "createCard", title: "Bob emotes" } });
st = await artist.next((m) => m.t === "state" && m.cards.length === 2);
const [alice, bob] = st.cards;

// Wrong key is rejected
const bad = await open(studioId, { role: "client", cardId: alice.id, key: "nope" });
assert.equal((await bad.closed).code, 4003);

// Client connects and only sees their card
const client = await open(studioId, { role: "client", cardId: alice.id, key: alice.clientKey });
let cs = await client.next((m) => m.t === "state");
assert.equal(cs.card.title, "Alice rig");
assert.equal(cs.studio.name, "Mia Draws", "client sees the artist's name");
assert.ok(!JSON.stringify(cs).includes("Live2D commissions"), "board name stays private");
assert.ok(!JSON.stringify(cs).includes("Bob"), "no other client data");
assert.equal(cs.live, false);
st = await artist.next((m) => m.t === "state" && m.viewers.length === 1);
assert.equal(st.viewers[0].cardId, alice.id);
const viewerId = st.viewers[0].id;

// Client note reaches the artist
client.json({ t: "note", text: "Love it!" });
st = await artist.next((m) => m.t === "state" && m.cards.some((c) => c.notes.length));
assert.equal(st.cards.find((c) => c.id === alice.id).notes[0].text, "Love it!");

// Live chat: a chat event pops up for the artist, with unread count, typing and read receipts
const popped = await artist.next((m) => m.t === "chat");
assert.equal(popped.cardId, alice.id);
assert.equal(popped.cardTitle, "Alice rig");
assert.equal(popped.note.from, "client");
assert.equal(st.cards.find((c) => c.id === alice.id).unread, 1);
const bobClient = await open(studioId, { role: "client", cardId: bob.id, key: bob.clientKey });
await bobClient.next((m) => m.t === "state");
client.json({ t: "typing" });
assert.equal((await artist.next((m) => m.t === "typing")).cardId, alice.id);
artist.json({ t: "typing", cardId: alice.id });
await client.next((m) => m.t === "typing");
artist.json({ t: "read", cardId: alice.id });
st = await artist.next((m) => m.t === "state" && m.cards.find((c) => c.id === alice.id).unread === 0);
cs = await client.next((m) => m.t === "state" && m.card.seenByArtist > 0);
artist.json({ t: "chat", cardId: alice.id, text: "Thank you ♡" });
const reply = await client.next((m) => m.t === "chat" && m.note.from === "artist");
assert.equal(reply.note.text, "Thank you ♡");
assert.ok(!("cardTitle" in reply));
cs = await client.next((m) => m.t === "state" && m.card.unread === 1);
// Bob's client never sees Alice's chat or typing
await new Promise((r) => setTimeout(r, 300));
assert.ok(!bobClient.drain().some((m) => m.t === "chat" || m.t === "typing" || JSON.stringify(m).includes("Love it")), "chat is private per project");
// Flood guard
for (let i = 0; i < 15; i++) client.json({ t: "chat", text: `spam ${i}` });
await client.next((m) => m.t === "error" && /slow down/i.test(m.error));
bobClient.close();
artist.drain();
client.drain();

// Clients can't run artist ops
client.json({ t: "op", op: { op: "deleteCard", id: alice.id } });

// Status + stage
artist.json({ t: "op", op: { op: "setStudio", status: "working", activeCardId: alice.id, stage: "Hair physics" } });
cs = await client.next((m) => m.t === "state" && m.studio.status === "working");
assert.deepEqual(cs.studio.activity, { yours: true, stage: "Hair physics" });

// Custom status
artist.json({ t: "op", op: { op: "setStudio", status: "custom", customStatus: "Sketching at the cafe" } });
cs = await client.next((m) => m.t === "state" && m.studio.status === "custom");
assert.equal(cs.studio.statusText, "Sketching at the cafe");
artist.json({ t: "op", op: { op: "setStudio", status: "working" } });
cs = await client.next((m) => m.t === "state" && m.studio.status === "working");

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
const artist2 = await open(studioId, { role: "artist" }, artistHeaders);
st = await artist2.next((m) => m.t === "state");
assert.equal(st.cards.length, 2);
assert.equal(st.meta.live, false);
artist2.json({ t: "op", op: { op: "rotateLink", id: alice.id } });
assert.equal((await client.closed).code, 4003);

// State persisted
artist2.close();
const artist3 = await open(studioId, { role: "artist" }, artistHeaders);
st = await artist3.next((m) => m.t === "state");
assert.equal(st.meta.stage, "Hair physics");

// Renaming the artist reaches connected clients of every board
const bobClient2 = await open(studioId, { role: "client", cardId: bob.id, key: bob.clientKey });
await bobClient2.next((m) => m.t === "state");
assert.equal((await call("/api/me", { method: "PATCH", body: { displayName: "Mia ✿" }, cookie })).status, 200);
cs = await bobClient2.next((m) => m.t === "state" && m.studio.name === "Mia ✿");

// Renaming a board from the board page updates the account's board list
artist3.json({ t: "op", op: { op: "setStudio", name: "Rigs" } });
await artist3.next((m) => m.t === "state" && m.meta.name === "Rigs");
me = (await call("/api/me", { method: "GET", cookie })).data;
assert.equal(me.boards.find((b) => b.id === studioId).name, "Rigs");

// Deleting a board kicks its clients and removes it from the account
const del = await call(`/api/boards/${studioId}`, { method: "DELETE", cookie });
assert.deepEqual(del.data.boards.map((b) => b.id), [otherBoard]);
assert.equal((await bobClient2.closed).code, 4004);
assert.equal((await call(`/api/boards/${otherBoard}`, { method: "DELETE", cookie: intruder.cookie })).status, 404, "can't delete others' boards");

// Changing the password logs out other sessions
const second = (await call("/api/login", { body: { username: uname, password } })).cookie;
assert.equal((await call("/api/me/password", { body: { current: "nope", next: "newpassword1" }, cookie })).status, 403);
assert.equal((await call("/api/me/password", { body: { current: password, next: "newpassword1" }, cookie })).status, 200);
assert.equal((await call("/api/me", { method: "GET", cookie: second })).status, 401);
assert.equal((await call("/api/me", { method: "GET", cookie })).status, 200);

// Logout ends the session
await call("/api/logout", { cookie });
assert.equal((await call("/api/me", { method: "GET", cookie })).status, 401);

// Lockout after repeated wrong passwords
for (let i = 0; i < 5; i++) await call("/api/login", { body: { username: uname, password: "wrongwrong" } });
assert.equal((await call("/api/login", { body: { username: uname, password: "newpassword1" } })).status, 429);
console.log("E2E OK");
process.exit(0);
