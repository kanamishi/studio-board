import { DurableObject } from "cloudflare:workers";
import {
  applyOp,
  addNote,
  markRead,
  artistView,
  clientView,
  normalize,
  newStudio,
  randomId,
  safeEqual,
  BoardError,
} from "./board.js";

import {
  AccountError,
  MAX_BOARDS,
  MAX_SESSIONS,
  SESSION_DAYS,
  checkPassword,
  checkResetGrant,
  checkUsername,
  cleanBoardName,
  cleanDisplayName,
  ACCOUNT_GUARD,
  MAX_DEVICES,
  clearSessionCookie,
  deviceCookie,
  parseDeviceCookie,
  recentFailures,
  addFailure,
  hashPassword,
  lockedFor,
  newSessionToken,
  parseSessionCookie,
  publicAccount,
  sessionCookie,
  sha256,
  verifyPassword,
} from "./accounts.js";

const STUDIO_ID = /^[A-Za-z0-9_-]{8,32}$/;
// Set by this worker on artist websocket requests after checking the session
// cookie. Stripped from anything coming from outside.
const ARTIST_HEADER = "x-sb-artist";

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

// A logged-in answer: the session cookie plus the "known device" cookie.
function loggedIn(r, username, secure) {
  const res = json(r.data.account, 200, { "set-cookie": sessionCookie(username, r.data.token, secure) });
  if (r.data.device) res.headers.append("set-cookie", deviceCookie(r.data.device, secure));
  return res;
}

const studioStub = (env, id) => env.STUDIO.get(env.STUDIO.idFromName(id));
const accountStub = (env, username) => env.ACCOUNT.get(env.ACCOUNT.idFromName(`user:${username}`));

async function callDO(stub, path, body) {
  const res = await stub.fetch(`https://do${path}`, { method: "POST", body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// Browser safety rules for every page: only our own scripts run, nothing can
// frame the pages, no camera/mic/location, and links never leak the page address.
const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; "),
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), display-capture=(self)",
  "Cross-Origin-Opener-Policy": "same-origin",
};

function withSecurityHeaders(res) {
  if (res.status === 101) return res; // websocket upgrades pass through untouched
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}

// The visitor's address as Cloudflare saw it (it can't be faked from outside).
const clientIp = (request) => request.headers.get("CF-Connecting-IP") || "local";

// Per-visitor limits on logging in and signing up (Cloudflare rate limiting).
// Missing bindings (older setups) just skip the check.
async function tooFast(limiter, key) {
  if (!limiter) return false;
  try {
    const { success } = await limiter.limit({ key });
    return !success;
  } catch {
    return false;
  }
}

// Requests that change things must come from our own pages (stops other sites
// from using a logged-in artist's cookie).
function sameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  return origin === url.origin;
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    return withSecurityHeaders(await route(request, env, url));
  },
};

async function route(request, env, url) {
  if (!url.pathname.startsWith("/api/")) {
    // Pages opened on an old address move to the main one (the #… part of links
    // is kept by the browser). API and live connections still answer everywhere,
    // so pages that are already open keep working.
    const home = env.CANONICAL_ORIGIN;
    if (home && url.origin !== home && !url.hostname.match(/^(localhost|127\.0\.0\.1)$/) && request.method === "GET") {
      return Response.redirect(home + url.pathname + url.search, 301);
    }
    return env.ASSETS.fetch(request);
  }
  try {
    return await api(request, env, url);
  } catch (err) {
    if (err instanceof AccountError) return json({ error: err.message }, err.status);
    throw err;
  }
}

