import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkUsername,
  checkPassword,
  hashPassword,
  verifyPassword,
  parseSessionCookie,
  sessionCookie,
  lockoutUntil,
  addFailure,
  lockedFor,
  publicAccount,
  newResetGrant,
  checkResetGrant,
  AccountError,
} from "../src/accounts.js";
import { newStudio, clientView, artistView, applyOp } from "../src/board.js";

test("usernames are case-insensitive and validated", () => {
  assert.equal(checkUsername("  Mia_Draws "), "mia_draws");
  for (const bad of ["ab", "-mia", "mia draws", "a".repeat(25), "", null]) {
    assert.throws(() => checkUsername(bad), AccountError);
  }
});

test("passwords need 8+ characters", () => {
  assert.throws(() => checkPassword("short"), AccountError);
  assert.equal(checkPassword("long enough"), "long enough");
});

test("password hashes verify only the right password", async () => {
  const stored = await hashPassword("correct horse");
  assert.notEqual(stored.hash, "correct horse");
  assert.ok(await verifyPassword("correct horse", stored));
  assert.ok(!(await verifyPassword("Correct horse", stored)));
  const again = await hashPassword("correct horse");
  assert.notEqual(again.hash, stored.hash, "salted");
});

test("session cookie round-trips and rejects junk", () => {
  const token = "A".repeat(32);
  const c = sessionCookie("mia", token, true);
  assert.match(c, /HttpOnly/);
  assert.match(c, /Secure/);
  assert.deepEqual(parseSessionCookie(`x=1; ${c.split(";")[0]}`), { username: "mia", token });
  assert.equal(parseSessionCookie("sb_session=../etc.passwd"), null);
  assert.equal(parseSessionCookie("other=1"), null);
});

test("failed logins lock out with growing waits", () => {
  assert.equal(lockoutUntil(4, 0), 0);
  assert.equal(lockoutUntil(5, 0), 60_000);
  assert.equal(lockoutUntil(7, 0), 4 * 60_000);
  assert.equal(lockoutUntil(50, 0), 60 * 60_000);
});

test("public account has no secrets", () => {
  const acc = { username: "mia", displayName: "Mia", password: { hash: "h" }, sessions: { x: {} }, boards: [{ id: "b1", name: "B", createdAt: 1 }] };
  assert.deepEqual(publicAccount(acc), { username: "mia", displayName: "Mia", boards: [{ id: "b1", name: "B" }] });
});

test("owned boards have no admin key and clients see the artist's name", () => {
  const s = newStudio({ owner: "mia", artistName: "Mia Draws", name: "Live2D" });
  assert.equal(s.meta.adminKey, null);
  applyOp(s, { op: "createCard", title: "Rig" });
  const v = clientView(s, s.cards[0].id);
  assert.equal(v.studio.name, "Mia Draws");
  assert.ok(!JSON.stringify(v).includes("Live2D"), "board name stays private");
  assert.equal(artistView(s).meta.name, "Live2D");
  const legacy = newStudio();
  assert.ok(legacy.meta.adminKey.length > 20);
  assert.equal(legacy.meta.owner, null);
});

test("lockouts are per visitor, so strangers can't lock out the artist", () => {
  let l = {};
  for (let i = 0; i < 5; i++) l = addFailure(l, "stranger", 1000);
  assert.ok(lockedFor(l, "stranger", 1000) > 0);
  assert.equal(lockedFor(l, "artist", 1000), 0);
  // forgotten after a day
  l = addFailure(l, "other", 1000 + 25 * 3600_000);
  assert.equal(l.stranger, undefined);
});

test("known-device cookie parses and is scoped to the API", async () => {
  const { parseDeviceCookie, deviceCookie, recentFailures } = await import("../src/accounts.js");
  const t = "a".repeat(32);
  assert.equal(parseDeviceCookie(`x=1; sb_device=${t}; sb_session=u.v`), t);
  assert.equal(parseDeviceCookie("sb_device=<script>"), null);
  assert.match(deviceCookie(t, true), /Path=\/api\/; HttpOnly; SameSite=Strict; .*Secure/);
  assert.deepEqual(recentFailures([0, 1000, 3_700_000], 3_700_500), [3_700_000]);
});

test("reset grants match only their own username and token, until they expire", async () => {
  const now = 1_000_000;
  const { token, grant } = await newResetGrant("Mia", now);
  const secret = JSON.stringify(grant);
  assert.ok(!secret.includes(token), "the token itself is never stored");
  assert.equal((await checkResetGrant(secret, "mia", token, now)).username, "mia");
  const refused = (...args) => assert.rejects(checkResetGrant(...args), AccountError);
  await refused(secret, "noa", token, now);
  await refused(secret, "mia", "x".repeat(32), now);
  await refused(secret, "mia", undefined, now);
  await refused(secret, "mia", token, grant.expires);
  await refused(undefined, "mia", token, now);
  await refused("not json", "mia", token, now);
  await refused("{}", "mia", token, now);
});
