// Door-to-door Citi Bike router. No network calls or page code: it runs entirely on
// network.json (see build_network.py), so trips are never sent to a routing service.
// Points are [lon, lat], distances metres, times seconds.
const KX = 111320 * Math.cos(40.73 * Math.PI / 180), KY = 110540;
export const dist = (a, b) => Math.hypot((a[0] - b[0]) * KX, (a[1] - b[1]) * KY);
export const CLASS = { 1: 'greenway', 2: 'protected', 3: 'painted', 4: 'shared', 5: 'none', 6: 'none' };

const RIDE = 4.6, WALK = 1.35;   // m/s while moving: about 10 mph and 3 mph
const JUNCTION = 4, TURN = 5;    // average seconds lost per street crossing and per turn
const MAX_WALK = 900, MAX_EXTRA = 300;
// How long a second on each kind of street "feels". Lower attracts the route.
//               -  greenway protected painted shared quiet busy
const STYLES = {
  safest:   { feel: [0, 0.65, 1.0, 1.4, 1.9, 2.0, 3.2], walk: 1.3 },
  balanced: { feel: [0, 0.85, 1.0, 1.2, 1.5, 1.6, 2.2], walk: 1.4 },
  fastest:  { feel: [0, 1.0, 1.0, 1.05, 1.1, 1.15, 1.4], walk: 1.1 },
};

class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(k, v) {
    let i = this.k.length; const { k: K, v: V } = this;
    while (i > 0) { const p = (i - 1) >> 1; if (K[p] <= k) break; K[i] = K[p]; V[i] = V[p]; i = p; }
    K[i] = k; V[i] = v;
  }
  pop() {
    const { k: K, v: V } = this, top = [K[0], V[0]], k = K.pop(), v = V.pop(), n = K.length;
    if (n) {
      let i = 0;
      for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && K[c + 1] < K[c]) c++; if (K[c] >= k) break; K[i] = K[c]; V[i] = V[c]; i = c; }
      K[i] = k; V[i] = v;
    }
    return top;
  }
}

export function loadNetwork(raw) {
  const at = i => [raw.nodes[2 * i] / 1e5, raw.nodes[2 * i + 1] / 1e5];
  const n = raw.nodes.length / 2, out = Array.from({ length: n }, () => []), grid = new Map();
  const edges = raw.edges.map((e, id) => {
    const line = [at(e[0])];
    for (let i = 5; i < e.length; i += 2) line.push([e[i] / 1e5, e[i + 1] / 1e5]);
    line.push(at(e[1]));
    let len = 0;
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1], b = line[i], L = dist(a, b), steps = Math.ceil(L / 40) || 1;
      len += L;
      for (let k = 0; k <= steps; k++) {
        const key = Math.floor((a[0] + (b[0] - a[0]) * k / steps) * KX / 80) + ',' + Math.floor((a[1] + (b[1] - a[1]) * k / steps) * KY / 80);
        if (!grid.has(key)) grid.set(key, new Set());
        grid.get(key).add(id);
      }
    }
    out[e[0]].push(2 * id); out[e[1]].push(2 * id + 1); // even: as drawn, odd: reversed
    return { a: e[0], b: e[1], cls: [e[2] === 7 ? 0 : e[2], e[3] === 7 ? 0 : e[3]], name: raw.names[e[4]], line, len: Math.max(len, 0.5) };
  });
  const streetDegree = out.map(list => list.filter(s => edges[s >> 1].cls.some(c => c > 1)).length);
  const heading = (e, rev, atEnd) => {
    const l = edges[e].line, i = atEnd !== !!rev ? l.length - 2 : 0;
    const h = Math.atan2((l[i + 1][1] - l[i][1]) * KY, (l[i + 1][0] - l[i][0]) * KX);
    return rev ? h + Math.PI : h;
  };
  // Heading leaving the start (hs) and reaching the end (he) of each directed street.
  const hs = [], he = [];
  for (let s = 0; s < edges.length * 2; s++) { hs.push(heading(s >> 1, s & 1, false)); he.push(heading(s >> 1, s & 1, true)); }
  return { edges, out, grid, streetDegree, hs, he, at, n };
}