async function api(request, env, url) {
  const path = url.pathname;
  const method = request.method;
  const secure = url.protocol === "https:";
  const session = parseSessionCookie(request.headers.get("Cookie"));

  // Realtime connection for both artist and clients.
  const ws = path.match(/^\/api\/studios\/([^/]+)\/ws$/);
  if (ws) {
    const studioId = ws[1];
    if (!STUDIO_ID.test(studioId)) return json({ error: "Bad studio" }, 400);
    if (request.headers.get("Upgrade") !== "websocket") return json({ error: "Expected websocket" }, 426);
    const headers = new Headers(request.headers);
    headers.delete(ARTIST_HEADER);
    if (session && sameOrigin(request, url)) {
      const r = await callDO(accountStub(env, session.username), "/session", { token: session.token });
      if (r.ok && r.data.boards.some((b) => b.id === studioId)) headers.set(ARTIST_HEADER, session.username);
    }
    return studioStub(env, studioId).fetch(new Request(request, { headers }));
  }

  if (method !== "GET" && !sameOrigin(request, url)) return json({ error: "Bad origin" }, 403);

  if (path === "/api/signup" && method === "POST") {
    if (await tooFast(env.SIGNUP_LIMIT, clientIp(request))) {
      return json({ error: "Too many new accounts from here. Wait a minute and try again." }, 429);
    }
    const body = await readJson(request);
    const username = checkUsername(body.username);
    checkPassword(body.password);
    const r = await callDO(accountStub(env, username), "/create", {
      username,
      password: body.password,
      displayName: cleanDisplayName(body.displayName, username),
      device: parseDeviceCookie(request.headers.get("Cookie")),
    });
    if (!r.ok) return json(r.data, r.status);
    return loggedIn(r, username, secure);
  }

  if (path === "/api/login" && method === "POST") {
    if (await tooFast(env.LOGIN_LIMIT, clientIp(request))) {
      return json({ error: "Too many tries. Wait a minute and try again." }, 429);
    }
    const body = await readJson(request);
    let username;
    try {
      username = checkUsername(body.username);
    } catch {
      return json({ error: "Wrong username or password" }, 401);
    }
    const r = await callDO(accountStub(env, username), "/login", {
      password: body.password,
      who: await sha256(clientIp(request)),
      device: parseDeviceCookie(request.headers.get("Cookie")),
    });
    if (!r.ok) return json(r.data, r.status);
    return loggedIn(r, username, secure);
  }

  // Reset links (see newResetGrant). "check" only says whether the link still works.
  if ((path === "/api/reset" || path === "/api/reset/check") && method === "POST") {
    if (await tooFast(env.LOGIN_LIMIT, clientIp(request))) {
      return json({ error: "Too many tries. Wait a minute and try again." }, 429);
    }
    const body = await readJson(request);
    const grant = await checkResetGrant(env.RESET_GRANT, body.username, body.token);
    const check = path === "/api/reset/check";
    const r = await callDO(accountStub(env, grant.username), check ? "/resetCheck" : "/reset", {
      grant: grant.hash,
      next: body.next,
      device: parseDeviceCookie(request.headers.get("Cookie")),
    });
    if (check || !r.ok) return json(r.data, r.status);
    return loggedIn(r, grant.username, secure);
  }

  if (path === "/api/logout" && method === "POST") {
    if (session) await callDO(accountStub(env, session.username), "/logout", { token: session.token });
    return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(secure) });
  }

  // Everything below needs a logged-in artist.
  if (!session) return json({ error: "Please log in" }, 401);
  const account = accountStub(env, session.username);
  const forward = async (action, body = {}) => {
    const r = await callDO(account, action, { ...body, token: session.token });
    const headers = r.status === 401 ? { "set-cookie": clearSessionCookie(secure) } : {};
    return json(r.data, r.status, headers);
  };

  if (path === "/api/me" && method === "GET") return forward("/session");
  if (path === "/api/me" && method === "PATCH") return forward("/rename", await readJson(request));
  if (path === "/api/me/password" && method === "POST") return forward("/password", await readJson(request));
  if (path === "/api/boards" && method === "POST") return forward("/addBoard", await readJson(request));
  if (path === "/api/boards/claim" && method === "POST") return forward("/claimBoard", await readJson(request));
  const board = path.match(/^\/api\/boards\/([A-Za-z0-9_-]{8,32})$/);
  if (board && method === "DELETE") return forward("/deleteBoard", { boardId: board[1] });

  return json({ error: "Not found" }, 404);
}

