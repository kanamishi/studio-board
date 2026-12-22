// Makes a one-time password reset link: npm run reset-link -- <username>
// Needs the Cloudflare login used for deploying, because it saves a Worker secret.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RESET_HOURS, newResetGrant } from "../src/accounts.js";

const SITE = process.env.SITE || "https://requestviewer.studio-board.workers.dev";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
  if (!process.argv[2]) throw new Error("Usage: npm run reset-link -- <username>");
  const { token, grant } = await newResetGrant(process.argv[2]);

  // Run wrangler through node: calling npx directly doesn't work the same on Windows.
  const pkg = createRequire(import.meta.url).resolve("wrangler/package.json");
  const wrangler = join(dirname(pkg), "bin", "wrangler.js");
  const put = spawnSync(process.execPath, [wrangler, "secret", "put", "RESET_GRANT"], {
    cwd: root,
    input: JSON.stringify(grant),
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (put.status !== 0) throw new Error("Could not save the reset grant to Cloudflare. No link was made.");

  // The new secret takes a few seconds to reach the site. This also checks the account exists.
  let last = "";
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 7000)); // stays under the login rate limit
    try {
      const res = await fetch(`${SITE}/api/reset/check`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: new URL(SITE).origin },
        body: JSON.stringify({ username: grant.username, token }),
      });
      if (res.ok) {
        console.log(`\nReset link for ${grant.username} (works once, for ${RESET_HOURS} hours). Send it only to them:\n`);
        console.log(`${SITE}/reset#u=${grant.username}&t=${token}\n`);
        return;
      }
      last = (await res.json().catch(() => ({}))).error || `HTTP ${res.status}`;
      if (res.status === 404) break;
    } catch (err) {
      last = err.message;
    }
  }
  throw new Error(`The link doesn't work, so don't send it: ${last}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
