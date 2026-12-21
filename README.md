# Studio board

A work board for freelance artists with a private, low-latency live screen for clients.

- **You** get a kanban board (Queue, In progress, Review, Completed) for client projects, with stages, due dates and a message thread per project.
- **Each client** gets a private link to *their* project only. They see its progress, your status (working, on a break, offline, and the stage you're on when you're working on their project), and, when you share a window for their project, a live view of your screen.
- **No accounts.** Your studio is opened with a private artist link. Bookmark it: anyone with it can edit your board. Client links can be reset at any time from the project panel.
- **Live chat** with each client: a little message window on both pages, with pop-ups, a soft chime (can be muted), typing dots, "Seen" receipts and unread counts. Each project's chat is private to you and that client. Optional desktop alerts when the tab is in the background.
- **Discreet mode** hides what you're working on: clients only see "In the studio".

Live video goes straight from your browser to the client's browser (WebRTC), so delay is usually well under a second and the server never handles video.

## Run it locally

```sh
npm install
npm run dev        # http://localhost:8787
```

Open http://localhost:8787, press **Create my studio**, add a project, and use **Open as client** in the project panel to see the client page in another tab.

## Deploy (Cloudflare, free tier is enough)

```sh
npx wrangler login
npm run deploy
```

Wrangler prints your URL (`https://studio-board.<your-subdomain>.workers.dev`). Open it and create your studio there.

## Tests

```sh
npm test           # board logic unit tests
npm run dev &      # then, with the dev server running:
npm run test:e2e   # links, privacy between clients, stream signaling, saving
```

## How it works

| Piece | Where |
| --- | --- |
| Worker: creates studios, serves pages, routes realtime connections | `src/worker.js` |
| One Durable Object per studio: stores the board, checks links, relays stream setup messages | `src/worker.js` (`Studio`) |
| Board rules and what each client is allowed to see | `src/board.js` |
| Artist page | `public/studio.html`, `public/studio.js` |
| Client page | `public/view.html`, `public/view.js` |
| Chat window and pop-ups (both pages) | `public/chat.js`, `public/chat.css` |

Links look like `/studio#s=<studio>&k=<artist key>` and `/view#s=<studio>&c=<project>&k=<client key>`. The keys sit after `#`, so they aren't sent in normal page requests or referrers.

## Known limits

- Video is peer to peer using public STUN servers. On very strict networks (some offices and mobile carriers) a client may not connect; adding a TURN server (for example Cloudflare Realtime TURN) to `ICE_SERVERS` in `public/common.js` fixes that.
- Each watching client gets its own upload from your computer, which is fine for a handful of viewers but not for a big audience.
- Only video is shared, no audio.
