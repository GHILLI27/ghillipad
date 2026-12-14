// Mission progress: the rocket on the launch pad and the Missions checklist.
// Everything is stored in this browser only. Nothing here touches the chain.

export type CoreKey = "wallet" | "config" | "launch" | "buy" | "sell";
export type ManualKey = "postX" | "submit";
export type DoneKey = CoreKey | ManualKey | "graduate";

const KEY = "ghillipad:progress";
const REF_URL = "https://ammora.org/waitlist?ref=jlfk53";
const AMMORA_HANDLE = "@AmmoraHQ";

const CORE: Array<{ key: CoreKey; title: string; hint: string; tab: string }> = [
  { key: "wallet", title: "Connect your wallet", hint: "Use a test account, never your main one.", tab: "setup" },
  { key: "config", title: "Pick or create a Config", hint: "It sets the fees and the shape of the curve.", tab: "setup" },
  { key: "launch", title: "Launch a token", hint: "One transaction makes the token and its curve.", tab: "launch" },
  { key: "buy", title: "Buy on the curve", hint: "Your first buy moves the price up.", tab: "market" },
  { key: "sell", title: "Sell on the curve", hint: "Selling moves the price back down.", tab: "market" },
];

const NOTES = [
  "On the pad. Connect a wallet to begin.",
  "Engines warming up. Pick a Config next.",
  "Config locked in. Time to launch a token.",
  "Liftoff! Your token is live. Buy on the curve.",
  "Climbing. Sell once to test both sides.",
  "In orbit. Every core step is done.",
];
const MOON_NOTE = "Moon landing. Your token graduated.";

type Saved = Partial<Record<DoneKey, boolean>>;

function read(): Saved {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "{}") as Saved;
  } catch {
    return {};
  }
}

function write(s: Saved) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage can be blocked; progress then lasts until the page closes */
    memory = s;
  }
}

let memory: Saved | null = null;
const load = (): Saved => memory ?? read();

let goto: (tab: string) => void = () => undefined;
let siteUrl = "";

export function isDone(key: DoneKey): boolean {
  return Boolean(load()[key]);
}

export function markDone(key: DoneKey, value = true) {
  const s = load();
  if (Boolean(s[key]) === value) return;
  s[key] = value;
  write(s);
  render();
}

export function initProgress(options: { goto: (tab: string) => void; siteUrl: string }) {
  goto = options.goto;
  siteUrl = options.siteUrl;
  render();
}

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function render() {
  const s = load();
  const done = CORE.filter((c) => s[c.key]).length;
  const fraction = done / CORE.length;

  const rocket = document.getElementById("rocket");
  if (rocket) (rocket as unknown as SVGGElement).style.transform = `translateY(${(-92 * fraction).toFixed(1)}px)`;
  const flame = document.getElementById("flame");
  if (flame) (flame as unknown as SVGGElement).style.opacity = fraction > 0 ? "1" : "0";
  byId("scene-wrap")?.classList.toggle("landed", Boolean(s.graduate));

  const count = byId("mission-count");
  if (count) count.textContent = `${done}/${CORE.length}`;
  const note = byId("mission-note");
  if (note) note.textContent = s.graduate ? MOON_NOTE : NOTES[Math.min(done, NOTES.length - 1)];
  const fill = byId("mission-fill");
  if (fill) fill.style.width = `${(fraction * 100).toFixed(0)}%`;

  renderMissions(s);
}

function pill(kind: "done" | "todo" | "soon", text: string) {
  const p = document.createElement("span");
  p.className = `pill ${kind}`;
  p.textContent = text;
  return p;
}

function link(text: string, href: string, quiet = false) {
  const a = document.createElement("a");
  a.className = quiet ? "btn quiet small" : "btn small";
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = text;
  return a;
}

function row(title: string, hint: string, status: "done" | "todo" | "soon", extra: HTMLElement[] = [], onClick?: () => void) {
  const li = document.createElement("li");
  li.className = `mi ${status}`;
  const mark = document.createElement("span");
  mark.className = "mark";
  mark.textContent = status === "done" ? "✓" : status === "soon" ? "…" : "";
  const text = document.createElement("div");
  text.className = "mi-text";
  const b = document.createElement("b");
  b.textContent = title;
  const small = document.createElement("small");
  small.textContent = hint;
  text.append(b, small);
  const actions = document.createElement("div");
  actions.className = "mi-actions";
  actions.append(...extra);
  li.append(mark, text, actions);
  if (onClick) {
    li.classList.add("clickable");
    li.addEventListener("click", (ev) => {
      if ((ev.target as HTMLElement).closest("a,button,label,input")) return;
      onClick();
    });
  }
  return li;
}

function group(title: string) {
  const li = document.createElement("li");
  li.className = "mg";
  li.textContent = title;
  return li;
}

function manualBox(key: ManualKey, s: Saved) {
  const label = document.createElement("label");
  label.className = "tick";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = Boolean(s[key]);
  input.addEventListener("change", () => markDone(key, input.checked));
  label.append(input, document.createTextNode(" Done"));
  return label;
}

function renderMissions(s: Saved) {
  const list = byId("mission-list");
  if (!list) return;
  list.replaceChildren();

  list.append(group("Your launch"));
  for (const c of CORE) {
    list.append(row(c.title, c.hint, s[c.key] ? "done" : "todo", [pill(s[c.key] ? "done" : "todo", s[c.key] ? "Done" : "To do")], () => goto(c.tab)));
  }
  list.append(
    row("Graduate the curve", "Bonus. It needs the curve to fill up, which test Configs may not allow.", s.graduate ? "done" : "todo", [pill(s.graduate ? "done" : "todo", s.graduate ? "Done" : "Bonus")], () => goto("graduate")),
  );

  list.append(group("Ammora Builder mission"));
  const text = `Built a token launchpad on GIWA Sepolia with the ${AMMORA_HANDLE} SDK. Create a Config, launch a coin, trade the curve and graduate it, with every transaction previewed before you sign. Try it: ${siteUrl}`;
  list.append(
    row("Post it on X", "Share your launchpad and tag Ammora.", s.postX ? "done" : "todo", [link("Draft the post", `https://x.com/intent/post?text=${encodeURIComponent(text)}`), manualBox("postX", s)]),
    row("Submit your website link", "Send your live link on Ammora's builder page.", s.submit ? "done" : "todo", [link("Open submit page", `${REF_URL}#builder`), manualBox("submit", s)]),
  );

  list.append(group("More missions"));
  list.append(
    row("Connect your X account", "Show your X handle on your launches.", "soon", [pill("soon", "Coming soon")]),
    row("GenLayer partnership task", "Listed on Ammora's Season 2 page. It ends on Dec 15.", "todo", [link("Open the mission page", `${REF_URL}#mission`, true)]),
    row("Get test ETH on GIWA", "A few thousandths of an ETH pays for many transactions.", "todo", [link("Open the faucet", "https://faucet.giwa.io", true)]),
  );
}