// One Durable Object per artist account: password hash, sessions and the list
// of boards (studios) the artist owns.
export class Account extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.acc = null;
    ctx.blockConcurrencyWhile(async () => {
      this.acc = (await ctx.storage.get("account")) ?? null;
    });
  }

  async save() {
    await this.ctx.storage.put("account", this.acc);
  }

  async fetch(request) {
    const action = new URL(request.url).pathname;
    const body = await readJson(request);
    try {
      return await this.handle(action, body);
    } catch (err) {
      if (err instanceof AccountError) return json({ error: err.message }, err.status);
      throw err;
    }
  }

  async startSession() {
    const token = newSessionToken();
    const now = Date.now();
    const sessions = Object.fromEntries(
      Object.entries(this.acc.sessions).filter(([, s]) => s.expires > now)
    );
    sessions[await sha256(token)] = { created: now, expires: now + SESSION_DAYS * 86400_000 };
    // Keep only the newest sessions.
    const keep = Object.entries(sessions).sort((a, b) => b[1].created - a[1].created).slice(0, MAX_SESSIONS);
    this.acc.sessions = Object.fromEntries(keep);
    await this.save();
    return token;
  }

  // Remembers this browser as one the artist has logged in from. Returns its token.
  async rememberDevice(token) {
    const t = typeof token === "string" && /^[A-Za-z0-9_-]{20,64}$/.test(token) ? token : newSessionToken();
    const devices = { ...(this.acc.devices || {}), [await sha256(t)]: Date.now() };
    this.acc.devices = Object.fromEntries(Object.entries(devices).sort((a, b) => b[1] - a[1]).slice(0, MAX_DEVICES));
    return t;
  }

  async knownDevice(token) {
    return typeof token === "string" && !!this.acc.devices?.[await sha256(token)];
  }

  async checkSession(token) {
    if (!this.acc || typeof token !== "string") throw new AccountError("Please log in", 401);
    const key = await sha256(token);
    const s = this.acc.sessions[key];
    if (!s || s.expires < Date.now()) throw new AccountError("Please log in", 401);
    return key;
  }

  async handle(action, body) {
    const acc = this.acc;

    if (action === "/create") {
      if (acc) throw new AccountError("That username is taken", 409);
      this.acc = {
        username: body.username,
        displayName: body.displayName,
        password: await hashPassword(body.password),
        boards: [],
        sessions: {},
        lockouts: {},
        devices: {},
        failTimes: [],
        createdAt: Date.now(),
      };
      const device = await this.rememberDevice(body.device);
      const token = await this.startSession();
      return json({ token, device, account: publicAccount(this.acc) });
    }

    if (action === "/login") {
      const wrong = () => new AccountError("Wrong username or password", 401);
      if (!acc) {
        // Same work as a real check, so timing doesn't reveal which usernames exist.
        await hashPassword(String(body.password ?? ""));
        throw wrong();
      }
      const who = typeof body.who === "string" ? body.who : "unknown";
      const wait = lockedFor(acc.lockouts, who);
      if (wait > 0) {
        throw new AccountError(`Too many tries. Wait ${Math.ceil(wait / 60_000)} min and try again.`, 429);
      }
      // Lots of wrong passwords from many places: only known devices may keep trying.
      const known = await this.knownDevice(body.device);
      if (!known && recentFailures(acc.failTimes).length >= ACCOUNT_GUARD) {
        throw new AccountError(
          "This account is getting a lot of wrong passwords, so new devices are paused for up to an hour. Devices you've logged in on before still work.",
          429
        );
      }
      if (!(await verifyPassword(body.password, acc.password))) {
        acc.lockouts = addFailure(acc.lockouts, who);
        acc.failTimes = [...recentFailures(acc.failTimes), Date.now()];
        await this.save();
        throw wrong();
      }
      if (acc.lockouts?.[who]) delete acc.lockouts[who];
      delete acc.failures; // from the old account-wide lockout
      delete acc.lockedUntil;
      const device = await this.rememberDevice(body.device);
      const token = await this.startSession();
      return json({ token, device, account: publicAccount(acc) });
    }

    // The worker has already matched the link's token to the grant.
    if (action === "/resetCheck" || action === "/reset") {
      if (!acc) throw new AccountError("There is no account with that username", 404);
      if (acc.usedReset === body.grant) throw new AccountError("This reset link was already used. Ask for a new one.", 403);
      if (action === "/resetCheck") return json({ ok: true });
      checkPassword(body.next);
      acc.usedReset = body.grant; // before any await, so a link can't be used twice at once
      acc.password = await hashPassword(body.next);
      // Log out everywhere and forget old devices and wrong tries. Boards are untouched.
      acc.sessions = {};
      acc.devices = {};
      acc.lockouts = {};
      acc.failTimes = [];
      const device = await this.rememberDevice(body.device);
      const token = await this.startSession();
      return json({ token, device, account: publicAccount(acc) });
    }

    if (action === "/logout") {
      if (acc) {
        delete acc.sessions[await sha256(String(body.token ?? ""))];
        await this.save();
      }
      return json({ ok: true });
    }

    // Called by a studio when the artist renames a board from the board page.
    if (action === "/boardRenamed") {
      const b = acc?.boards.find((x) => x.id === body.boardId);
      if (b) {
        b.name = cleanBoardName(body.name);
        await this.save();
      }
      return json({ ok: true });
    }

    // Everything below needs a valid session.
    const sessionKey = await this.checkSession(body.token);

    if (action === "/session") return json(publicAccount(acc));

    if (action === "/rename") {
      acc.displayName = cleanDisplayName(body.displayName, acc.username);
      await this.save();
      await Promise.all(
        acc.boards.map((b) => callDO(studioStub(this.env, b.id), "/owner", { owner: acc.username, artistName: acc.displayName }))
      );
      return json(publicAccount(acc));
    }

    if (action === "/password") {
      if (!(await verifyPassword(body.current, acc.password))) throw new AccountError("Your current password is wrong", 403);
      checkPassword(body.next);
      acc.password = await hashPassword(body.next);
      // Log out every other device.
      acc.sessions = { [sessionKey]: acc.sessions[sessionKey] };
      await this.save();
      return json({ ok: true });
    }

    if (action === "/addBoard") {
      if (acc.boards.length >= MAX_BOARDS) throw new AccountError(`You can have up to ${MAX_BOARDS} boards`);
      const name = cleanBoardName(body.name);
      const id = randomId(9);
      const r = await callDO(studioStub(this.env, id), "/init", { id, owner: acc.username, artistName: acc.displayName, name });
      if (!r.ok) throw new AccountError("Could not create the board. Try again.", 500);
      acc.boards.push({ id, name, createdAt: Date.now() });
      await this.save();
      return json({ ...publicAccount(acc), boardId: id });
    }

    if (action === "/claimBoard") {
      // Adds a board made before accounts existed, using its old private artist link.
      if (acc.boards.length >= MAX_BOARDS) throw new AccountError(`You can have up to ${MAX_BOARDS} boards`);
      let s, k;
      try {
        const p = new URLSearchParams(new URL(String(body.link), "https://x").hash.slice(1));
        s = p.get("s");
        k = p.get("k");
      } catch {}
      if (!s || !k || !STUDIO_ID.test(s)) throw new AccountError("That doesn't look like an artist link");
      if (acc.boards.some((b) => b.id === s)) return json({ ...publicAccount(acc), boardId: s });
      const r = await callDO(studioStub(this.env, s), "/claim", { id: s, key: k, owner: acc.username, artistName: acc.displayName });
      if (!r.ok) throw new AccountError("That link doesn't open a board, or it was already added to an account", 400);
      acc.boards.push({ id: s, name: cleanBoardName(r.data.name), createdAt: Date.now() });
      await this.save();
      return json({ ...publicAccount(acc), boardId: s });
    }

    if (action === "/deleteBoard") {
      const b = acc.boards.find((x) => x.id === body.boardId);
      if (!b) throw new AccountError("Board not found", 404);
      await callDO(studioStub(this.env, b.id), "/wipe", { owner: acc.username });
      acc.boards = acc.boards.filter((x) => x !== b);
      await this.save();
      return json(publicAccount(acc));
    }

    return json({ error: "Not found" }, 404);
  }
}

