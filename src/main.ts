import {
  AmmoraDataApiClient,
  AmmoraV4LaunchCurveClient,
  buildCreateAmmoraV4Launch,
  classifyAmmoraV4ExactInputFill,
  getAmmoraV4ConfigAtBlock,
  getAmmoraV4PredictedLaunchAtBlock,
  giwaSepoliaAutoRouteDeployment,
  parseAmmoraV4LaunchCreatedReceipt,
  parseAmmoraV4SwapReceipt,
  planCreateAmmoraV4Config,
} from "@ammora-protocol/sdk";
import { buildShape, renderChart, type Ghost, type Seg, type Shape, type TradeMark } from "./chart";
import { initProgress, markDone } from "./progress";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  http,
  parseAbiItem,
  isAddress,
  parseUnits,
  type Address,
  type Hex,
} from "viem";

// ---------- constants ----------
const CHAIN_ID = 91342;
const QUARANTINED_CONFIG_ID = 6n; // documented by Ammora: must not be used for new launches
const DATA_API = "https://ammora-giwa-sepolia-data.fly.dev";
const STORE_KEY = "giwa-launch-studio:launches";
const LAST_CONFIG_KEY = "ghillipad:last-config";
const WETH: Address = "0x4200000000000000000000000000000000000006";
const wethAbi = [
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
] as const;

const giwa = defineChain({
  id: CHAIN_ID,
  name: "GIWA Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://sepolia-rpc.giwa.io"] } },
  blockExplorers: { default: { name: "GIWA Explorer", url: "https://sepolia-explorer.giwa.io" } },
});

const core = giwaSepoliaAutoRouteDeployment.contracts.launch;
const coreAddresses = {
  configRegistry: core.configRegistry as Address,
  launchFactory: core.factory as Address,
  graduationAdapter: core.graduationAdapter as Address,
  feePolicy: core.feePolicy as Address,
};

// The SDK's PublicClient type is strict about the viem version; the runtime object is the same.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const publicClient: any = createPublicClient({ chain: giwa, transport: http() });

// ---------- tiny helpers ----------
const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};
const val = (id: string) => $<HTMLInputElement>(id).value.trim();
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const explorerTx = (h: string) => `https://sepolia-explorer.giwa.io/tx/${h}`;
const explorerAddr = (a: string) => `https://sepolia-explorer.giwa.io/address/${a}`;

let toastTimer: number | undefined;
function toast(message: string, kind: "ok" | "bad" | "warn" | "" = "") {
  const el = $("toast");
  el.textContent = message;
  el.className = `toast ${kind}`.trim();
  el.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.hidden = true;
  }, kind === "bad" ? 9000 : 4500);
}

function log(message: string, kind: "ok" | "bad" | "warn" | "" = "") {
  const row = document.createElement("div");
  if (kind) row.className = kind;
  row.textContent = `${new Date().toLocaleTimeString()}  ${message}`;
  $("log").prepend(row);
  toast(message, kind);
}

function logLink(prefix: string, text: string, href: string) {
  const row = document.createElement("div");
  row.className = "ok";
  row.append(`${new Date().toLocaleTimeString()}  ${prefix} `);
  const a = document.createElement("a");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = text;
  row.append(a);
  $("log").prepend(row);
  toast(`${prefix} ${text}`, "ok");
}

function errText(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string };
  return err.shortMessage || err.message || String(e);
}

function setKV(id: string, rows: Array<[string, string]>) {
  const box = $(id);
  box.replaceChildren();
  for (const [k, v] of rows) {
    const row = document.createElement("div");
    const a = document.createElement("span");
    const b = document.createElement("span");
    a.textContent = k;
    b.textContent = v;
    row.append(a, b);
    box.append(row);
  }
}

function needAddress(value: string, label: string): Address {
  if (!isAddress(value)) throw new Error(`${label} is not a valid address`);
  return getAddress(value);
}

function parseConfigId(id: string): bigint {
  if (!/^\d+$/.test(id)) throw new Error("Config ID must be a whole number");
  return BigInt(id);
}

function assertNotQuarantined(configId: bigint) {
  if (configId === QUARANTINED_CONFIG_ID) {
    throw new Error("Config #6 is quarantined by Ammora (it can fail graduation). Pick another Config.");
  }
}

// ---------- wallet ----------
type Eip1193 = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
};
let account: Address | null = null;

function provider(): Eip1193 {
  const p = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  if (!p) throw new Error("No wallet found. Install MetaMask or another browser wallet.");
  return p;
}

function walletClient() {
  return createWalletClient({ chain: giwa, transport: custom(provider()) });
}

async function connect() {
  const accounts = (await provider().request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts.length) throw new Error("Wallet returned no account");
  account = getAddress(accounts[0]);
  try {
    const chain = Number.parseInt((await provider().request({ method: "eth_chainId" })) as string, 16);
    if (chain !== CHAIN_ID) await switchChain();
  } catch {
    /* the person can press the switch button */
  }
  await refreshWalletStatus();
  markDone("wallet");
  void updateHoldings();
  log(`Connected ${short(account)}`, "ok");
}

async function switchChain() {
  const hexId = `0x${CHAIN_ID.toString(16)}`;
  try {
    await provider().request({ method: "wallet_switchEthereumChain", params: [{ chainId: hexId }] });
  } catch (e) {
    const code = (e as { code?: number }).code;
    if (code === 4902 || code === -32603) {
      await provider().request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: hexId,
            chainName: "GIWA Sepolia",
            nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
            rpcUrls: ["https://sepolia-rpc.giwa.io"],
            blockExplorerUrls: ["https://sepolia-explorer.giwa.io"],
          },
        ],
      });
    } else {
      throw e;
    }
  }
  await refreshWalletStatus();
}

async function refreshWalletStatus() {
  const status = $("wallet-status");
  if (!account) {
    status.className = "";
    status.textContent = "Not connected.";
    return;
  }
  const chain = Number.parseInt((await provider().request({ method: "eth_chainId" })) as string, 16);
  const balance = (await publicClient.getBalance({ address: account })) as bigint;
  const onRight = chain === CHAIN_ID;
  status.className = onRight ? "ok" : "warn";
  status.textContent = onRight
    ? `Connected ${short(account)} · balance ${Number(formatEther(balance)).toFixed(5)} ETH`
    : `Connected ${short(account)} but on chain ${chain}. Press "Switch to GIWA Sepolia".`;
}

function requireAccount(): Address {
  if (!account) throw new Error("Connect your wallet first");
  return account;
}

async function requireRightChain() {
  const chain = Number.parseInt((await provider().request({ method: "eth_chainId" })) as string, 16);
  if (chain !== CHAIN_ID) throw new Error("Wallet is not on GIWA Sepolia (91342). Press the switch button.");
}

