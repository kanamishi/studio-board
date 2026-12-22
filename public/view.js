import { connect, hashParams, el, fmtDate, ago, rtcConfig } from "/common.js";
import { createChat } from "/chat.js";

const { s: studioId, c: cardId, k: key } = hashParams();
const $ = (id) => document.getElementById(id);

function fatal(title, text) {
  document.body.replaceChildren(el("main", { class: "center" }, el("div", { class: "hero" }, el("h1", {}, title), el("p", { class: "muted" }, text))));
}
if (!studioId || !cardId || !key) {
  fatal("This link is incomplete", "Ask the artist to send you the full link again.");
  throw new Error("missing link params");
}

let pc = null;
let live = false;

const sock = connect(studioId, { role: "client", cardId, key }, {
  onMessage(msg) {
    if (msg.t === "state") render(msg);
    else if (msg.t === "chat") chat.onMessage(msg);
    else if (msg.t === "typing") chat.onTyping(msg);
    else if (msg.t === "signal") onSignal(msg.data);
    else if (msg.t === "gone") fatal("This link no longer works", "The artist removed this project or made a new link. Ask them for the current one.");
  },
  onStatus(s) {
    $("conn") && ($("conn").textContent = s === "online" ? "" : s === "denied" ? "" : "Reconnecting…");
    if (s === "denied") fatal("This link doesn't work", "It may be old or mistyped. Ask the artist for the current link.");
    if (s === "offline") hangUp();
  },
});

const chat = createChat({ role: "client", send: sock.send });
let paused = false;

function render({ studio, card, queue, live: isLive, paused: isPaused }) {
  document.title = `${card.title} · ${studio.name}`;
  $("studioName").textContent = studio.name;

  const label = { working: "Working", break: "On a break", offline: "Offline", custom: studio.statusText }[studio.status];
  $("statusPill").replaceChildren(el("span", { class: `dot ${isLive && !isPaused ? "live" : studio.status}` }), el("span", { class: "pill-text" }, label));

  let activity;
  if (studio.status === "offline") activity = "Away from the studio";
  else if (studio.status === "break") activity = "Taking a short break";
  else if (studio.status === "custom") activity = studio.statusText;
  else if (!studio.activity) activity = "In the studio";
  else if (studio.activity.yours) activity = studio.activity.stage ? `Working on your project: ${studio.activity.stage}` : "Working on your project";
  else activity = "Working on another project";
  $("activity").textContent = activity;
  $("activityLabel").textContent = `Right now · updated ${ago(studio.updatedAt)}`;

  $("cTag").textContent = card.tag;
  $("cTag").classList.toggle("hidden", !card.tag);
  $("cTitle").textContent = card.title;
  $("cColumn").textContent = card.columnName;
  $("cDesc").textContent = card.description || "";
  $("cDesc").classList.toggle("hidden", !card.description);
  renderQueue(queue || []);
  $("cDue").textContent = card.due ? `Due ${fmtDate(card.due)}` : "";
  $("cBar").style.width = `${card.progress}%`;
  $("cProgress").textContent = card.stages.length ? `${card.progress}% · ${card.stages.filter((s) => s.done).length} of ${card.stages.length} stages done` : `${card.progress}%`;
  $("cStages").replaceChildren(...card.stages.map((s) => el("div", { class: "stage" + (s.done ? " done" : "") }, el("span", {}, (s.done ? "✓ " : "○ ") + s.title))));

  chat.update([{ id: card.id, title: card.title, notes: card.notes, unread: card.unread, seen: card.seenByArtist }], { peer: studio.name });

  live = isLive;
  paused = !!isPaused;
  if (!live) hangUp();
  $("overlay").textContent = !live
    ? "Not streaming right now. When the artist shares their screen for your project, it will appear here on its own."
    : paused
      ? "The artist paused the screen for a moment. It will come back here on its own."
      : "Connecting to the live screen…";
  updatePlayer();
}

