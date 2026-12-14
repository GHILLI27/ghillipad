// Draws a bonding curve from the Config's price segments.
// Every Ammora V4 curve is a set of concentrated-liquidity segments. Between two square-root prices
// the amount raised grows linearly with the square-root price, and the price is the square of it.
// Only ratios are drawn, so the fixed-point scaling of the raw numbers cancels out.

export type Seg = {
  readonly lowerSqrtPrice: bigint;
  readonly upperSqrtPrice: bigint;
  readonly liquidity: bigint;
};

export type TradeMark = { side: "buy" | "sell"; sqrt: bigint };
export type Ghost = { sqrt: bigint; side: "buy" | "sell" };

export type Shape = {
  /** Points along the curve, both values between 0 and 1. */
  points: Array<[number, number]>;
  /** Position of a raw square-root price on the curve. */
  at: (sqrt: bigint) => [number, number];
};

export function buildShape(segments: readonly Seg[]): Shape | null {
  const segs = segments
    .filter((s) => s.upperSqrtPrice > s.lowerSqrtPrice && s.liquidity > 0n)
    .slice()
    .sort((a, b) => (a.lowerSqrtPrice < b.lowerSqrtPrice ? -1 : a.lowerSqrtPrice > b.lowerSqrtPrice ? 1 : 0));
  if (!segs.length) return null;

  const lower = segs.map((s) => Number(s.lowerSqrtPrice));
  const upper = segs.map((s) => Number(s.upperSqrtPrice));
  const liq = segs.map((s) => Number(s.liquidity));
  const starts: number[] = [];
  let total = 0;
  for (let i = 0; i < segs.length; i++) {
    starts.push(total);
    total += liq[i] * (upper[i] - lower[i]);
  }
  const sMax = upper[upper.length - 1];
  if (!(total > 0) || !(sMax > 0)) return null;

  const point = (i: number, s: number): [number, number] => [
    (starts[i] + liq[i] * (s - lower[i])) / total,
    Math.pow(s / sMax, 2),
  ];

  const points: Array<[number, number]> = [];
  const steps = 36;
  for (let i = 0; i < segs.length; i++) {
    for (let k = 0; k <= steps; k++) {
      points.push(point(i, lower[i] + ((upper[i] - lower[i]) * k) / steps));
    }
  }

  const at = (sqrt: bigint): [number, number] => {
    const s = Number(sqrt);
    if (s <= lower[0]) return point(0, lower[0]);
    for (let i = 0; i < segs.length; i++) {
      if (s <= upper[i]) return point(i, Math.max(s, lower[i]));
    }
    return point(segs.length - 1, upper[upper.length - 1]);
  };

  return { points, at };
}

const NS = "http://www.w3.org/2000/svg";
type Attrs = Record<string, string | number>;

function node<K extends keyof SVGElementTagNameMap>(name: K, attrs: Attrs = {}, text?: string): SVGElementTagNameMap[K] {
  const n = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (text !== undefined) n.textContent = text;
  return n;
}

const INK = "#1b1740";
const MUTED = "#5d5a86";
const EMERALD = "#10b27f";
const COBALT = "#2f5bff";
const MAGENTA = "#e0268c";
const GOLD = "#ffc400";

const W = 640;
const H = 300;
const PAD = { l: 46, r: 26, t: 30, b: 42 };