// ---------- preview + send ----------
type Tx = { to: Address; data: Hex; value?: bigint };
type Approval = { token: Address; spender: Address; amount: bigint; resetToZero?: boolean };
type PendingPlan = {
  title: string;
  tx: Tx;
  approvals: Approval[];
  rows: Array<[string, string]>;
  onMined?: (hash: Hex) => Promise<void>;
};
let pending: PendingPlan | null = null;

function tokenLabel(token: string): string {
  if (token.toLowerCase() === WETH.toLowerCase()) return `WETH (${token})`;
  if (view && token.toLowerCase() === view.baseToken.toLowerCase()) return `${view.symbol} (${token})`;
  return token;
}

async function showPreview(plan: PendingPlan) {
  const from = requireAccount();
  let gasText = "could not estimate (the transaction may fail)";
  if (plan.approvals.length > 0) {
    gasText = "checked right before sending, after the approval step";
  } else {
    try {
      const gas = (await publicClient.estimateGas({
        account: from,
        to: plan.tx.to,
        data: plan.tx.data,
        value: plan.tx.value ?? 0n,
      })) as bigint;
      gasText = `${gas.toString()} gas`;
    } catch (e) {
      gasText = `estimate failed: ${errText(e).slice(0, 140)}`;
    }
  }
  pending = plan;
  resetPreviewView();
  $("preview").hidden = false;
  $("pv-title").textContent = plan.title;
  const rows: Array<[string, string]> = [
    ["To", plan.tx.to],
    ["Value", `${formatEther(plan.tx.value ?? 0n)} ETH`],
    ["Gas", gasText],
    ...plan.rows,
  ];
  for (const a of plan.approvals) {
    if (a.token.toLowerCase() === WETH.toLowerCase()) {
      rows.push(["Wrap first", "If your WETH is too low, the missing amount of ETH is wrapped into WETH (1 ETH = 1 WETH)"]);
    }
    rows.push(["Approval first", `${a.amount.toString()} raw units of ${tokenLabel(a.token)} to ${a.spender} (exact amount, not unlimited)`]);
  }
  setKV("pv-body", rows);
  $("pv-data").textContent = plan.tx.data;
}

// progress box shown while a transaction runs
type StepHandle = { ok: (note?: string) => void; bad: (note: string) => void };

function openRunView() {
  $("pv-body").hidden = true;
  $("pv-lead").hidden = true;
  $("pv-more").hidden = true;
  $("pv-actions").hidden = true;
  $("pv-run").hidden = false;
  $("pv-steps").replaceChildren();
  $("pv-result").hidden = true;
  $("pv-close").hidden = true;
  $("pv-title").textContent = pending ? pending.title : "Working…";
}

function resetPreviewView() {
  $("pv-body").hidden = false;
  $("pv-lead").hidden = false;
  $("pv-more").hidden = false;
  $("pv-actions").hidden = false;
  $("pv-run").hidden = true;
}

function addStep(text: string): StepHandle {
  const li = document.createElement("li");
  li.className = "run";
  const st = document.createElement("span");
  st.className = "st";
  const box = document.createElement("span");
  const label = document.createElement("span");
  label.textContent = text;
  const note = document.createElement("small");
  box.append(label, note);
  li.append(st, box);
  $("pv-steps").append(li);
  const finish = (cls: "ok" | "bad", mark: string, n?: string) => {
    li.className = cls;
    st.textContent = mark;
    if (n) note.textContent = n;
  };
  return { ok: (n) => finish("ok", "✓", n), bad: (n) => finish("bad", "!", n) };
}

function showResult(kind: "ok" | "bad", text: string, hash?: Hex) {
  const r = $("pv-result");
  r.className = `result ${kind}`;
  r.hidden = false;
  r.textContent = text;
  if (hash) {
    r.append(" ");
    const a = document.createElement("a");
    a.href = explorerTx(hash);
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = "View on explorer";
    r.append(a);
  }
  $("pv-close").hidden = false;
}

async function confirmPending() {
  if (!pending) return;
  const plan = pending;
  let step: StepHandle | null = null;
  const confirmBtn = $<HTMLButtonElement>("pv-confirm");
  confirmBtn.disabled = true;
  try {
    const from = requireAccount();
    await requireRightChain();
    const wc = walletClient();
    openRunView();
    for (const a of plan.approvals) {
      if (a.token.toLowerCase() === WETH.toLowerCase()) {
        const bal = (await publicClient.readContract({ address: WETH, abi: erc20Abi, functionName: "balanceOf", args: [from] })) as bigint;
        if (bal < a.amount) {
          const missing = a.amount - bal;
          const nativeBal = (await publicClient.getBalance({ address: from })) as bigint;
          if (nativeBal <= missing) throw new Error("Not enough ETH to wrap into WETH for this trade");
          step = addStep(`Wrap ${formatEther(missing)} ETH into WETH. Confirm in your wallet.`);
          const wrapHash = await wc.sendTransaction({
            account: from,
            to: WETH,
            data: encodeFunctionData({ abi: wethAbi, functionName: "deposit" }),
            value: missing,
          });
          await publicClient.waitForTransactionReceipt({ hash: wrapHash });
          step.ok(short(wrapHash));
          step = null;
          logLink("Wrapped to WETH:", short(wrapHash), explorerTx(wrapHash));
        }
      }
      const current = (await publicClient.readContract({
        address: a.token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [from, a.spender],
      })) as bigint;
      if (current >= a.amount) continue;
      if (a.resetToZero && current > 0n) {
        step = addStep("Reset the old approval. Confirm in your wallet.");
        const resetHash = await wc.sendTransaction({
          account: from,
          to: a.token,
          data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [a.spender, 0n] }),
        });
        await publicClient.waitForTransactionReceipt({ hash: resetHash });
        step.ok(short(resetHash));
        step = null;
      }
      step = addStep("Approve the exact amount. Confirm in your wallet.");
      const approveHash = await wc.sendTransaction({
        account: from,
        to: a.token,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [a.spender, a.amount] }),
      });
      await publicClient.waitForTransactionReceipt({ hash: approveHash });
      step.ok(short(approveHash));
      step = null;
      logLink("Approval confirmed:", short(approveHash), explorerTx(approveHash));
    }
    step = addStep("Checking the transaction before sending");
    try {
      await publicClient.estimateGas({ account: from, to: plan.tx.to, data: plan.tx.data, value: plan.tx.value ?? 0n });
    } catch (e) {
      throw new Error(`Checked before sending and it would fail, so nothing was sent: ${errText(e).slice(0, 260)}`);
    }
    step.ok();
    step = addStep(`${plan.title}. Confirm in your wallet.`);
    const hash = await wc.sendTransaction({
      account: from,
      to: plan.tx.to,
      data: plan.tx.data,
      value: plan.tx.value ?? 0n,
    });
    step.ok(short(hash));
    step = addStep("Waiting for the network to confirm");
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error("Transaction reverted on-chain");
    step.ok();
    step = null;
    logLink(`${plan.title} confirmed:`, short(hash), explorerTx(hash));
    if (plan.onMined) {
      step = addStep("Updating your chart and progress");
      await plan.onMined(hash);
      step.ok();
      step = null;
    }
    pending = null;
    showResult("ok", "Success! ", hash);
    await refreshWalletStatus();
  } catch (e) {
    const msg = errText(e);
    step?.bad("");
    log(msg, "bad");
    if (!$("pv-run").hidden) showResult("bad", msg);
  } finally {
    confirmBtn.disabled = false;
  }
}

