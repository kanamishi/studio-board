import { connect, hashParams, el, fmtDate, ago, COLUMN_LABELS, renderNotes, ICE_SERVERS } from "/common.js";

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
let lastNotesLen = -1;

const sock = connect(studioId, { role: "client", cardId, key }, {
  onMessage(msg) {
    if (msg.t === "state") render(msg);
    else if (msg.t === "signal") onSignal(msg.data);
    else if (msg.t === "gone") fatal("This link no longer works", "The artist removed this project or made a new link. Ask them for the current one.");
  },
  onStatus(s) {
    $("conn") && ($("conn").textContent = s === "online" ? "" : s === "denied" ? "" : "Reconnecting…");
    if (s === "denied") fatal("This link doesn't work", "It may be old or mistyped. Ask the artist for the current link.");
    if (s === "offline") hangUp();
  },
});

function render({ studio, card, live: isLive }) {
  document.title = `${card.title} · ${studio.name}`;
  $("studioName").textContent = studio.name;

  const label = { working: "Working", break: "On a break", offline: "Offline" }[studio.status];
  $("statusPill").replaceChildren(el("span", { class: `dot ${isLive ? "live" : studio.status}` }), el("span", {}, label));

  let activity;
  if (studio.status === "offline") activity = "Away from the studio";
  else if (studio.status === "break") activity = "Taking a short break";
  else if (!studio.activity) activity = "In the studio";
  else if (studio.activity.yours) activity = studio.activity.stage ? `Working on your project: ${studio.activity.stage}` : "Working on your project";
  else activity = "Working on another project";
  $("activity").textContent = activity;
  $("activityLabel").textContent = `Right now · updated ${ago(studio.updatedAt)}`;

  $("cTag").textContent = card.tag;
  $("cTag").classList.toggle("hidden", !card.tag);
  $("cTitle").textContent = card.title;
  $("cColumn").textContent = COLUMN_LABELS[card.column];
  $("cDue").textContent = card.due ? `Due ${fmtDate(card.due)}` : "";
  $("cBar").style.width = `${card.progress}%`;
  $("cProgress").textContent = card.stages.length ? `${card.progress}% · ${card.stages.filter((s) => s.done).length} of ${card.stages.length} stages done` : `${card.progress}%`;
  $("cStages").replaceChildren(...card.stages.map((s) => el("div", { class: "stage" + (s.done ? " done" : "") }, el("span", {}, (s.done ? "✓ " : "○ ") + s.title))));

  if (card.notes.length !== lastNotesLen) {
    renderNotes($("notes"), card.notes, "client");
    lastNotesLen = card.notes.length;
  }

  live = isLive;
  if (!live) hangUp();
  $("overlay").textContent = live ? "Connecting to the live screen…" : "Not streaming right now ♡ When the artist shares their screen for your project, it will appear here on its own.";
}

$("noteForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = e.target.elements.note;
  if (input.value.trim()) sock.send({ t: "note", text: input.value });
  input.value = "";
});

// ---------- streaming (viewer side) ----------
async function onSignal(data) {
  if (!data) return;
  try {
    if (data.sdp?.type === "offer") {
      hangUp();
      pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      pc.onicecandidate = (e) => e.candidate && sock.send({ t: "signal", data: { candidate: e.candidate } });
      pc.ontrack = (e) => showVideo(e.streams[0] || new MediaStream([e.track]));
      pc.onconnectionstatechange = () => {
        if (pc && ["failed", "closed"].includes(pc.connectionState)) hangUp();
      };
      await pc.setRemoteDescription(data.sdp);
      // Ask the browser to keep latency minimal.
      for (const r of pc.getReceivers()) if ("playoutDelayHint" in r) r.playoutDelayHint = 0;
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

function showVideo(stream) {
  const v = $("video");
  v.srcObject = stream;
  v.classList.remove("hidden");
  $("overlay").classList.add("hidden");
  $("liveTag").classList.remove("hidden");
  $("controls").classList.remove("hidden");
  v.play().catch(() => {});
}

function hangUp() {
  if (pc) { pc.close(); pc = null; }
  const v = $("video");
  if (!v) return;
  if (document.pictureInPictureElement === v) document.exitPictureInPicture().catch(() => {});
  v.srcObject = null;
  v.classList.add("hidden");
  $("overlay").classList.remove("hidden");
  $("liveTag").classList.add("hidden");
  $("controls").classList.add("hidden");
}

$("pipBtn").addEventListener("click", () => {
  const v = $("video");
  if (document.pictureInPictureElement) document.exitPictureInPicture();
  else v.requestPictureInPicture?.().catch(() => {});
});
$("fsBtn").addEventListener("click", () => $("player").requestFullscreen?.());