// Nearest street to a point: where along it, and how far off.
function snap(net, p, usable) {
  const cx = Math.floor(p[0] * KX / 80), cy = Math.floor(p[1] * KY / 80), P = [p[0] * KX, p[1] * KY];
  let best = null;
  for (let r = 1; r <= 4 && !best; r++) for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) {
    for (const id of net.grid.get((cx + i) + ',' + (cy + j)) || []) {
      const e = net.edges[id];
      if (!usable(e)) continue;
      let run = 0;
      for (let k = 1; k < e.line.length; k++) {
        const ax = e.line[k - 1][0] * KX, ay = e.line[k - 1][1] * KY, dx = e.line[k][0] * KX - ax, dy = e.line[k][1] * KY - ay, L = Math.hypot(dx, dy);
        if (!L) continue;
        const t = Math.max(0, Math.min(1, ((P[0] - ax) * dx + (P[1] - ay) * dy) / (L * L)));
        const off = Math.hypot(P[0] - ax - t * dx, P[1] - ay - t * dy);
        if (!best || off < best.off) best = { id, along: run + t * L, off };
        run += L;
      }
    }
  }
  return best;
}
const canRide = e => e.cls[0] > 0 || e.cls[1] > 0;

// Walking time from one point to everywhere nearby, both ways along every street and path.
function walkMap(net, p) {
  const s = snap(net, p, () => true);
  if (!s) return null;
  const t = new Map(), from = new Map(), heap = new Heap(), e = net.edges[s.id];
  const offer = (node, time, via) => { if (time < (t.get(node) ?? Infinity)) { t.set(node, time); from.set(node, via); heap.push(time, node); } };
  offer(e.a, (s.off + s.along) / WALK, -1); offer(e.b, (s.off + e.len - s.along) / WALK, -1);
  while (heap.size) {
    const [time, node] = heap.pop();
    if (time > t.get(node) || time > MAX_WALK + 200) continue;
    for (const d of net.out[node]) { const f = net.edges[d >> 1]; offer(d & 1 ? f.a : f.b, time + f.len / WALK, d); }
  }
  return { p, s, t, from };
}
function walkTo(net, w, q, sq) {
  const e = net.edges[sq.id], direct = sq.id === w.s.id ? Math.abs(sq.along - w.s.along) + w.s.off + sq.off : Infinity;
  const a = (w.t.get(e.a) ?? Infinity) + (sq.along + sq.off) / WALK, b = (w.t.get(e.b) ?? Infinity) + (e.len - sq.along + sq.off) / WALK;
  const time = Math.min(direct / WALK, a, b);
  return { time, node: time === direct / WALK ? null : a <= b ? e.a : e.b };
}
function walkLine(net, w, q, node) {
  const line = [q];
  while (node !== null) {
    const d = w.from.get(node);
    if (d === -1) { line.push(net.at(node)); break; }
    const l = net.edges[d >> 1].line;
    line.push(...(d & 1 ? l : [...l].reverse()).slice(0, -1));
    node = d & 1 ? net.edges[d >> 1].b : net.edges[d >> 1].a;
  }
  return [...line, w.p]; // runs from q back to where the walk map was made
}

const turnBetween = (net, s, t) => {
  let d = net.hs[t] - net.he[s];
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d; // positive = left
};
function part(line, from, to) { // piece of a line between two distances along it
  const out = []; let run = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i], L = dist(a, b) || 1e-9, at = d => { const f = (d - run) / L; return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]; };
    if (run + L >= from && run <= to) { if (!out.length) out.push(at(Math.max(from, run))); out.push(run + L <= to ? b : at(to)); }
    run += L;
  }
  return out.length > 1 ? out : [line[0], line[line.length - 1]];
}