// ---------- tabs ----------
type TabName = "setup" | "launch" | "market" | "graduate" | "missions";

function showTab(name: string) {
  for (const t of document.querySelectorAll<HTMLButtonElement>(".folder")) {
    const active = t.dataset.tab === name;
    t.classList.toggle("on", active);
    t.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll<HTMLElement>(".panel")) {
    panel.hidden = panel.dataset.panel !== name;
  }
}
for (const t of document.querySelectorAll<HTMLButtonElement>(".folder")) {
  t.addEventListener("click", () => showTab(t.dataset.tab as TabName));
}

// ---------- local stores ----------
type StoredLaunch = { token: Address; curve: Address; name: string; symbol: string; configId: string };
type StoredTrade = { curve: string; side: "buy" | "sell"; sqrt: string; paid: string; got: string; paidSym: string; gotSym: string; tx: string };
const TRADES_KEY = "ghillipad:trades";

function loadLaunches(): StoredLaunch[] {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) || "[]") as StoredLaunch[];
  } catch {
    return [];
  }
}
function saveLaunch(l: StoredLaunch) {
  try {
    const all = loadLaunches().filter((x) => x.curve.toLowerCase() !== l.curve.toLowerCase());
    all.unshift(l);
    localStorage.setItem(STORE_KEY, JSON.stringify(all.slice(0, 30)));
  } catch {
    /* storage can be blocked; the launch is still on-chain */
  }
}
function loadTrades(): StoredTrade[] {
  try {
    return JSON.parse(localStorage.getItem(TRADES_KEY) || "[]") as StoredTrade[];
  } catch {
    return [];
  }
}
function saveTrade(t: StoredTrade) {
  try {
    const all = loadTrades();
    all.push(t);
    localStorage.setItem(TRADES_KEY, JSON.stringify(all.slice(-200)));
  } catch {
    /* storage can be blocked */
  }
}
function tradesFor(curve: string): StoredTrade[] {
  return loadTrades().filter((t) => t.curve.toLowerCase() === curve.toLowerCase());
}

// ---------- coins list ----------
let selectedCurve = "";
const AVATAR_COLORS = ["#ffc400", "#10b27f", "#ff7a1a", "#e0268c", "#8fa8ff"];

function useCurve(curve: string) {
  $<HTMLInputElement>("t-curve").value = curve;
  $<HTMLInputElement>("g-curve").value = curve;
  selectedCurve = curve.toLowerCase();
  for (const chip of document.querySelectorAll<HTMLElement>(".chip")) {
    chip.classList.toggle("on", chip.dataset.curve === selectedCurve);
  }
  showTab("market");
  void loadMarket().catch((e) => log(errText(e), "bad"));
  void gradCheck().catch(() => undefined);
}

type CoinRow = { label: string; curve: string; image?: string; mine?: boolean; token?: Address; unnamed?: boolean };
const launchEvent = parseAbiItem(
  "event LaunchCreated(address indexed token, address indexed curve, address indexed creator, uint256 configId, bytes32 configHash, uint16 protocolVersion, string metadataURI)",
);

function readMeta(uri: string): { name?: string; symbol?: string; image?: string } {
  try {
    const prefix = "data:application/json;base64,";
    if (!uri.startsWith(prefix)) return {};
    const bin = atob(uri.slice(prefix.length));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const j = JSON.parse(new TextDecoder().decode(bytes)) as { name?: unknown; symbol?: unknown; image?: unknown };
    const image = typeof j.image === "string" && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(j.image) ? j.image : undefined;
    return { name: typeof j.name === "string" ? j.name.slice(0, 40) : undefined, symbol: typeof j.symbol === "string" ? j.symbol.slice(0, 16) : undefined, image };
  } catch {
    return {};
  }
}

// Reads every launch from the factory's on-chain LaunchCreated events, newest first.
async function chainLaunches(limit: number): Promise<{ rows: CoinRow[]; searchedBlocks: bigint; note: string }> {
  const head = (await publicClient.getBlockNumber()) as bigint;
  const rows: CoinRow[] = [];
  let to = head;
  let size = 200000n;
  let requests = 0;
  let note = "";
  while (to >= 0n && rows.length < limit && requests < 60) {
    const from = to - size + 1n > 0n ? to - size + 1n : 0n;
    requests++;
    try {
      const logs = (await publicClient.getLogs({ address: coreAddresses.launchFactory, event: launchEvent, fromBlock: from, toBlock: to })) as Array<{ args: { token: Address; curve: Address; metadataURI: string } }>;
      for (const l of logs.slice().reverse()) {
        const meta = readMeta(l.args.metadataURI ?? "");
        rows.push({ label: meta.symbol || meta.name || short(l.args.token), curve: l.args.curve, image: meta.image, token: l.args.token, unnamed: !(meta.symbol || meta.name) });
      }
      if (from === 0n) break;
      to = from - 1n;
    } catch {
      if (size <= 2000n) {
        note = "The network refused to list older launches.";
        break;
      }
      size = size / 4n;
    }
  }
  return { rows, searchedBlocks: head - to, note };
}

const swapEvent = parseAbiItem(
  "event Swap(address indexed trader, bool indexed baseForQuote, bool exactInput, uint256 amountIn, uint256 amountOut, uint256 fee, uint256 amountLeft, uint128 nextSqrtPrice, address recipient)",
);