const AUTH_TIMEOUT_MS = 10_000;

// Relay (TURN) for the live screen, from Cloudflare Realtime. Set the TURN_KEY_ID and
// TURN_KEY_API_TOKEN secrets to turn it on; without them streams connect directly.
// Credentials last a day and are reused for 12 hours, shared by everyone on the board.
const TURN_TTL_S = 86400;
const TURN_REUSE_MS = 12 * 3600_000;
async function fetchIceServers(env) {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return null;
  try {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ ttl: TURN_TTL_S }),
    });
    if (!res.ok) return null;
    const { iceServers } = await res.json();
    if (!Array.isArray(iceServers)) return null;
    // Browsers time out on port 53, which some networks block; leave those addresses out.
    return iceServers
      .map((s) => ({ ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }))
      .filter((s) => s.urls.length);
  } catch {
    return null;
  }
}
// Chat flood guard: at most CHAT_BURST messages per CHAT_WINDOW_MS for the artist
// and for each project's clients. Counted per project, not per connection, so
// reconnecting doesn't reset it.
const CHAT_BURST = 12;
const CHAT_WINDOW_MS = 10_000;
// A board is saved as one value (Cloudflare allows 2 MB). Stop new chat messages
// well before that so a busy or spammed board never stops saving.
const MAX_BOARD_BYTES = 1_500_000;

