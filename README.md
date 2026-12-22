# Studio board

A work board for freelance artists with a private, low-latency live screen for clients.

- **You** get a kanban board (Queue, In progress, Review, Completed) for client projects, with stages, due dates and a message thread per project.
- **Each client** gets a private link to *their* project only. They see its progress, your status (working, on a break, offline or a short custom status you type yourself, and the stage you're on when you're working on their project), and, when you share a window for their project, a live view of your screen.
- **Artist accounts.** You sign up with a username and password and log in from any device. Clients never need an account: they open their private link. Client links can be reset at any time from the project panel.
- **Your name, not "My studio".** Clients see your artist name. Change it under **Account**.
- **Several boards.** Keep separate boards (for example "Live2D commissions" and "Illustrations"), each with its own client projects. Board names are only shown to you.
- **Live chat** with each client: a little message window on both pages, with pop-ups, a soft chime (can be muted), typing dots, "Seen" receipts and unread counts. Each project's chat is private to you and that client. Optional desktop alerts when the tab is in the background.
- **Custom status.** Pick **Custom** and type up to 60 characters, for example "At a convention until Friday". Clients see it instead of Working, Break or Offline, and your last one is remembered.
- **Discreet mode** hides what you're working on: clients only see "In the studio".

Live video goes straight from your browser to the client's browser (WebRTC), so delay is usually well under a second and the server never handles video.

## Run it locally

```sh
npm install
npm run dev        # http://localhost:8787
```

Open http://localhost:8787, create an account, add a project, and use **Open as client** in the project panel to see the client page in another tab.

## Deploy (Cloudflare, free tier is enough)

```sh
npx wrangler login
npm run deploy
```

This deploys two Workers: `studio-board` (the app and all its data) and `requestviewer` (in `front/`, a tiny front door that passes everything to `studio-board`, giving the nicer address). Set `CANONICAL_ORIGIN` in `wrangler.jsonc` to the front door's address; pages opened on any other address are sent there. Wrangler prints your URL (`https://studio-board.<your-subdomain>.workers.dev`). Open it and create your account there.

Had a studio from before accounts? Log in and open its old artist link (or paste it under **Account → Add a board from an old artist link**). It joins your account and the old link stops working.

## Security

- Passwords are hashed (PBKDF2); session cookies are HttpOnly, Secure, SameSite=Lax and stored hashed.
- Wrong passwords lock out the visitor's address (not the account), so strangers can't lock an artist out.
- Each browser that logs in gets a long-lived "known device" cookie. If an account gets 20+ wrong passwords in an hour (from anywhere), only known devices can keep trying for that hour.
- Lists can be private (new lists are). Clients only see the names and counts of lists the artist shows; a client whose project sits in a private list sees "In the works".
- Logins (10 a minute) and sign-ups (5 a minute) are rate-limited per address with Cloudflare's rate limiting binding.
- Chat is limited to 12 messages per 10 seconds per project side, even across reconnects, and boards stop accepting chat before they reach Cloudflare's storage limit.
- Every page is sent with a strict Content-Security-Policy (only our own scripts), no framing, no referrer, and camera/mic/location turned off.

## When an artist forgets their password

Check that the request really comes from them, then run this where you deploy from (it needs the same Cloudflare login):

```sh
npm run reset-link -- <username>
```

It prints a link to send them privately. The link works once, for 24 hours, and lets them choose a new password. Their boards, chats and client links stay as they are, and every other device is logged out. Making a new link cancels the previous one. Saving the link's grant restarts the site for a moment, so open pages reconnect.

## Hiding IP addresses during streams (optional relay)

By default the live screen connects browser to browser, so the artist and the client can see each other's IP address. To route every stream through Cloudflare's relay (TURN) instead, so neither side sees the other's address:

1. In the Cloudflare dashboard, open **Realtime → TURN Server** and create a TURN key. Copy its **Key ID** and **API token**.
2. Save them as secrets on the `studio-board` Worker:
   ```sh
   npx wrangler secret put TURN_KEY_ID
   npx wrangler secret put TURN_KEY_API_TOKEN
   ```

That's it, no redeploy needed. Pages then get relay details after login and only connect through the relay. The first 1,000 GB a month are free, then $0.05/GB. If the relay can't be reached, streams fall back to connecting directly.

## Tests

```sh
npm test           # board logic unit tests
npm run dev &      # then, with the dev server running:
npm run test:e2e   # accounts, links, privacy between clients, stream signaling, saving
npm run test:reset # password reset links (starts its own dev server)
```

## How it works

| Piece | Where |
| --- | --- |
| Worker: accounts API, serves pages, routes realtime connections | `src/worker.js` |
| One Durable Object per artist account: password hash, sessions, list of boards | `src/worker.js` (`Account`) |
| Password hashing (PBKDF2), session cookie, validation | `src/accounts.js` |
| One Durable Object per board ("studio"): stores the board, checks links, relays stream setup messages | `src/worker.js` (`Studio`) |
| Board rules and what each client is allowed to see | `src/board.js` |
| Artist page | `public/studio.html`, `public/studio.js` |
| Client page | `public/view.html`, `public/view.js` |
| Chat window and pop-ups (both pages) | `public/chat.js`, `public/chat.css` |

## Data model (other features build on this)

- **Account** (Durable Object named `user:<username>`): `{ username, displayName, password: { salt, iterations, hash }, boards: [{ id, name, createdAt }], sessions: { sha256(token): { created, expires } }, lockouts: { sha256(ip): { failures, lockedUntil, last } } }`.
- **Board / studio** (Durable Object named by board id): `{ meta: { id, owner, artistName, name, status, customStatus, stage, activeCardId, discreet, live, streamCardId, adminKey }, cards: [...] }`. `owner` is the account username; `artistName` is copied from the account and pushed to every board when it changes; `name` is the board's own name (artist-only). `adminKey` is only set on boards from before accounts that haven't been added to one yet.
- **Card** = one client project, unchanged: `{ id, clientKey, title, tag, due, column, stages, notes, updatedAt }`.

Artist page: `/studio#b=<board>`. The artist's websocket is accepted only when the worker has checked the session cookie and that the board belongs to that account. Client links: `/view#s=<board>&c=<project>&k=<client key>`. The keys sit after `#`, so they aren't sent in normal page requests or referrers.

Security notes: passwords are hashed with PBKDF2-SHA256 (100,000 iterations, the Workers maximum) and a per-user salt; sessions are random tokens in an HttpOnly, SameSite=Lax cookie, stored hashed; requests that change things must come from the site's own origin; 5 wrong passwords lock the account for 1 minute, doubling up to an hour; changing the password logs out other devices. There is no email reset; the site's owner can make a one-time reset link (the Worker's `RESET_GRANT` secret holds only a hash of its token).

## Known limits

- Video is peer to peer using public STUN servers. On very strict networks (some offices and mobile carriers) a client may not connect; adding a TURN server (for example Cloudflare Realtime TURN) to `ICE_SERVERS` in `public/common.js` fixes that.
- Each watching client gets its own upload from your computer, which is fine for a handful of viewers but not for a big audience.
- Only video is shared, no audio.