// Counts recent swaps per curve, so the busiest coins can be shown as trending.
async function recentSwapCounts(curves: Address[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (!curves.length) return counts;
  const head = (await publicClient.getBlockNumber()) as bigint;
  let span = 50000n;
  for (let tries = 0; tries < 5; tries++) {
    const from = head > span ? head - span : 0n;
    try {
      const logs = (await publicClient.getLogs({ address: curves, event: swapEvent, fromBlock: from, toBlock: head })) as Array<{ address: string }>;
      for (const l of logs) counts.set(l.address.toLowerCase(), (counts.get(l.address.toLowerCase()) ?? 0) + 1);
      return counts;
    } catch {
      span = span / 4n;
    }
  }
  return counts;
}

function renderTrending(items: CoinRow[], counts: Map<string, number>) {
  const wrap = $("trending");
  const box = $("trend-list");
  box.replaceChildren();
  const ranked = items
    .map((it) => ({ it, n: counts.get(it.curve.toLowerCase()) ?? 0 }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, 5);
  wrap.hidden = ranked.length === 0;
  ranked.forEach(({ it, n }, i) => {
    box.append(coinChip(it, `#${i + 1} · ${n} trade${n === 1 ? "" : "s"}`));
  });
}

function coinChip(it: CoinRow, subtitle: string): HTMLButtonElement {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "chip" + (it.curve.toLowerCase() === selectedCurve ? " on" : "");
  chip.dataset.curve = it.curve.toLowerCase();
  let avatar: HTMLElement;
  if (it.image) {
    const img = document.createElement("img");
    img.className = "avatar";
    img.src = it.image;
    img.alt = "";
    avatar = img;
  } else {
    avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.textContent = (it.label.trim()[0] || "?").toUpperCase();
    avatar.style.background = AVATAR_COLORS[(it.label.charCodeAt(0) || 0) % AVATAR_COLORS.length];
  }
  const text = document.createElement("span");
  const b = document.createElement("b");
  b.textContent = it.label;
  const small = document.createElement("small");
  small.textContent = subtitle;
  text.append(b, small);
  chip.append(avatar, text);
  chip.addEventListener("click", () => useCurve(it.curve));
  return chip;
}

async function renderLaunches() {
  const box = $("launch-list");
  if (!box.children.length) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "Loading coins from the network…";
    box.append(p);
  }
  const seen = new Set<string>();
  const items: CoinRow[] = [];
  for (const l of loadLaunches()) {
    seen.add(l.curve.toLowerCase());
    items.push({ label: l.symbol || l.name, curve: l.curve, mine: true });
  }
  let note = "";
  try {
    const found = await chainLaunches(40);
    for (const r of found.rows) {
      if (seen.has(r.curve.toLowerCase())) {
        const mine = items.find((x) => x.curve.toLowerCase() === r.curve.toLowerCase());
        if (mine && r.image) mine.image = r.image;
        continue;
      }
      seen.add(r.curve.toLowerCase());
      items.push(r);
    }
    note = found.note;
  } catch {
    note = "Could not read the public list right now. Showing coins launched from this browser.";
  }
  await Promise.allSettled(
    items.filter((x) => x.unnamed && x.token).map(async (x) => {
      x.label = String(await publicClient.readContract({ address: x.token, abi: erc20Abi, functionName: "symbol" })).slice(0, 16);
    }),
  );
  box.replaceChildren();
  for (const it of items) {
    box.append(coinChip(it, it.mine ? `${short(it.curve)} · yours` : short(it.curve)));
  }
  if (!items.length) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "No coins found yet. Launch one in the Launch tab and it shows up here for everyone.";
    box.append(p);
  }
  try {
    renderTrending(items, await recentSwapCounts(items.map((x) => x.curve as Address)));
  } catch {
    $("trending").hidden = true;
  }
  if (note) log(note, "warn");
}

// ---------- deployment view ----------
function renderDeployment() {
  setKV("deploy-list", [
    ["Launch factory", coreAddresses.launchFactory],
    ["Config registry", coreAddresses.configRegistry],
    ["Fee policy", coreAddresses.feePolicy],
    ["Graduation adapter", coreAddresses.graduationAdapter],
    ["SDK slot", giwaSepoliaAutoRouteDeployment.slot],
  ]);
}

// ---------- config ----------
function describeConfig(snap: Awaited<ReturnType<typeof getAmmoraV4ConfigAtBlock>>): Array<[string, string]> {
  const c = snap.config;
  return [
    ["Enabled", snap.enabled ? "yes" : "no"],
    ["Owner", snap.identity.owner],
    ["Quote token", c.quoteToken],
    ["Pool creation fee", `${formatEther(c.poolCreationFee)} ETH`],
    ["Total supply (raw)", c.totalSupply.toString()],
    ["Token decimals", String(c.tokenDecimals)],
    ["Trading fee", `${c.cliffFeeBps} bps (${(c.cliffFeeBps / 100).toFixed(2)}%)`],
    ["Creator share of fees (bps)", String(c.creatorShareOfNonProtocolBps)],
    ["Partner recipient", c.partnerRecipient],
    ["Leftover receiver", c.leftoverReceiver],
    ["Migration quote threshold", c.migrationQuoteThreshold.toString()],
    ["Migration base threshold", c.migrationBaseThreshold.toString()],
    ["Curve segments", String(snap.segments.length)],
  ];
}

async function readConfig() {
  const id = parseConfigId(val("cfg-id"));
  const head = (await publicClient.getBlockNumber()) as bigint;
  const snap = await getAmmoraV4ConfigAtBlock(publicClient, coreAddresses.configRegistry, id, head);
  setKV("cfg-view", describeConfig(snap));
  if (id === QUARANTINED_CONFIG_ID) log("Config #6 is quarantined. Do not launch on it.", "warn");
  else if (snap.config.migrationBaseThreshold !== 0n) log(`Config #${id} has a non-zero base migration threshold. Graduation may be unreliable.`, "warn");
  else {
    log(`Read Config #${id}`, "ok");
    markDone("config");
  }
  $<HTMLInputElement>("l-cfg").value = id.toString();
}

async function planConfig() {
  const from = requireAccount();
  const tplId = parseConfigId(val("tpl-id"));
  assertNotQuarantined(tplId);
  const head = (await publicClient.getBlockNumber()) as bigint;
  const tpl = await getAmmoraV4ConfigAtBlock(publicClient, coreAddresses.configRegistry, tplId, head);
  if (tpl.config.migrationBaseThreshold !== 0n) {
    log(`Template #${tplId} has a non-zero base migration threshold. Pick a template whose threshold is 0.`, "bad");
    return;
  }
  const preset = val("fee-preset");
  const feeBps = preset === "custom" ? Number(val("fee-custom")) : Number(preset);
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10000) throw new Error("Fee must be a whole number of bps between 0 and 10000");
  const share = Number(val("creator-share"));
  if (!Number.isInteger(share) || share < 0 || share > 10000) throw new Error("Creator share must be between 0 and 10000 bps");
  const owner = val("own-owner") ? needAddress(val("own-owner"), "Config owner") : from;
  if (owner.toLowerCase() !== from.toLowerCase()) throw new Error("The Config owner must be the connected wallet, because it is the direct caller.");
  const partner = val("own-partner") ? needAddress(val("own-partner"), "Partner recipient") : from;
  const leftover = val("own-leftover") ? needAddress(val("own-leftover"), "Leftover receiver") : from;

  const config = { ...tpl.config, partnerRecipient: partner, leftoverReceiver: leftover, cliffFeeBps: feeBps, creatorShareOfNonProtocolBps: share };
  const hint = $("fee-hint");
  let plan: Awaited<ReturnType<typeof planCreateAmmoraV4Config>>;
  try {
    plan = await planCreateAmmoraV4Config(publicClient, coreAddresses.configRegistry, config, tpl.segments, owner, from);
    hint.hidden = true;
  } catch (e) {
    hint.textContent = `The registry did not accept a ${feeBps} bps fee (${(feeBps / 100).toFixed(2)}%). Try the 1%, 1.5% or 2% presets, or read a Config that already exists and copy its fee.`;
    hint.hidden = false;
    throw e;
  }
  await showPreview({
    title: "Create Config",
    tx: plan.transaction as Tx,
    approvals: [],
    rows: [
      ["Template", `#${tplId}`],
      ["Expected new Config ID", plan.expectedConfigId.toString()],
      ["Trading fee", `${feeBps} bps (${(feeBps / 100).toFixed(2)}%)`],
      ["Partner recipient", partner],
      ["Leftover receiver", leftover],
    ],
    onMined: async () => {
      $<HTMLInputElement>("cfg-id").value = plan.expectedConfigId.toString();
      $<HTMLInputElement>("l-cfg").value = plan.expectedConfigId.toString();
      try {
        localStorage.setItem(LAST_CONFIG_KEY, plan.expectedConfigId.toString());
      } catch {
        /* storage can be blocked */
      }
      markDone("config");
      log(`Config created. It should be Config #${plan.expectedConfigId}. Use Read Config to double-check.`, "ok");
      showTab("launch");
    },
  });
}