// Where this project sits on the artist's board: one row per list the artist shows
// clients, with a dot per project. Other clients' projects are plain dots: the server
// never sends their names or details.
const MAX_DOTS = 24;
function renderQueue(queue) {
  const mine = queue.find((q) => q.yours);
  let summary = "";
  if (mine && mine.done) summary = `Your project is in "${mine.name}"`;
  else if (mine && mine.yours === 1) summary = `You're next in "${mine.name}"`;
  else if (mine) summary = `You're #${mine.yours} in "${mine.name}" · ${mine.yours - 1} ${mine.yours === 2 ? "project" : "projects"} ahead of you`;
  $("qSummary").textContent = summary;
  $("queue").replaceChildren(
    ...queue.map((q) => {
      const shown = Math.min(q.count, MAX_DOTS);
      // keep "you" visible even when the list is longer than the dots we draw
      const youAt = q.yours ? Math.min(q.yours, shown) : 0;
      const dots = [];
      for (let i = 1; i <= shown; i++) {
        const isYou = i === youAt;
        dots.push(el("span", { class: "q-dot" + (isYou ? " you" : ""), title: isYou ? `Your project · #${q.yours}` : "Another client's project" }, isYou ? `You · #${q.yours}` : ""));
      }
      if (q.count > shown) dots.push(el("span", { class: "q-more" }, `+${q.count - shown}`));
      return el("div", { class: "q-row" + (q.yours ? " mine" : "") + (q.done ? " done" : "") },
        el("div", { class: "q-head" }, el("span", { class: "q-name" }, q.name),
          el("span", { class: "count" }, q.count === 1 ? "1 project" : `${q.count} projects`)),
        el("div", { class: "q-dots" }, dots.length ? dots : el("span", { class: "q-empty" }, "Empty")));
    })
  );
}

// The connection stays open while paused, so the picture returns instantly; we just cover it.
function updatePlayer() {
  const v = $("video");
  const showing = !!(v.srcObject && live && !paused);
  v.classList.toggle("hidden", !showing);
  $("overlay").classList.toggle("hidden", showing);
  $("liveTag").classList.toggle("hidden", !showing);
  $("controls").classList.toggle("hidden", !showing);
  if (!showing && document.pictureInPictureElement === v) document.exitPictureInPicture().catch(() => {});
}


// ---------- streaming (viewer side) ----------
let pid = null; // which artist connection pc belongs to

async function onSignal(data) {
  if (!data) return;
  try {
    if (data.sdp?.type === "offer") {
      // Same connection id = the artist is repairing a network blip: keep the connection.
      if (!pc || data.pid !== pid || pc.signalingState !== "stable") newPeer(data.pid);
      await pc.setRemoteDescription(data.sdp);
      lowLatency();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      sock.send({ t: "signal", data: { sdp: pc.localDescription } });
    } else if (data.candidate && pc) {
      await pc.addIceCandidate(data.candidate);
    }
  } catch (err) {
    console.warn("signal error", err);
  }
}

function newPeer(id) {
  hangUp();
  pid = id;
  const me = (pc = new RTCPeerConnection(rtcConfig()));
  me.onicecandidate = (e) => e.candidate && sock.send({ t: "signal", data: { candidate: e.candidate } });
  me.ontrack = (e) => { lowLatency(); showVideo(e.streams[0] || new MediaStream([e.track])); };
  me.onconnectionstatechange = () => {
    if (pc === me && ["failed", "closed"].includes(me.connectionState)) hangUp();
  };
}

// Show frames as soon as they arrive instead of buffering for smoothness we don't need.
function lowLatency() {
  for (const r of pc?.getReceivers() || []) {
    if ("jitterBufferTarget" in r) r.jitterBufferTarget = 0;
    if ("playoutDelayHint" in r) r.playoutDelayHint = 0;
  }
}

function showVideo(stream) {
  const v = $("video");
  v.srcObject = stream;
  updatePlayer();
  v.play().catch(() => {});
}

function hangUp() {
  if (pc) { pc.close(); pc = null; }
  pid = null;
  const v = $("video");
  if (!v) return;
  if (document.pictureInPictureElement === v) document.exitPictureInPicture().catch(() => {});
  v.srcObject = null;
  updatePlayer();
}

$("pipBtn").addEventListener("click", () => {
  const v = $("video");
  if (document.pictureInPictureElement) document.exitPictureInPicture();
  else v.requestPictureInPicture?.().catch(() => {});
});
$("fsBtn").addEventListener("click", () => $("player").requestFullscreen?.());
