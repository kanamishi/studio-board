import { DurableObject } from "cloudflare:workers";
import {
  applyOp,
  addNote,
  markRead,
  artistView,
  clientView,
  newStudio,
  randomId,
  safeEqual,
  BoardError,
} from "./board.js";

const STUDIO_ID = /^[A-Za-z0-9_-]{8,32}$/;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Create a studio. Returns the private artist link pieces.
    if (url.pathname === "/api/studios" && request.method === "POST") {
      const studioId = randomId(9);
      const stub = env.STUDIO.get(env.STUDIO.idFromName(studioId));
      const res = await stub.fetch("https://do/init", { method: "POST" });
      if (!res.ok) return json({ error: "Could not create studio" }, 500);
      const { adminKey } = await res.json();
      return json({ studioId, adminKey });
    }

    // Realtime connection for both artist and clients.
    const m = url.pathname.match(/^\/api\/studios\/([^/]+)\/ws$/);
    if (m) {
      if (!STUDIO_ID.test(m[1])) return json({ error: "Bad studio" }, 400);
      if (request.headers.get("Upgrade") !== "websocket") return json({ error: "Expected websocket" }, 426);
      const stub = env.STUDIO.get(env.STUDIO.idFromName(m[1]));
      return stub.fetch(request);
    }

    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    return env.ASSETS.fetch(request);
  },
};

const AUTH_TIMEOUT_MS = 10_000;
// Chat flood guard, per connection: at most CHAT_BURST messages per CHAT_WINDOW_MS.
const CHAT_BURST = 12;
const CHAT_WINDOW_MS = 10_000;