// ---------- launch ----------
// ---------- coin logo (shrunk in the browser, stored inside the metadata itself) ----------
// Ammora allows at most 2048 UTF-8 bytes for the metadata link, so the picture has to be tiny.
const MAX_META_BYTES = 2000;
let logoBitmap: ImageBitmap | null = null;

function b64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function drawSquare(bmp: ImageBitmap, size: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not read this image");
  const side = Math.min(bmp.width, bmp.height);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  return canvas;
}

function metadataFor(name: string, symbol: string): string {
  if (!logoBitmap) throw new Error("Pick a logo first");
  const sizes = [64, 56, 48, 40, 32, 28, 24, 20, 16];
  const qualities = [0.7, 0.5, 0.3, 0.15];
  for (const size of sizes) {
    const canvas = drawSquare(logoBitmap, size);
    for (const type of ["image/webp", "image/jpeg"]) {
      for (const q of qualities) {
        const img = canvas.toDataURL(type, q);
        if (!img.startsWith(`data:${type}`)) continue; // the browser does not support this type
        const uri = `data:application/json;base64,${b64Utf8(JSON.stringify({ name, symbol, image: img }))}`;
        if (new TextEncoder().encode(uri).length <= MAX_META_BYTES) return uri;
      }
    }
  }
  throw new Error("This logo cannot be made small enough for the 2048-byte limit. Use a simpler picture, or use a metadata link instead.");
}

$<HTMLInputElement>("l-logo").addEventListener("change", async (ev) => {
  const input = ev.currentTarget as HTMLInputElement;
  const box = $("logo-preview");
  logoBitmap = null;
  box.replaceChildren();
  const file = input.files?.[0];
  if (!file) {
    box.hidden = true;
    return;
  }
  try {
    logoBitmap = await createImageBitmap(file);
    const img = document.createElement("img");
    img.src = drawSquare(logoBitmap, 64).toDataURL("image/png");
    img.alt = "Logo preview";
    const t = document.createElement("span");
    const demo = metadataFor("Name", "SYM");
    t.textContent = `Logo ready. It will be saved as a tiny picture (about ${Math.round(demo.length / 102.4) / 10} KB of the 2 KB limit).`;
    box.append(img, t);
    box.hidden = false;
  } catch (e) {
    logoBitmap = null;
    box.hidden = true;
    log(errText(e), "bad");
  }
});

async function launchInputs() {
  const name = val("l-name");
  const symbol = val("l-symbol").toUpperCase();
  if (!name || !symbol) throw new Error("Enter a token name and symbol");
  if (!/^[A-Za-z0-9]{2,12}$/.test(symbol)) throw new Error("The symbol should be 2 to 12 letters or numbers, with no spaces");
  const metadataURI = logoBitmap ? metadataFor(name, symbol) : val("l-meta");
  if (!metadataURI) throw new Error("Pick a logo, or enter a metadata link (ipfs:// or https://)");
  const configId = parseConfigId(val("l-cfg"));
  assertNotQuarantined(configId);
  const head = (await publicClient.getBlockNumber()) as bigint;
  const snap = await getAmmoraV4ConfigAtBlock(publicClient, coreAddresses.configRegistry, configId, head);
  if (!snap.enabled) throw new Error(`Config #${configId} is not enabled`);
  if (snap.config.migrationBaseThreshold !== 0n) {
    throw new Error(`Config #${configId} has a non-zero base migration threshold, so graduation may fail. Pick another Config.`);
  }
  return { name, symbol, metadataURI, configId, snap, head };
}

async function predict() {
  const from = requireAccount();
  const i = await launchInputs();
  const p = await getAmmoraV4PredictedLaunchAtBlock(publicClient, coreAddresses.launchFactory, from, i.configId, i.metadataURI, i.head);
  setKV("predict-view", [
    ["Predicted token", p.token],
    ["Predicted curve", p.curve],
    ["As of block", p.asOfBlock.toString()],
  ]);
  log("Prediction depends on your wallet nonce. The confirmed receipt is the final answer.");
}

async function planLaunch() {
  const from = requireAccount();
  const i = await launchInputs();
  const fee = i.snap.config.poolCreationFee;
  const decimals = i.snap.config.tokenDecimals;
  const bps = i.snap.config.cliffFeeBps;
  const built = buildCreateAmmoraV4Launch(
    { name: i.name, symbol: i.symbol, metadataURI: i.metadataURI, creatorMetadataURI: i.metadataURI, tokenDecimals: decimals },
    i.configId,
    fee,
  );
  const p = await getAmmoraV4PredictedLaunchAtBlock(publicClient, coreAddresses.launchFactory, from, i.configId, i.metadataURI, i.head);
  await showPreview({
    title: `Launch ${i.symbol}`,
    tx: { to: coreAddresses.launchFactory, data: built.data, value: built.value },
    approvals: [],
    rows: [
      ["Name / symbol", `${i.name} / ${i.symbol}`],
      ["Config", `#${i.configId}`],
      ["Trading fee on this Config", `${bps} bps (${(bps / 100).toFixed(2)}%)`],
      ["Pool creation fee (sent as value)", `${formatEther(fee)} ETH`],
      ["Predicted token", p.token],
      ["Predicted curve", p.curve],
    ],
    onMined: async (hash) => {
      const receipt = await publicClient.getTransactionReceipt({ hash });
      const parsed = parseAmmoraV4LaunchCreatedReceipt(receipt, coreAddresses.launchFactory);
      saveLaunch({ token: parsed.token, curve: parsed.curve, name: i.name, symbol: i.symbol, configId: i.configId.toString() });
      markDone("launch");
      log(`Launched ${i.symbol}. Token ${parsed.token}, curve ${parsed.curve}`, "ok");
      await renderLaunches();
      useCurve(parsed.curve);
    },
  });
}

