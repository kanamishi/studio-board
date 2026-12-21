// Login / sign-up page.
// Already logged in? Go straight to the studio.
const me = await fetch("/api/me");
if (me.ok) location.replace("/studio" + location.hash);

let mode = "login";
const form = document.getElementById("authForm");
const err = document.getElementById("err");
const setMode = (m) => {
  mode = m;
  for (const b of document.querySelectorAll("#modeSeg button")) b.classList.toggle("on", b.dataset.mode === m);
  for (const n of document.querySelectorAll(".signup-only")) n.classList.toggle("hidden", m !== "signup");
  form.password.autocomplete = m === "signup" ? "new-password" : "current-password";
  document.getElementById("submit").textContent = m === "signup" ? "Create my studio" : "Log in";
  err.classList.add("hidden");
};
document.getElementById("modeSeg").addEventListener("click", (e) => e.target.dataset.mode && setMode(e.target.dataset.mode));
if (new URLSearchParams(location.search).get("signup") !== null) setMode("signup");

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("submit");
  btn.disabled = true;
  err.classList.add("hidden");
  const body = { username: form.username.value, password: form.password.value };
  if (mode === "signup") body.displayName = form.displayName.value;
  try {
    const res = await fetch(mode === "signup" ? "/api/signup" : "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Something went wrong. Try again.");
    location.href = "/studio" + location.hash;
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove("hidden");
    btn.disabled = false;
  }
});
