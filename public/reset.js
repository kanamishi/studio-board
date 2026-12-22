// Opened from a one-time reset link: /reset#u=<username>&t=<token>
const params = new URLSearchParams(location.hash.slice(1));
const link = { username: params.get("u") || "", token: params.get("t") || "" };
const form = document.getElementById("resetForm");
const intro = document.getElementById("intro");
const err = document.getElementById("err");
const btn = document.getElementById("submit");

async function post(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Try again.");
}

const showError = (message) => {
  err.textContent = message;
  err.classList.remove("hidden");
};

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  err.classList.add("hidden");
  if (form.next.value !== form.again.value) return showError("The two passwords don't match.");
  btn.disabled = true;
  try {
    await post("/api/reset", { ...link, next: form.next.value });
    location.replace("/studio");
  } catch (e) {
    showError(e.message);
    btn.disabled = false;
  }
});

try {
  await post("/api/reset/check", link);
  form.username.value = link.username;
  intro.textContent = "Your boards, chats and client links stay as they are. Other devices will be logged out.";
  form.classList.remove("hidden");
} catch (e) {
  intro.textContent = e.message;
}