// ---------- find a coin by its contract address ----------
const curveForTokenAbi = [
  { type: "function", name: "curveForToken", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "address" }] },
] as const;
const ZERO = "0x0000000000000000000000000000000000000000";

async function resolveCoin(text: string): Promise<Address> {
  const input = text.trim();
  if (!isAddress(input)) throw new Error("That is not a contract address. It should start with 0x and be 42 characters long.");
  const addr = getAddress(input);
  try {
    const curve = (await publicClient.readContract({ address: coreAddresses.launchFactory, abi: curveForTokenAbi, functionName: "curveForToken", args: [addr] })) as string;
    if (curve && curve.toLowerCase() !== ZERO) return getAddress(curve);
  } catch {
    /* not a token address, try it as a curve address */
  }
  try {
    const { client } = curveClient(addr);
    await client.getState();
    return addr;
  } catch {
    throw new Error("No GhilliPad coin found for that address on GIWA Sepolia. Check the address and try again.");
  }
}

async function findCoin(text: string) {
  const curve = await resolveCoin(text);
  $<HTMLInputElement>("find-addr").value = "";
  useCurve(curve);
  await loadMarket();
  log(view ? `Found ${view.symbol}. Token ${view.baseToken}` : `Found coin, curve ${short(curve)}`, "ok");
}

// ---------- market ----------
function curveClient(curveText: string) {
  const curve = needAddress(curveText, "Curve address");
  return { curve, client: new AmmoraV4LaunchCurveClient(publicClient, curve, { launchFactory: coreAddresses.launchFactory, feePolicy: coreAddresses.feePolicy }) };
}

async function tokenDecimals(token: Address): Promise<number> {
  try {
    return Number(await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }));
  } catch {
    return 18;
  }
}

type MarketView = { curve: Address; symbol: string; baseToken: Address; baseDecimals: number; shape: Shape | null; sqrt: bigint };
let view: MarketView | null = null;
let ghost: Ghost | undefined;

function tradeMarks(curve: string): TradeMark[] {
  return tradesFor(curve).map((t) => ({ side: t.side, sqrt: BigInt(t.sqrt) }));
}

function drawMarket() {
  const svg = $("chart") as unknown as SVGSVGElement;
  if (!view) {
    renderChart(svg, null, {});
    return;
  }
  renderChart(svg, view.shape, { current: view.sqrt, ghost, trades: tradeMarks(view.curve) });
}

function renderHistory() {
  const ul = $("trade-history");
  ul.replaceChildren();
  const list = view ? tradesFor(view.curve).slice().reverse() : [];
  if (!list.length) {
    const li = document.createElement("li");
    li.className = "history-empty";
    li.textContent = view ? "No trades yet on this coin. Buy some to see it on the chart." : "Pick a coin to see your trades.";
    ul.append(li);
    return;
  }
  for (const t of list) {
    const li = document.createElement("li");
    const left = document.createElement("span");
    left.className = t.side === "buy" ? "b" : "s";
    left.textContent = `${t.side === "buy" ? "▲ Bought" : "▼ Sold"} ${t.got} ${t.gotSym} for ${t.paid} ${t.paidSym}`;
    const a = document.createElement("a");
    a.href = explorerTx(t.tx);
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = short(t.tx);
    li.append(left, a);
    ul.append(li);
  }
}

async function updateHoldings() {
  const line = $("hold-line");
  if (!view) {
    line.textContent = "Connect your wallet to see your balance.";
    return;
  }
  if (!account) {
    line.textContent = "Connect your wallet to see your balance.";
    return;
  }
  try {
    const bal = (await publicClient.readContract({ address: view.baseToken, abi: erc20Abi, functionName: "balanceOf", args: [account] })) as bigint;
    line.textContent = `You hold ${Number(formatUnits(bal, view.baseDecimals)).toLocaleString(undefined, { maximumFractionDigits: 4 })} ${view.symbol}`;
  } catch {
    line.textContent = "Could not read your balance.";
  }
}

function renderCoinInfo(symbol: string, token: Address, curve: Address, configId: string, feeBps: number) {
  const box = $("coin-info");
  box.replaceChildren();
  const add = (k: string, v: string, copy?: string, href?: string) => {
    const row = document.createElement("div");
    const a = document.createElement("span");
    a.textContent = k;
    const b = document.createElement("span");
    if (href) {
      const link = document.createElement("a");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = v;
      b.append(link);
    } else {
      b.append(v);
    }
    if (copy) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "copy";
      btn.textContent = "Copy";
      btn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(copy);
          toast("Copied", "ok");
        } catch {
          toast(copy);
        }
      });
      b.append(btn);
    }
    row.append(a, b);
    box.append(row);
  };
  add("Coin", symbol);
  add("Token contract", token, token, explorerAddr(token));
  add("Curve contract", curve, curve, explorerAddr(curve));
  add("Config / trading fee", `#${configId} · ${feeBps} bps (${(feeBps / 100).toFixed(2)}%)`);
}

let marketBusy = false;
let marketAgain = false;
async function loadMarket() {
  if (marketBusy) {
    marketAgain = true; // a newer request arrived while one is running: run again afterwards
    return;
  }
  marketBusy = true;
  try {
    do {
      marketAgain = false;
      await loadMarketInner();
    } while (marketAgain);
  } finally {
    marketBusy = false;
  }
}

async function loadMarketInner() {
  const text = val("t-curve");
  if (!isAddress(text)) {
    view = null;
    $("btn-share").hidden = true;
    $("coin-info").replaceChildren();
    drawMarket();
    renderHistory();
    return;
  }
  const { curve, client } = curveClient(text);
  const head = (await publicClient.getBlockNumber()) as bigint;
  const state = await client.getStateAtBlock(head);
  const snap = await getAmmoraV4ConfigAtBlock(publicClient, coreAddresses.configRegistry, state.configId, head);
  const known = loadLaunches().find((l) => l.curve.toLowerCase() === curve.toLowerCase());
  let symbol = known?.symbol ?? "";
  if (!symbol) {
    try {
      symbol = String(await publicClient.readContract({ address: state.baseToken, abi: erc20Abi, functionName: "symbol" }));
    } catch {
      symbol = "token";
    }
  }
  const baseDecimals = await tokenDecimals(state.baseToken);
  view = {
    curve,
    symbol,
    baseToken: state.baseToken as Address,
    baseDecimals,
    shape: buildShape(snap.segments as readonly Seg[]),
    sqrt: state.sqrtPrice as bigint,
  };
  ghost = undefined;
  $("coin-title").textContent = `${symbol} on Config #${state.configId}`;
  $("btn-share").hidden = false;
  renderCoinInfo(symbol, state.baseToken as Address, curve, String(state.configId), Number(state.currentFeeBps));
  $("chart-note").textContent = "Blue ▲ are your buys, pink ▼ are your sells. The gold dot is the price now. A dashed dot previews your trade.";
  drawMarket();
  renderHistory();
  await updateHoldings();
}