function solve(net, style, picks, drops) {
  const { feel, walk } = STYLES[style], size = net.edges.length * 2;
  const cost = new Float64Array(size).fill(Infinity), prev = new Int32Array(size).fill(-1), start = new Map(), heap = new Heap();
  // Against a one-way street at either end, you walk the bike: slow, but allowed.
  const stub = (cls, metres) => cls ? metres / RIDE * feel[cls] : metres / WALK * walk * 1.3;
  for (const d of picks) {
    const e = net.edges[d.snap.id];
    for (const rev of [0, 1]) {
      const metres = rev ? d.snap.along : e.len - d.snap.along, s = 2 * d.snap.id + rev, c = d.walk * walk + stub(e.cls[rev], metres);
      if (c < cost[s]) { cost[s] = c; start.set(s, d); heap.push(c, s); }
    }
  }
  const ends = new Map();
  for (const d of drops) { if (!ends.has(d.snap.id)) ends.set(d.snap.id, []); ends.get(d.snap.id).push(d); }
  let best = { total: Infinity };
  while (heap.size) {
    const [c, s] = heap.pop();
    if (c > cost[s]) continue;
    if (c >= best.total) break;
    const e = net.edges[s >> 1], node = s & 1 ? e.a : e.b;
    for (const t of net.out[node]) {
      const f = net.edges[t >> 1], cls = f.cls[t & 1];
      if ((t >> 1) === (s >> 1)) continue;
      const bend = Math.abs(turnBetween(net, s, t)) > 0.8 ? TURN * 1.5 : 0;
      const wait = net.streetDegree[node] > 2 && cls > 1 ? JUNCTION : 0;
      for (const d of ends.get(t >> 1) || []) {
        const metres = t & 1 ? f.len - d.snap.along : d.snap.along, total = c + bend + stub(cls, metres) + d.walk * walk;
        if (total < best.total) best = { total, last: s, into: t, drop: d };
      }
      if (!cls) continue;
      const next = c + bend + wait * Math.max(1, feel[cls]) + f.len / RIDE * feel[cls];
      if (next < cost[t]) { cost[t] = next; prev[t] = s; start.delete(t); heap.push(next, t); }
    }
  }
  if (best.last === undefined) return null;
  const chain = [best.into];
  for (let s = best.last; s !== -1; s = prev[s]) { chain.push(s); if (start.has(s)) break; }
  chain.reverse();
  return describe(net, style, chain, start.get(chain[0]), best.drop);
}

function describe(net, style, chain, pick, drop) {
  const metres = { greenway: 0, protected: 0, painted: 0, shared: 0, none: 0 }, parts = [], steps = [];
  let seconds = 0, length = 0;
  chain.forEach((s, i) => {
    const e = net.edges[s >> 1], rev = s & 1, cls = e.cls[rev], line = rev ? [...e.line].reverse() : e.line;
    const along = d => rev ? e.len - d.snap.along : d.snap.along;
    const piece = i === 0 ? part(line, along(pick), e.len) : i === chain.length - 1 ? part(line, 0, along(drop)) : line;
    const L = i === 0 ? e.len - along(pick) : i === chain.length - 1 ? along(drop) : e.len;
    const type = CLASS[cls] || 'none', last = parts[parts.length - 1];
    const turn = i ? turnBetween(net, chain[i - 1], s) : 0;
    metres[type] += L; length += L;
    seconds += L / (cls ? RIDE : WALK) + (Math.abs(turn) > 0.8 ? TURN : 0) + (i && cls > 1 && net.streetDegree[rev ? e.b : e.a] > 2 ? JUNCTION : 0);
    if (last && last.type === type) { last.coords.push(...piece.slice(1)); last.length += L; } else parts.push({ type, coords: [...piece], length: L });
    const name = streetName(e.name), step = steps[steps.length - 1];
    if (step && (!name || step.name === name)) { step.length += L; step.he = net.he[s]; }
    else if (name) steps.push({ name, length: L, hs: net.hs[s], he: net.he[s], type });
  });
  return { style, pick, drop, metres, parts, length, seconds, steps: tidySteps(steps), coords: parts.flatMap(p => p.coords),
    total: seconds + pick.walk + drop.walk, safeShare: (metres.greenway + metres.protected) / length, carFree: metres.greenway / length };
}
function tidySteps(steps) {
  const out = [];
  for (const s of steps) { // drop tiny blips, then join a street split by one
    const last = out[out.length - 1];
    if (last && last.name === s.name) { last.length += s.length; last.he = s.he; }
    else if (s.length >= 35 || !out.length) out.push({ ...s });
    else last.length += s.length;
  }
  if (out.length > 1 && out[0].length < 35) out.shift();
  return out.map((s, i) => {
    if (!i) return { name: s.name, length: s.length, turn: 'start' };
    let d = s.hs - out[i - 1].he;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    return { name: s.name, length: s.length, turn: d > 0.6 ? 'left' : d < -0.6 ? 'right' : 'straight' };
  });
}
const FULL = [[/WILLIAMSBURG BR/, 'Williamsburg Bridge'], [/MANHATTAN BR/, 'Manhattan Bridge'], [/BROOKLYN BR(G|DG|IDGE)\b(?! (PARK|PRK))/, 'Brooklyn Bridge'], [/QUEENSBORO BR/, 'Queensboro Bridge'], [/PULASKI BR/, 'Pulaski Bridge'],
  [/^E(AST)? RIVER (ESPL|GREENWAY)|FDR DR.*(GREENWAY|PATH)|FRANKLIN D ROOSEVELT/, 'East River promenade'], [/E(AST)? HOUSTON STREET PEDESTRIAN/, 'Houston St footbridge'], [/HUDSON RIVER/, 'Hudson River Greenway'], [/BROOKLYN WATERFRONT/, 'Brooklyn Waterfront Greenway'], [/^AVE OF THE AMERICAS$/, '6 Ave']];
