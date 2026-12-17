import { h, notice } from "/ui.js";
import { VIEWS } from "/views.js";

const main = document.getElementById("main");
const nav = document.getElementById("nav");
const account = document.getElementById("account");

const MESSAGES = {
  dependency_unavailable: "The service that owns this data is unavailable. Check the overview, then try again.",
  audit_unavailable: "The audit log cannot be written, so nothing was done. Check the admin database.",
  version_conflict: "The driver changed since you opened this page. Reload and decide again.",
  not_refundable: "Only a captured payment can be refunded.",
  exceeds_captured: "The refunds together would be more than the captured amount.",
  payment_provider_unavailable: "Stripe cannot be reached, so nothing was changed.",
  user_not_found: "No account matches. Check the spelling, or search with the user id.",
};

class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function request(path, { method = "GET", body } = {}) {
  const token = await window.Clerk?.session?.getToken();
  const response = await fetch(path, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));
  if (response.ok) return json;
  const invalid = Object.entries(json.fieldErrors ?? {}).map(([name, errors]) => `${name}: ${errors.join(", ")}`);
  throw new ApiError(json.code, invalid.join(". ") || MESSAGES[json.code] || json.message || "The request failed. Try again.");
}

let operator = null;
let renderId = 0;
let refreshTimer;

const allowed = (view) => operator.permissions.includes(view.permission);

async function render(moveFocus = true) {
  const current = ++renderId;
  clearTimeout(refreshTimer);
  const [path, search] = location.hash.replace(/^#\/?/, "").split("?");
  const [name, ...params] = path.split("/");
  const view = VIEWS[name] && allowed(VIEWS[name]) ? VIEWS[name] : VIEWS.overview;
  for (const link of nav.children) {
    if (link.hash === `#/${view.name}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  main.setAttribute("aria-busy", "true");
  let content;
  try {
    content = await view.render({
      api: request,
      can: (permission) => operator.permissions.includes(permission),
      params,
      query: new URLSearchParams(search),
      reload: () => render(false),
    });
  } catch (error) {
    if (error.code === "unauthenticated") return start();
    content = notice(error.message);
  }
  if (current !== renderId) return;
  main.replaceChildren(content);
  main.removeAttribute("aria-busy");
  if (moveFocus) main.querySelector("h1")?.focus({ preventScroll: true });
  if (view.refreshMs) refreshTimer = setTimeout(refreshWhenVisible, view.refreshMs);
}

function refreshWhenVisible() {
  if (document.hidden) document.addEventListener("visibilitychange", () => render(false), { once: true });
  else void render(false);
}

function showFrame() {
  nav.replaceChildren(...Object.values(VIEWS).filter(allowed).map((view) => h("a", { href: `#/${view.name}` }, view.title)));
  account.replaceChildren(
    h("span", {}, operator.name, " ", h("span", { class: "muted" }, operator.role.toLowerCase())),
    h("button", { type: "button", onclick: () => window.Clerk.signOut() }, "Sign out"),
  );
  nav.hidden = account.hidden = false;
}

/** Everything outside the console itself: signing in, a missing second factor, no access. */
function showGate(title, ...content) {
  clearTimeout(refreshTimer);
  renderId++;
  operator = null;
  nav.hidden = account.hidden = true;
  main.removeAttribute("aria-busy");
  main.replaceChildren(h("div", { class: "gate" }, h("h1", {}, title), ...content));
}

function showSignIn() {
  const mount = h("div");
  showGate("Sign in to operations", mount);
  window.Clerk.mountSignIn(mount, { withSignUp: false });
}

function showRefused(error) {
  const signOut = h("button", { type: "button", onclick: () => window.Clerk.signOut() }, "Sign out");
  if (error.code === "mfa_required") {
    const add = h("button", { type: "button", class: "primary", onclick: () => window.Clerk.openUserProfile() }, "Add a second factor");
    showGate("A second factor is required", h("p", { class: "muted" }, "Add one to your account, then sign out and sign in with it."), add, signOut);
  } else {
    showGate("The console cannot be opened", h("p", { class: "muted" }, error.message), signOut);
  }
}

async function start() {
  if (!window.Clerk.session) return showSignIn();
  try {
    operator = await request("/api/session");
  } catch (error) {
    return showRefused(error);
  }
  showFrame();
  return render();
}

function loadClerk({ clerkOrigin, publishableKey }) {
  return new Promise((resolve, reject) => {
    document.head.append(
      h("script", {
        src: `${clerkOrigin}/npm/@clerk/clerk-js@5/dist/clerk.browser.js`,
        crossorigin: "anonymous",
        "data-clerk-publishable-key": publishableKey,
        onload: resolve,
        onerror: () => reject(new Error("The sign-in service cannot be reached. Check the connection and reload.")),
      }),
    );
  });
}

try {
  await loadClerk(await request("/api/config"));
  await window.Clerk.load();
  let sessionId = window.Clerk.session?.id;
  window.Clerk.addListener(({ session }) => {
    if (session?.id === sessionId) return;
    sessionId = session?.id;
    void start();
  });
  window.addEventListener("hashchange", () => operator && render());
  await start();
} catch (error) {
  main.replaceChildren(notice(error.message));
}