function setSide(side: "buy" | "sell") {
  $<HTMLSelectElement>("t-dir").value = side;
  $("side-buy").classList.toggle("on", side === "buy");
  $("side-sell").classList.toggle("on", side === "sell");
  $("amt-unit").textContent = side === "buy" ? "in WETH. Your ETH is wrapped for you." : `in ${view?.symbol ?? "tokens"}`;
  renderQuick();
  ghost = undefined;
  drawMarket();
  $("quote-view").replaceChildren();
  scheduleQuote();
}

function renderQuick() {
  const box = $("quick");
  box.replaceChildren();
  const sell = val("t-dir") === "sell";
  const make = (label: string, fn: () => Promise<string> | string) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.addEventListener("click", async () => {
      try {
        $<HTMLInputElement>("t-amount").value = await fn();
        scheduleQuote();
      } catch (e) {
        log(errText(e), "bad");
      }
    });
    box.append(b);
  };
  if (!sell) {
    for (const v of ["0.001", "0.005", "0.01"]) make(`${v} WETH`, () => v);
    return;
  }
  const part = (num: bigint, den: bigint) => async () => {
    if (!view) throw new Error("Pick a coin first");
    const from = requireAccount();
    const bal = (await publicClient.readContract({ address: view.baseToken, abi: erc20Abi, functionName: "balanceOf", args: [from] })) as bigint;
    return formatUnits((bal * num) / den, view.baseDecimals);
  };
  make("25%", part(1n, 4n));
  make("50%", part(1n, 2n));
  make("Max", part(1n, 1n));
}

async function tradeContext() {
  const { curve, client } = curveClient(val("t-curve"));
  const state = await client.getState();
  const sell = val("t-dir") === "sell";
  const inToken = sell ? state.baseToken : state.quoteToken;
  const outToken = sell ? state.quoteToken : state.baseToken;
  const inDec = await tokenDecimals(inToken);
  const outDec = await tokenDecimals(outToken);
  const text = val("t-amount");
  if (!/^\d*\.?\d+$/.test(text)) throw new Error("Enter an amount like 0.001");
  const amountIn = parseUnits(text, inDec);
  if (amountIn <= 0n) throw new Error("Amount must be above zero");
  const slip = Number(val("t-slip"));
  if (!Number.isInteger(slip) || slip < 1 || slip > 5000) throw new Error("Slippage must be 1 to 5000 bps");
  return { curve, client, state, sell, amountIn, inDec, outDec, slip };
}

async function quote(quiet = false) {
  if (!view) throw new Error("Pick a coin first");
  const c = await tradeContext();
  const q = await c.client.quoteExactInput(c.amountIn, c.sell);
  const fill = classifyAmmoraV4ExactInputFill(q, c.sell);
  const sym = view.symbol;
  setKV("quote-view", [
    ["You pay", `${formatUnits(q.amountIn, c.inDec)} ${c.sell ? sym : "WETH"}`],
    ["You receive", `${formatUnits(q.amountOut, c.outDec)} ${c.sell ? "WETH" : sym}`],
    ["Fee on this trade (raw units)", q.fee.toString()],
    ["Curve fee now", `${c.state.currentFeeBps} bps (${(Number(c.state.currentFeeBps) / 100).toFixed(2)}%)`],
    ["Fill type", fill.kind],
    ["Unused input (returned)", q.amountLeft.toString()],
  ]);
  ghost = { sqrt: q.nextSqrtPrice as bigint, side: c.sell ? "sell" : "buy" };
  drawMarket();
  if (!quiet) {
    if (fill.kind === "terminal-dust") log("This trade would only fill dust at the end of the curve. It is not allowed.", "warn");
    if (fill.kind === "graduation-boundary") log("This buy reaches the graduation boundary. Part of your input will be returned.", "warn");
  }
}

let quoteTimer: number | undefined;
function scheduleQuote() {
  window.clearTimeout(quoteTimer);
  quoteTimer = window.setTimeout(() => {
    if (!view || !/^\d*\.?\d+$/.test(val("t-amount"))) {
      ghost = undefined;
      drawMarket();
      return;
    }
    void quote(true).catch(() => {
      ghost = undefined;
      drawMarket();
    });
  }, 450);
}

