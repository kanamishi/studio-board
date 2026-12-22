// Artist accounts: validation, password hashing and session tokens.
// Pure WebCrypto, no Cloudflare APIs, so it can be unit-tested with node.

import { randomId, safeEqual } from "./board.js";

// Cloudflare Workers caps PBKDF2 at 100,000 iterations.
export const PBKDF2_ITERATIONS = 100_000;
export const SESSION_DAYS = 30;
export const MAX_SESSIONS = 20;
export const MAX_BOARDS = 20;
export const MIN_PASSWORD = 8;

export class AccountError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const USERNAME = /^[a-z0-9][a-z0-9_-]{2,23}$/;

// Usernames are case-insensitive: "Mia" and "mia" are the same account.
export function normalizeUsername(v) {
  return typeof v === "string" ? v.trim().toLowerCase() : "";
}

export function checkUsername(v) {
  const u = normalizeUsername(v);
  if (!USERNAME.test(u)) {
    throw new AccountError("Usernames are 3 to 24 letters, numbers, - or _, starting with a letter or number");
  }
  return u;
}

export function checkPassword(v) {
  if (typeof v !== "string" || v.length < MIN_PASSWORD) {
    throw new AccountError(`Passwords need at least ${MIN_PASSWORD} characters`);
  }
  if (v.length > 200) throw new AccountError("That password is too long");
  return v;
}

export function cleanDisplayName(v, fallback) {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  return s || fallback;
}

export function cleanBoardName(v) {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  return s || "My board";
}

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

export async function hashPassword(password, salt = randomId(16), iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations },
    key,
    256
  );
  return { salt, iterations, hash: b64(bits) };
}

export async function verifyPassword(password, stored) {
  if (typeof password !== "string" || !stored) return false;
  const { hash } = await hashPassword(password, stored.salt, stored.iterations);
  return safeEqual(hash, stored.hash);
}

// Session tokens are stored hashed, so a storage leak doesn't hand out logins.
export async function sha256(text) {
  return b64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export function newSessionToken() {
  return randomId(24);
}

// Cookie value is "<username>.<token>" so the worker knows which account to ask.
export function parseSessionCookie(header) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k !== "sb_session") continue;
    const v = rest.join("=");
    const dot = v.indexOf(".");
    if (dot < 1) return null;
    const username = v.slice(0, dot);
    const token = v.slice(dot + 1);
    if (!USERNAME.test(username) || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
    return { username, token };
  }
  return null;
}

export function sessionCookie(username, token, secure) {
  const maxAge = SESSION_DAYS * 86400;
  return `sb_session=${username}.${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

// A long-lived "known device" cookie, set on every successful login. When an account is
// under attack, only devices that have logged in before can keep trying.
const DEVICE_COOKIE_DAYS = 365;
export const MAX_DEVICES = 20;

export function parseDeviceCookie(header) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k !== "sb_device") continue;
    const v = rest.join("=");
    return /^[A-Za-z0-9_-]{20,64}$/.test(v) ? v : null;
  }
  return null;
}

export function deviceCookie(token, secure) {
  return `sb_device=${token}; Path=/api/; HttpOnly; SameSite=Strict; Max-Age=${DEVICE_COOKIE_DAYS * 86400}${secure ? "; Secure" : ""}`;
}

// Wrong passwords for one account from anywhere, in the last hour. Past ACCOUNT_GUARD,
// new devices are paused for that account (devices that logged in before still work).
export const ACCOUNT_GUARD = 20;
const GUARD_WINDOW_MS = 3600_000;

export function recentFailures(times, now = Date.now()) {
  return (Array.isArray(times) ? times : []).filter((t) => now - t < GUARD_WINDOW_MS).slice(-200);
}

export function clearSessionCookie(secure) {
  return `sb_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

// Failed logins: a few free tries, then a growing wait (1 min, 2, 4 … up to 1 h).
export function lockoutUntil(failures, now = Date.now()) {
  if (failures < 5) return 0;
  const minutes = Math.min(60, 2 ** (failures - 5));
  return now + minutes * 60_000;
}

// Lockouts are counted per visitor (hashed IP address), not per account, so a
// stranger typing wrong passwords locks out only themselves, never the artist.
const LOCKOUT_FORGET_MS = 24 * 3600_000;
const MAX_LOCKOUT_ENTRIES = 500;

export function lockedFor(lockouts, who, now = Date.now()) {
  const e = lockouts?.[who];
  return e && e.lockedUntil > now ? e.lockedUntil - now : 0;
}

// Returns a new lockouts object with one more failure for `who`.
export function addFailure(lockouts, who, now = Date.now()) {
  const fresh = Object.entries(lockouts || {}).filter(([, e]) => now - e.last < LOCKOUT_FORGET_MS);
  const map = Object.fromEntries(fresh);
  const failures = (map[who]?.failures ?? 0) + 1;
  map[who] = { failures, lockedUntil: lockoutUntil(failures, now), last: now };
  const keep = Object.entries(map).sort((a, b) => b[1].last - a[1].last).slice(0, MAX_LOCKOUT_ENTRIES);
  return Object.fromEntries(keep);
}

// Forgotten passwords. The site's owner runs `npm run reset-link -- <username>`, which
// saves one "grant" as the RESET_GRANT secret on the Worker (so only someone with access
// to the Cloudflare account can make one) and prints a link holding the matching token.
// The grant has the token's hash, never the token itself.
export const RESET_HOURS = 24;

export async function newResetGrant(username, now = Date.now()) {
  const token = randomId(24);
  const grant = { username: checkUsername(username), hash: await sha256(token), expires: now + RESET_HOURS * 3600_000 };
  return { token, grant };
}

// Returns the grant if this username and token match it and it hasn't expired.
export async function checkResetGrant(secret, username, token, now = Date.now()) {
  const bad = () => new AccountError("This reset link has expired or isn't valid. Ask for a new one.", 403);
  let grant;
  try {
    grant = JSON.parse(secret);
  } catch {}
  if (typeof grant?.hash !== "string" || typeof token !== "string" || !token) throw bad();
  const matches = safeEqual(await sha256(token), grant.hash);
  if (!matches || normalizeUsername(username) !== grant.username || !(grant.expires > now)) throw bad();
  return grant;
}

// The account record as the artist's own browser sees it. No hashes, no keys.
export function publicAccount(acc) {
  return {
    username: acc.username,
    displayName: acc.displayName,
    boards: acc.boards.map(({ id, name }) => ({ id, name })),
  };
}