export class Studio extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.state = null;
    this.chatTimes = new Map(); // socket id -> recent send times (in memory only)
    ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get("state")) ?? null;
    });
  }

  async save() {
    await this.ctx.storage.put("state", this.state);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/init") {
      if (this.state) return json({ error: "Exists" }, 409);
      this.state = newStudio();
      await this.save();
      return json({ adminKey: this.state.meta.adminKey });
    }
    if (!this.state) return json({ error: "Studio not found" }, 404);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authed: false, opened: Date.now() });
    // Drop sockets that never authenticate.
    await this.ctx.storage.setAlarm(Date.now() + AUTH_TIMEOUT_MS + 1000);
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm() {
    const cutoff = Date.now() - AUTH_TIMEOUT_MS;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a?.authed && a?.opened < cutoff) safeClose(ws, 4001, "Auth timeout");
    }
  }

  sockets() {
    return this.ctx.getWebSockets().map((ws) => ({ ws, a: ws.deserializeAttachment() || {} }));
  }

  viewers() {
    return this.sockets()
      .filter(({ a }) => a.authed && a.role === "client")
      .map(({ a }) => ({ id: a.id, cardId: a.cardId }));
  }

  broadcast() {
    const artistBase = { t: "state", ...artistView(this.state), viewers: this.viewers() };
    for (const { ws, a } of this.sockets()) {
      if (!a.authed) continue;
      if (a.role === "artist") send(ws, { ...artistBase, you: a.id });
      else {
        const view = clientView(this.state, a.cardId);
        if (!view) {
          send(ws, { t: "gone" });
          safeClose(ws, 4004, "Project removed");
        } else send(ws, { t: "state", you: a.id, ...view });
      }
    }
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return send(ws, { t: "error", error: "Bad message" });
    }
    const a = ws.deserializeAttachment() || {};

    if (!a.authed) return this.handleAuth(ws, msg);
    if (msg.t === "ping") return send(ws, { t: "pong" });

    try {
      if (a.role === "artist") await this.handleArtist(ws, a, msg);
      else await this.handleClient(ws, a, msg);
    } catch (err) {
      if (err instanceof BoardError) send(ws, { t: "error", error: err.message });
      else throw err;
    }
  }

  handleAuth(ws, msg) {
    if (msg.t !== "auth") return safeClose(ws, 4001, "Not authenticated");
    const meta = this.state.meta;
    if (msg.role === "artist" && safeEqual(msg.key, meta.adminKey)) {
      ws.serializeAttachment({ authed: true, role: "artist", id: randomId(6) });
    } else if (msg.role === "client") {
      const card = this.state.cards.find((c) => c.id === msg.cardId);
      if (!card || !safeEqual(msg.key, card.clientKey)) return safeClose(ws, 4003, "Invalid link");
      ws.serializeAttachment({ authed: true, role: "client", id: randomId(6), cardId: card.id, key: card.clientKey });
    } else {
      return safeClose(ws, 4003, "Invalid link");
    }
    this.broadcast(); // everyone (artist gets the new viewer list)
  }

  async handleArtist(ws, a, msg) {
    if (msg.t === "op" && msg.op?.op === "note") msg = { t: "chat", cardId: msg.op.id, text: msg.op.text };
    if (msg.t === "chat" || msg.t === "typing" || msg.t === "read") {
      const card = this.state.cards.find((c) => c.id === msg.cardId);
      if (!card) throw new BoardError("Project not found");
      return this.handleChat(ws, a, card, "artist", msg);
    }
    if (msg.t === "op") {
      applyOp(this.state, msg.op);
      if (msg.op.op === "setStream") this.state.meta.streamerId = msg.op.live ? a.id : null;
      if (!this.state.meta.live) this.state.meta.streamerId = null;
      await this.save();
      if (msg.op.op === "rotateLink") this.kickStaleClients();
      // If the stream target changed, the old card's viewers get live:false here and hang up.
      this.broadcast();
      return;
    }
    if (msg.t === "signal") {
      const meta = this.state.meta;
      if (!meta.live || meta.streamerId !== a.id) return;
      const target = this.sockets().find(({ a: b }) => b.authed && b.role === "client" && b.id === msg.to);
      if (!target || target.a.cardId !== meta.streamCardId) return;
      send(target.ws, { t: "signal", data: msg.data });
    }
  }

  async handleClient(ws, a, msg) {
    if (msg.t === "note") msg = { t: "chat", text: msg.text };
    if (msg.t === "chat" || msg.t === "typing" || msg.t === "read") {
      const card = this.state.cards.find((c) => c.id === a.cardId);
      if (!card) return;
      return this.handleChat(ws, a, card, "client", msg);
    }
    if (msg.t === "signal") {
      const meta = this.state.meta;
      if (!meta.live || meta.streamCardId !== a.cardId) return;
      const artist = this.sockets().find(({ a: b }) => b.authed && b.role === "artist" && b.id === meta.streamerId);
      if (artist) send(artist.ws, { t: "signal", from: a.id, data: msg.data });
    }
  }

  // Chat between the artist and the client of one project. Only the artist and that
  // project's clients ever receive its messages.
  async handleChat(ws, a, card, from, msg) {
    if (msg.t === "typing") {
      this.sendToChat(card.id, from === "artist" ? "client" : "artist", { t: "typing", cardId: card.id, from });
      return;
    }
    if (msg.t === "read") {
      if (markRead(card, from)) {
        await this.save();
        this.broadcast();
      }
      return;
    }
    // msg.t === "chat"
    if (!this.allowChat(a.id)) throw new BoardError("Slow down a little ♡");
    const note = addNote(card, from, msg.text);
    await this.save();
    this.sendToChat(card.id, "both", { t: "chat", cardId: card.id, note, cardTitle: card.title });
    this.broadcast();
  }

  // to: "artist", "client" or "both"
  sendToChat(cardId, to, payload) {
    for (const { ws, a } of this.sockets()) {
      if (!a.authed) continue;
      if (a.role === "artist" && to !== "client") send(ws, payload);
      else if (a.role === "client" && a.cardId === cardId && to !== "artist") {
        const { cardTitle, ...forClient } = payload; // clients already know their project
        send(ws, forClient);
      }
    }
  }

  allowChat(socketId) {
    const now = Date.now();
    const times = (this.chatTimes.get(socketId) || []).filter((t) => now - t < CHAT_WINDOW_MS);
    if (times.length >= CHAT_BURST) return false;
    times.push(now);
    this.chatTimes.set(socketId, times);
    return true;
  }

  kickStaleClients() {
    for (const { ws, a } of this.sockets()) {
      if (a.role !== "client") continue;
      const card = this.state.cards.find((c) => c.id === a.cardId);
      if (!card || card.clientKey !== a.key) {
        send(ws, { t: "gone" });
        safeClose(ws, 4003, "Link changed");
      }
    }
  }

  async webSocketClose(ws) {
    await this.onGone(ws);
  }

  async webSocketError(ws) {
    await this.onGone(ws);
  }

  async onGone(ws) {
    const a = ws.deserializeAttachment() || {};
    safeClose(ws, 1000, "bye");
    if (!a.authed) return;
    if (a.role === "artist" && this.state.meta.streamerId === a.id) {
      // The streaming tab went away: end the stream.
      this.state.meta.live = false;
      this.state.meta.streamCardId = null;
      this.state.meta.streamerId = null;
      await this.save();
    }
    // getWebSockets() may still include the closing socket; mark it so it is skipped.
    ws.serializeAttachment({ ...a, authed: false });
    this.chatTimes.delete(a.id);
    this.broadcast();
  }
}

function send(ws, msg) {
  try {
    ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
  } catch {}
}

function safeClose(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {}
}