function trimNum(s: string): string {
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

async function planTrade() {
  if (!view) throw new Error("Pick a coin first");
  const from = requireAccount();
  const c = await tradeContext();
  const q = await c.client.quoteExactInput(c.amountIn, c.sell);
  const fill = classifyAmmoraV4ExactInputFill(q, c.sell);
  if (fill.kind === "terminal-dust") throw new Error("This trade would fill only dust. Try a different amount.");
  const head = (await publicClient.getBlock()) as { timestamp: bigint };
  const plan = await c.client.planSwapExactInput({
    includedAmountIn: c.amountIn,
    baseForQuote: c.sell,
    allowPartialFill: fill.allowPartialFill,
    slippageBps: c.slip,
    recipient: from,
    deadline: head.timestamp + 600n,
  });
  const sym = view.symbol;
  const inSym = c.sell ? sym : "WETH";
  const outSym = c.sell ? "WETH" : sym;
  const curveAddr = c.curve;
  await showPreview({
    title: `${c.sell ? "Sell" : "Buy"} ${sym}`,
    tx: plan.transaction as Tx,
    approvals: (plan.approvalRequirements as readonly Approval[]).filter((a) => a.amount > 0n).map((a) => ({ ...a })),
    rows: [
      ["Coin", sym],
      ["Token contract", view.baseToken],
      ["Curve contract", curveAddr],
      ["You pay", `${formatUnits(plan.quote.amountIn, c.inDec)} ${inSym}`],
      ["Expected you receive", `${formatUnits(plan.quote.amountOut, c.outDec)} ${outSym}`],
      ["Minimum you receive", `${formatUnits(plan.quote.minimumAmountOut, c.outDec)} ${outSym}`],
      ["Curve fee now", `${c.state.currentFeeBps} bps (${(Number(c.state.currentFeeBps) / 100).toFixed(2)}%)`],
      ["Fee on this trade (raw units)", q.fee.toString()],
      ["Slippage", `${c.slip} bps`],
      ["Deadline", "10 minutes from now"],
    ],
    onMined: async (hash) => {
      try {
        const receipt = await publicClient.getTransactionReceipt({ hash });
        const parsed = parseAmmoraV4SwapReceipt(receipt, curveAddr);
        saveTrade({
          curve: curveAddr,
          side: c.sell ? "sell" : "buy",
          sqrt: BigInt(parsed.nextSqrtPrice).toString(),
          paid: trimNum(formatUnits(parsed.consumedAmountIn, c.inDec)),
          got: trimNum(formatUnits(parsed.amountOut, c.outDec)),
          paidSym: inSym,
          gotSym: outSym,
          tx: hash,
        });
      } catch (e) {
        log(`Trade confirmed, but the chart marker could not be saved: ${errText(e)}`, "warn");
      }
      markDone(c.sell ? "sell" : "buy");
      ghost = undefined;
      $("quote-view").replaceChildren();
      $<HTMLInputElement>("t-amount").value = "";
      await loadMarket();
    },
  });
}

// ---------- graduation ----------
async function gradCheck() {
  const { client } = curveClient(val("g-curve"));
  const head = (await publicClient.getBlockNumber()) as bigint;
  const p = await client.getMigrationProgressAtBlock(head);
  const state = await client.getState();
  setKV("grad-view", [
    ["Progress", `${(p.progressBps / 100).toFixed(2)}%`],
    ["Raised (raw)", p.current.toString()],
    ["Target (raw)", p.target.toString()],
    ["Ready to graduate", p.ready ? "yes" : "no"],
    ["Already graduated", p.migrated ? "yes" : "no"],
    ["Pool after graduation", p.canonicalPool],
    ["As of block", p.asOfBlock.toString()],
  ]);
  $("grad-fill").style.width = `${(p.progressBps / 100).toFixed(2)}%`;
  const hint = $("grad-hint");
  const threshold = state.migrationQuoteThreshold as bigint;
  if (threshold !== 0n && !p.migrated) {
    const raised = Number(formatEther(p.current)).toFixed(4);
    const target = Number(formatEther(threshold)).toLocaleString(undefined, { maximumFractionDigits: 2 });
    hint.textContent = `Raised ${raised} WETH of ${target} WETH. Test Configs often set a huge target, so graduation can be out of reach on testnet.`;
    hint.hidden = false;
  } else if (p.migrated) {
    hint.textContent = "Graduated. This token now trades in a regular pool.";
    hint.hidden = false;
  } else {
    hint.hidden = true;
  }
  if (p.migrated) markDone("graduate");
}

async function planMigrate() {
  requireAccount();
  const { client } = curveClient(val("g-curve"));
  const head = (await publicClient.getBlockNumber()) as bigint;
  const p = await client.getMigrationProgressAtBlock(head);
  if (p.migrated) throw new Error("This curve has already graduated");
  if (!p.ready) throw new Error("This curve is not ready to graduate yet");
  const plan = await client.planMigrateAtBlock(head);
  await showPreview({
    title: "Graduate (migrate) the curve",
    tx: plan.transaction as Tx,
    approvals: [],
    rows: [["Anyone can send this transaction", "yes (permissionless)"]],
    onMined: async () => {
      await gradCheck();
    },
  });
}

// ---------- wiring ----------
function on(id: string, fn: () => Promise<void>) {
  $(id).addEventListener("click", async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    try {
      await fn();
    } catch (e) {
      log(errText(e), "bad");
    } finally {
      btn.disabled = false;
    }
  });
}

on("btn-connect", connect);
on("btn-switch", async () => {
  if (!account) await connect();
  await switchChain();
});
on("btn-refresh", renderLaunches);
on("btn-find", () => findCoin(val("find-addr")));
$("find-addr").addEventListener("keydown", (ev) => {
  if ((ev as KeyboardEvent).key === "Enter") $("btn-find").click();
});
$("btn-share").addEventListener("click", async () => {
  if (!view) return;
  const url = `${window.location.origin}${window.location.pathname}?coin=${view.curve}`;
  try {
    await navigator.clipboard.writeText(url);
    toast("Share link copied", "ok");
  } catch {
    toast(url);
  }
});
on("btn-read-cfg", readConfig);
on("btn-plan-cfg", planConfig);
on("btn-predict", predict);
on("btn-plan-launch", planLaunch);
on("btn-quote", () => quote(false));
on("btn-plan-trade", planTrade);
on("btn-grad-check", gradCheck);
on("btn-plan-migrate", planMigrate);
$("side-buy").addEventListener("click", () => setSide("buy"));
$("side-sell").addEventListener("click", () => setSide("sell"));
$("t-amount").addEventListener("input", scheduleQuote);
$("t-curve").addEventListener("change", () => {
  const v = val("t-curve");
  if (isAddress(v)) useCurve(v);
});
$("pv-confirm").addEventListener("click", () => void confirmPending());
$("pv-close").addEventListener("click", () => {
  pending = null;
  $("preview").hidden = true;
  resetPreviewView();
});
$("pv-cancel").addEventListener("click", () => {
  pending = null;
  $("preview").hidden = true;
  log("Cancelled. Nothing was sent.");
});

const eth = (window as unknown as { ethereum?: { on?: (e: string, f: () => void) => void } }).ethereum;
eth?.on?.("chainChanged", () => void refreshWalletStatus().catch(() => undefined));
eth?.on?.("accountsChanged", () => window.location.reload());

const VIEW_KEY = "ghillipad:view";
function setView(phone: boolean) {
  document.body.classList.toggle("phone", phone);
  const b = $("btn-view");
  b.textContent = phone ? "🖥 Desktop view" : "📱 Phone view";
  b.setAttribute("aria-pressed", String(phone));
  try {
    localStorage.setItem(VIEW_KEY, phone ? "phone" : "desktop");
  } catch {
    /* storage can be blocked */
  }
}
$("btn-view").addEventListener("click", () => setView(!document.body.classList.contains("phone")));
let startPhone = false;
try {
  startPhone = localStorage.getItem(VIEW_KEY) === "phone";
} catch {
  /* storage can be blocked */
}
setView(startPhone);

renderDeployment();
initProgress({ goto: showTab, siteUrl: window.location.href.split("#")[0] });
if (loadLaunches().length) markDone("launch");
try {
  const last = localStorage.getItem(LAST_CONFIG_KEY);
  if (last && /^\d+$/.test(last)) {
    $<HTMLInputElement>("cfg-id").value = last;
    $<HTMLInputElement>("l-cfg").value = last;
  }
} catch {
  /* storage can be blocked */
}
setSide("buy");
drawMarket();
renderHistory();
void renderLaunches();

// keep the chart fresh while someone is looking at a coin (other people trade too)
window.setInterval(() => {
  const panel = document.querySelector<HTMLElement>('.panel[data-panel="market"]');
  if (document.hidden || !panel || panel.hidden || !view || $("preview").hidden === false) return;
  void loadMarket().then(() => scheduleQuote()).catch(() => undefined);
}, 20000);

const sharedCoin = new URLSearchParams(window.location.search).get("coin");
if (sharedCoin) {
  void findCoin(sharedCoin).catch((e) => log(errText(e), "bad"));
}

// reconnect quietly if the wallet already trusts this site
void (async () => {
  try {
    const accounts = (await provider().request({ method: "eth_accounts" })) as string[];
    if (accounts.length) {
      account = getAddress(accounts[0]);
      await refreshWalletStatus();
      markDone("wallet");
      await updateHoldings();
    }
  } catch {
    /* no wallet installed, or it is locked */
  }
})();