export class Studio extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.state = null;
    this.ice = null; // { servers, at } relay credentials, in memory only
    this.chatTimes = new Map(); // "artist" or "client:<cardId>" -> recent send times (in memory only)
    ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get("state")) ?? null;
      normalize(this.state); // older boards get editable lists in memory; saved on the next change
    });
  }

  async save() {
    await this.ctx.storage.put("state", this.state);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") !== "websocket") return this.internal(url.pathname, await readJson(request));
    if (!this.state) return json({ error: "Studio not found" }, 404);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    // The worker only sets this header after checking the owner's session cookie.
    const verifiedArtist = request.headers.get(ARTIST_HEADER) || null;
    server.serializeAttachment({ authed: false, opened: Date.now(), verifiedArtist });
    // Drop sockets that never authenticate.
    await this.ctx.storage.setAlarm(Date.now() + AUTH_TIMEOUT_MS + 1000);
    return new Response(null, { status: 101, webSocket: client });
  }

  // Requests from the worker or an Account object, never from a browser.
  async internal(path, body) {
    if (path === "/init") {
      if (this.state) return json({ error: "Exists" }, 409);
      this.state = newStudio({ owner: body.owner, artistName: body.artistName, name: body.name });
      this.state.meta.id = body.id;
      await this.save();
      return json({ ok: true });
    }
    if (!this.state) return json({ error: "Studio not found" }, 404);
    const meta = this.state.meta;
    if (path === "/claim") {
      if (meta.owner || !safeEqual(body.key, meta.adminKey)) return json({ error: "Invalid link" }, 403);
      meta.owner = body.owner;
      meta.id = body.id;
      meta.artistName = String(body.artistName ?? "").slice(0, 60);
      if (meta.name === "My studio") meta.name = "My board";
      meta.adminKey = null; // the old artist link stops working
      await this.save();
      // Close any sessions opened with the old link.
      for (const { ws, a } of this.sockets()) if (a.role === "artist") safeClose(ws, 4003, "Moved to an account");
      this.broadcast();
      return json({ name: meta.name });
    }
    if (path === "/owner") {
      if (meta.owner !== body.owner) return json({ error: "Not yours" }, 403);
      meta.artistName = String(body.artistName ?? "").slice(0, 60);
      await this.save();
      this.broadcast();
      return json({ ok: true });
    }
    if (path === "/wipe") {
      if (meta.owner !== body.owner) return json({ error: "Not yours" }, 403);
      for (const { ws } of this.sockets()) {
        send(ws, { t: "gone" });
        safeClose(ws, 4004, "Board deleted");
      }
      this.state = null;
      await this.ctx.storage.deleteAll();
      return json({ ok: true });
    }
    return json({ error: "Not found" }, 404);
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
    if (!this.state) return;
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
    if (!this.state) return safeClose(ws, 4004, "Board deleted");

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

  async handleAuth(ws, msg) {
    if (msg.t !== "auth") return safeClose(ws, 4001, "Not authenticated");
    const meta = this.state.meta;
    const pre = ws.deserializeAttachment() || {};
    const artistOk = meta.owner
      ? pre.verifiedArtist === meta.owner // owned board: logged-in owner only
      : safeEqual(msg.key, meta.adminKey); // board from before accounts: old artist link
    if (msg.role === "artist" && artistOk) {
      ws.serializeAttachment({ authed: true, role: "artist", id: randomId(6) });
    } else if (msg.role === "client") {
      const card = this.state.cards.find((c) => c.id === msg.cardId);
      if (!card || !safeEqual(msg.key, card.clientKey)) return safeClose(ws, 4003, "Invalid link");
      ws.serializeAttachment({ authed: true, role: "client", id: randomId(6), cardId: card.id, key: card.clientKey });
    } else {
      return safeClose(ws, 4003, "Invalid link");
    }
    // Relay settings first, so this page never starts a stream without them.
    await this.sendIce(ws);
    this.broadcast(); // everyone (artist gets the new viewer list)
  }

  // Only logged-in artists and clients with a valid link ever get relay credentials.
  async sendIce(ws) {
    if (!this.ice || Date.now() - this.ice.at > TURN_REUSE_MS) {
      const servers = await fetchIceServers(this.env);
      this.ice = servers ? { servers, at: Date.now() } : null;
    }
    if (this.ice) send(ws, { t: "ice", iceServers: this.ice.servers });
  }

  async handleArtist(ws, a, msg) {
    if (msg.t === "op" && msg.op?.op === "note") msg = { t: "chat", cardId: msg.op.id, text: msg.op.text };
    if (msg.t === "chat" || msg.t === "typing" || msg.t === "read") {
      const card = this.state.cards.find((c) => c.id === msg.cardId);
      if (!card) throw new BoardError("Project not found");
      return this.handleChat(ws, a, card, "artist", msg);
    }
    if (msg.t === "op") {
      const oldName = this.state.meta.name;
      applyOp(this.state, msg.op);
      if (msg.op.op === "setStream") this.state.meta.streamerId = msg.op.live ? a.id : null;
      if (!this.state.meta.live) this.state.meta.streamerId = null;
      await this.save();
      if (msg.op.op === "rotateLink") this.kickStaleClients();
      const meta = this.state.meta;
      if (meta.owner && meta.name !== oldName) {
        // Keep the board list in the artist's account in step.
        const acct = this.env.ACCOUNT.get(this.env.ACCOUNT.idFromName(`user:${meta.owner}`));
        await callDO(acct, "/boardRenamed", { boardId: meta.id, name: meta.name }).catch(() => {});
      }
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
    if (!this.allowChat(from === "artist" ? "artist" : `client:${card.id}`)) throw new BoardError("Slow down a little ♡");
    if (JSON.stringify(this.state).length + String(msg.text ?? "").length * 6 > MAX_BOARD_BYTES) {
      throw new BoardError("This board's chats are full. Delete finished projects to make room.");
    }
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

  allowChat(key) {
    const now = Date.now();
    const times = (this.chatTimes.get(key) || []).filter((t) => now - t < CHAT_WINDOW_MS);
    if (times.length >= CHAT_BURST) return false;
    times.push(now);
    this.chatTimes.set(key, times);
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
    if (!a.authed || !this.state) return;
    if (a.role === "artist" && this.state.meta.streamerId === a.id) {
      // The streaming tab went away: end the stream.
      this.state.meta.live = false;
      this.state.meta.streamCardId = null;
      this.state.meta.streamerId = null;
      await this.save();
    }
    // getWebSockets() may still include the closing socket; mark it so it is skipped.
    ws.serializeAttachment({ ...a, authed: false });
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