export function renderChart(
  svg: SVGSVGElement,
  shape: Shape | null,
  options: { current?: bigint; ghost?: Ghost; trades?: TradeMark[] },
) {
  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

  const px = (x: number) => PAD.l + x * (W - PAD.l - PAD.r);
  const py = (y: number) => H - PAD.b - y * (H - PAD.t - PAD.b);
  const baseY = H - PAD.b;

  // grid and axes
  for (const f of [0.25, 0.5, 0.75, 1]) {
    svg.append(node("line", { x1: PAD.l, x2: W - PAD.r, y1: py(f), y2: py(f), stroke: "#d9d4f5", "stroke-width": 1.5, "stroke-dasharray": "4 6" }));
  }
  svg.append(node("line", { x1: PAD.l, x2: W - PAD.r, y1: baseY, y2: baseY, stroke: INK, "stroke-width": 3, "stroke-linecap": "round" }));
  svg.append(node("line", { x1: PAD.l, x2: PAD.l, y1: PAD.t - 8, y2: baseY, stroke: INK, "stroke-width": 3, "stroke-linecap": "round" }));
  svg.append(node("text", { x: (PAD.l + W - PAD.r) / 2, y: H - 10, "text-anchor": "middle", class: "ch-axis" }, "Amount raised so far"));
  const yLabel = node("text", { x: 14, y: (PAD.t + baseY) / 2, "text-anchor": "middle", class: "ch-axis", transform: `rotate(-90 14 ${(PAD.t + baseY) / 2})` }, "Price");
  svg.append(yLabel);

  if (!shape) {
    svg.append(node("text", { x: W / 2, y: H / 2, "text-anchor": "middle", class: "ch-empty" }, "Pick a coin above to draw its curve."));
    return;
  }

  const line = (pts: Array<[number, number]>) => pts.map(([x, y], i) => `${i ? "L" : "M"}${px(x).toFixed(1)} ${py(y).toFixed(1)}`).join(" ");

  // the full curve, dashed
  svg.append(node("path", { d: line(shape.points), fill: "none", stroke: INK, "stroke-opacity": 0.35, "stroke-width": 4, "stroke-dasharray": "2 9", "stroke-linecap": "round" }));

  // graduation flag at the end of the curve
  const end = shape.points[shape.points.length - 1];
  const fx = px(end[0]);
  const fy = py(end[1]);
  svg.append(node("line", { x1: fx, y1: fy, x2: fx, y2: fy - 26, stroke: INK, "stroke-width": 3, "stroke-linecap": "round" }));
  svg.append(node("polygon", { points: `${fx},${fy - 26} ${fx - 30},${fy - 19} ${fx},${fy - 12}`, fill: GOLD, stroke: INK, "stroke-width": 2.5, "stroke-linejoin": "round" }));

  // the part buyers have already climbed
  if (options.current !== undefined) {
    const cur = shape.at(options.current);
    const traveled = shape.points.filter(([x]) => x < cur[0]);
    traveled.push(cur);
    const area = `${line(traveled)} L${px(cur[0]).toFixed(1)} ${baseY} L${px(0)} ${baseY} Z`;
    svg.append(node("path", { d: area, fill: EMERALD, "fill-opacity": 0.22, stroke: "none" }));
    svg.append(node("path", { d: line(traveled), fill: "none", stroke: EMERALD, "stroke-width": 7, "stroke-linecap": "round", "stroke-linejoin": "round" }));

    // markers for the user's own trades
    for (const t of options.trades ?? []) {
      const [mx, my] = shape.at(t.sqrt);
      const x = px(mx);
      const y = py(my);
      if (t.side === "buy") {
        svg.append(node("polygon", { points: `${x},${y - 11} ${x - 8},${y + 4} ${x + 8},${y + 4}`, fill: COBALT, stroke: INK, "stroke-width": 2.5, "stroke-linejoin": "round" }));
      } else {
        svg.append(node("polygon", { points: `${x - 8},${y - 4} ${x + 8},${y - 4} ${x},${y + 11}`, fill: MAGENTA, stroke: INK, "stroke-width": 2.5, "stroke-linejoin": "round" }));
      }
    }

    // where the price would land after the previewed trade
    const cx = px(cur[0]);
    const cy = py(cur[1]);
    if (options.ghost) {
      const g = shape.at(options.ghost.sqrt);
      const gx = px(g[0]);
      const gy = py(g[1]);
      const colour = options.ghost.side === "buy" ? COBALT : MAGENTA;
      svg.append(node("line", { x1: cx, y1: cy, x2: gx, y2: gy, stroke: colour, "stroke-width": 3, "stroke-dasharray": "5 6", "stroke-linecap": "round" }));
      svg.append(node("circle", { cx: gx, cy: gy, r: 9, fill: "#fff", stroke: colour, "stroke-width": 4 }));
      const label = `After ${options.ghost.side}`;
      const anchorEnd = gx > W - 120;
      svg.append(node("text", { x: anchorEnd ? gx - 14 : gx + 14, y: Math.max(16, gy - 12), "text-anchor": anchorEnd ? "end" : "start", class: "ch-tag", fill: colour }, label));
    }

    // the current price
    svg.append(node("circle", { cx, cy, r: 11, fill: GOLD, stroke: INK, "stroke-width": 4 }));
    const ty = cy > 60 ? cy - 24 : cy + 34;
    svg.append(node("text", { x: Math.min(Math.max(cx, 30), W - 30), y: ty, "text-anchor": "middle", class: "ch-tag" }, "Now"));
  }
}
