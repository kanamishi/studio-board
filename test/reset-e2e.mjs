// End-to-end check of password reset links. Starts its own `wrangler dev` with a grant set.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { newResetGrant } from "../src/accounts.js";

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const wrangler = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "bin", "wrangler.js");
const state = mkdtempSync(join(tmpdir(), "reset-e2e-"));

function start(grant) {
  return spawn(process.execPath, [wrangler, "dev", "--port", String(PORT), "--inspector-port", "0", "--persist-to", state, "--var", `RESET_GRANT:${JSON.stringify(grant)}`], { stdio: "ignore" });
}
async function ready() {
  for (let i = 0; i < 60; i++) {
    if (await fetch(`${BASE}/api/me`).then(() => true, () => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev did not start");
}
async function call(path, { method = "POST", body, cookie, origin = BASE } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", origin, ...(cookie && { cookie }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})), cookie: res.headers.get("set-cookie")?.split(";")[0] };
}

const { token, grant } = await newResetGrant("mia");
const server = start(grant);
try {
  await ready();
  const reset = (over = {}, opts = {}) => call("/api/reset", { body: { username: "mia", token, next: "brand new pass", ...over }, ...opts });
  const check = () => call("/api/reset/check", { body: { username: "mia", token } });

  assert.equal((await check()).status, 404, "no such account yet");
  const signup = await call("/api/signup", { body: { username: "mia", password: "old password" } });
  const { boardId } = (await call("/api/boards", { body: { name: "Commissions" }, cookie: signup.cookie })).data;

  assert.equal((await check()).status, 200);
  assert.equal((await reset({ token: "x".repeat(32) })).status, 403, "wrong token");
  assert.equal((await reset({ username: "noa" })).status, 403, "someone else's username");
  assert.equal((await reset({}, { origin: "https://evil.example" })).status, 403, "other site");
  assert.equal((await reset({ next: "short" })).status, 400, "a refused password doesn't use up the link");

  const tries = await Promise.all([reset(), reset()]);
  assert.deepEqual(tries.map((r) => r.status).sort(), [200, 403], "works exactly once, even at the same time");
  const done = tries.find((r) => r.status === 200);
  assert.deepEqual(done.data.boards, [{ id: boardId, name: "Commissions" }], "boards are kept");
  assert.equal((await call("/api/me", { method: "GET", cookie: done.cookie })).status, 200, "logged in");
  assert.equal((await call("/api/me", { method: "GET", cookie: signup.cookie })).status, 401, "old sessions are out");
  assert.equal((await call("/api/login", { body: { username: "mia", password: "old password" } })).status, 401);
  assert.equal((await call("/api/login", { body: { username: "mia", password: "brand new pass" } })).status, 200);
  console.log("reset e2e: all good");
} finally {
  server.kill();
  await new Promise((r) => server.once("exit", r));
  rmSync(state, { recursive: true, force: true });
}