export function streetName(raw) {
  if (!raw || /PATH LINK|^(BIKE|PEDESTRIAN) PATH$|^(CONNECTOR|DRIVEWAY|ALLEY)/.test(raw)) return '';
  for (const [re, name] of FULL) if (re.test(raw)) return name;
  return raw.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()).replace(/\b(\d*?)(1[123]|\d)\b(?= (St|Ave|Pl|Rd|Dr)\b)/g, (m, a, b) => m + ({ 1: 'st', 2: 'nd', 3: 'rd' }[b] || 'th'));
}

export function planTrip(net, stations, from, to, { pickId, dropId } = {}) {
  const wFrom = walkMap(net, from), wTo = walkMap(net, to);
  if (!wFrom || !wTo) throw new Error('One of these places is outside the area I cover: Manhattan, north Brooklyn and western Queens.');
  const candidates = (kind, w) => stations
    .filter(s => (kind === 'pick' ? s.renting && s.bikes > 0 : s.returning && s.docks > 0) && dist(s.at, w.p) < MAX_WALK * WALK)
    .flatMap(s => {
      const sn = snap(net, s.at, canRide);
      if (!sn || sn.off > 120) return [];
      const { time, node } = walkTo(net, w, s.at, snap(net, s.at, () => true));
      return time <= MAX_WALK ? [{ ...s, snap: sn, walk: time, node }] : [];
    }).sort((a, b) => a.walk - b.walk);
  const picks = candidates('pick', wFrom), drops = candidates('drop', wTo);
  if (!picks.length || !drops.length) throw new Error(`No Citi Bike dock with ${picks.length ? 'open spots' : 'bikes'} within a 15 minute walk of your ${picks.length ? 'destination' : 'start'}.`);
  const only = (list, id) => list.some(d => d.id === id) ? list.filter(d => d.id === id) : list;
  const P = only(picks, pickId), D = only(drops, dropId);
  const found = Object.keys(STYLES).map(s => solve(net, s, P, D)).filter(Boolean);
  if (!found.length) throw new Error('No bike route connects these places.');
  const quickest = Math.min(...found.map(r => r.total)), options = [];
  for (const r of found) {
    r.extra = r.total - quickest;
    const key = r.coords.filter((c, i) => i % 3 === 0).map(c => c[0].toFixed(3) + c[1].toFixed(3));
    if (options.some(o => { const set = new Set(o.key); return key.filter(k => set.has(k)).length / key.length > 0.9 && o.drop.id === r.drop.id && !(o.extra > MAX_EXTRA && r.extra <= MAX_EXTRA); })) continue;
    options.push({ ...r, key });
  }
  options.sort((a, b) => (a.extra > MAX_EXTRA) - (b.extra > MAX_EXTRA)); // safest first, unless it costs over 5 min
  for (const r of options) {
    r.walkOut = walkLine(net, wFrom, r.pick.at, r.pick.node).reverse();
    r.walkIn = walkLine(net, wTo, r.drop.at, r.drop.node);
  }
  const walkOnly = walkTo(net, wFrom, to, snap(net, to, () => true)).time;
  return { options, picks, drops, walkOnly };
}
