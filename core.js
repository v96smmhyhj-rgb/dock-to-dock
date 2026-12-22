// Live docks, place search and links to other map apps. Routing is in router.js.
import { dist } from './router.js';

export function mergeStations(info, status) {
  const live = new Map(status.data.stations.map(s => [s.station_id, s]));
  return info.data.stations.flatMap(s => {
    const t = live.get(s.station_id);
    if (!t || !t.is_installed) return [];
    return [{ id: s.station_id, name: s.name, at: [s.lon, s.lat], bikes: t.num_bikes_available, docks: t.num_docks_available,
      renting: t.is_renting === 1, returning: t.is_returning === 1 }];
  });
}

/* ---------- Intersections, e.g. "Avenue C and East 4th Street" ---------- */
const WORDS = { FIRST: 1, SECOND: 2, THIRD: 3, FOURTH: 4, FIFTH: 5, SIXTH: 6, SEVENTH: 7, EIGHTH: 8, NINTH: 9, TENTH: 10, ELEVENTH: 11, TWELFTH: 12 };
const SHORT = { STREET: 'ST', AVENUE: 'AVE', AV: 'AVE', PLACE: 'PL', ROAD: 'RD', BOULEVARD: 'BLVD', DRIVE: 'DR', LANE: 'LN', SQUARE: 'SQ', PARKWAY: 'PKWY', EAST: 'E', WEST: 'W', NORTH: 'N', SOUTH: 'S', SAINT: 'ST' };
const TYPES = new Set(['ST', 'AVE', 'PL', 'RD', 'BLVD', 'DR', 'LN', 'SQ', 'PKWY', 'SLIP', 'ROW', 'WAY', 'CT', 'TER']);
export function streetNames(text) {
  const t = text.toUpperCase().split(',')[0].replace(/[^A-Z0-9 ]/g, '').trim().split(/\s+/).filter(Boolean)
    .map(w => String(WORDS[w] ?? SHORT[w] ?? w.replace(/^(\d+)(ST|ND|RD|TH)$/, '$1')));
  if (!t.length) return [];
  let dir = null;
  if (t.length > 1 && /^[EWNS]$/.test(t[0])) dir = t.shift();
  const names = new Set(), numbered = /^\d+$/.test(t[0]);
  if (numbered) {
    const type = t[1] || (dir ? 'ST' : null);
    for (const ty of type ? [type] : ['ST', 'AVE']) {
      for (const d of dir ? [dir] : ty === 'ST' ? ['', 'E', 'W'] : ['']) names.add((d ? d + '  ' : '') + t[0] + ' ' + ty);
    }
    if (t[0] === '6' && type !== 'ST') names.add('AVE OF THE AMERICAS');
  } else {
    const base = t.join(' ');
    // The city data pads directions with two spaces ("E  HOUSTON ST").
    for (const d of dir ? [dir] : ['', 'E', 'W']) {
      const pre = d ? d + '  ' : '';
      names.add(pre + base);
      if (t.length === 1 || !(TYPES.has(t.at(-1)) || TYPES.has(t[0]))) for (const ty of ['ST', 'AVE', 'PL']) names.add(pre + base + ' ' + ty);
    }
    if (t[0] === 'AVE') names.add('AVENUE ' + t.slice(1).join(' '));
  }
  return [...names];
}
export function splitIntersection(text) {
  const m = text.match(/^(.+?)\s*(?:\band\b|&|@|\bat\b)\s*(.+)$/i);
  return m && [m[1].trim(), m[2].trim()];
}
const BORO = { 1: 'Manhattan', 2: 'Bronx', 3: 'Brooklyn', 4: 'Queens', 5: 'Staten Island' };
export async function findIntersection(text) {
  const pair = splitIntersection(text);
  if (!pair) return [];
  const sets = pair.map(streetNames);
  if (sets.some(s => !s.length)) return [];
  const rows = await Promise.all(sets.map(async names => {
    const q = new URLSearchParams({ $select: 'the_geom,full_street_name,boroughcode', $limit: '3000',
      $where: `full_street_name in (${names.map(n => `'${n}'`).join(',')})` });
    const r = await fetch('https://data.cityofnewyork.us/resource/inkn-q76z.json?' + q);
    if (!r.ok) throw new Error('Street lookup failed');
    return r.json();
  }));
  const best = {};
  const pts = r => r.the_geom ? r.the_geom.coordinates.flat() : [];
  for (const a of rows[0]) for (const b of rows[1]) {
    if (a.boroughcode !== b.boroughcode || a.full_street_name === b.full_street_name) continue;
    for (const p of pts(a)) for (const q of pts(b)) {
      const d = dist(p, q);
      if (d < 25 && (!best[a.boroughcode] || d < best[a.boroughcode].d)) best[a.boroughcode] = { d, at: p, a: a.full_street_name, b: b.full_street_name };
    }
  }
  return Object.entries(best).sort(([x], [y]) => x - y)
    .map(([boro, v]) => ({ name: `${tidy(v.a)} & ${tidy(v.b)}`, detail: BORO[boro], at: v.at }));
}
export const tidy = s => s.replace(/\s+/g, ' ').toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()).replace(/\b(F D R|Fdr)\b/, 'FDR').replace('Ave Of The Americas', '6 Ave');

/* ---------- Place search ---------- */
const inArea = ([x, y]) => x > -74.12 && x < -73.70 && y > 40.55 && y < 40.92;
const plain = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
let saved = []; // your key stops
export const savePlaces = stops => { saved = stops; };
// Stops travel to your phone in the part of the link after "#", which is never sent to the web host.
export function stopsFromLink(hash) {
  const m = hash.match(/^#stops=([\w-]+)$/);
  if (!m) return null;
  try {
    const bytes = Uint8Array.from(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    const list = JSON.parse(new TextDecoder().decode(bytes));
    return list.every(s => typeof s.name === 'string' && s.at.length === 2 && s.at.every(Number.isFinite)) ? list : null;
  } catch { return null; }
}
export async function searchPlaces(text) {
  const want = plain(text), exact = saved.find(s => plain(s.name) === want);
  if (exact) return [exact];
  const mine = want ? saved.filter(s => [s.name, ...(s.detail || '').split(', ')].some(part => plain(part).startsWith(want))) : [];
  const photon = async () => {
    const q = new URLSearchParams({ q: text, lat: '40.735', lon: '-73.985', limit: '8', lang: 'en', bbox: '-74.12,40.55,-73.70,40.92' });
    const r = await fetch('https://photon.komoot.io/api/?' + q);
    if (!r.ok) throw new Error('Place search failed');
    return (await r.json()).features.map(f => {
      const p = f.properties, addr = [p.housenumber, p.street].filter(Boolean).join(' ');
      return { name: p.name || addr, detail: [p.name && addr, p.district || p.city].filter(Boolean).join(', '), at: f.geometry.coordinates };
    });
  };
  const address = async () => { // the city's own address list; best for house numbers
    if (!/^\d+\s+\S+/.test(text)) return [];
    const r = await fetch('https://geosearch.planninglabs.nyc/v2/search?' + new URLSearchParams({ text, size: '3' }));
    if (!r.ok) throw new Error('Address search failed');
    return (await r.json()).features.map(f => ({ name: tidy(f.properties.name), detail: f.properties.borough || '', at: f.geometry.coordinates }));
  };
  const results = await Promise.allSettled([findIntersection(text), address(), photon()]);
  if (!mine.length && results.every(r => r.status === 'rejected')) throw new Error('Search is unavailable right now');
  const kept = [];
  return [...mine, ...results.flatMap(r => r.status === 'fulfilled' ? r.value : [])].filter(p =>
    p.name && inArea(p.at) && !kept.some(k => k.name === p.name && dist(k.at, p.at) < 150) && kept.push(p)).slice(0, 7);
}

/* ---------- Opening a leg in another map app ---------- */
const ll = p => p[1].toFixed(6) + ',' + p[0].toFixed(6);
// On a phone the start is left out so the app uses your live location, which voice guidance
// needs. On a computer there is no useful live location, so the start is filled in.
export function appleLink(from, to, mode, onPhone) {
  return 'https://maps.apple.com/directions?' + (onPhone ? '' : `source=${ll(from)}&`) + `destination=${ll(to)}&mode=${mode === 'bike' ? 'cycling&avoid=busy-roads' : 'walking'}`;
}
// Google accepts stops on the way, so two points on the best stretches hold it to our route.
// Apple rejects cycling directions that have stops.
export function googleLink(from, to, mode, onPhone, via = []) {
  return 'https://www.google.com/maps/dir/?api=1' + (onPhone ? '' : `&origin=${ll(from)}`) + `&destination=${ll(to)}`
    + (via.length ? '&waypoints=' + via.map(ll).join('%7C') : '') + `&travelmode=${mode === 'bike' ? 'bicycling' : 'walking'}`;
}
export function guidePoints(route) {
  const safe = route.parts.map((p, i) => ({ ...p, i })).filter(p => /greenway|protected/.test(p.type) && p.length > 250);
  return safe.sort((a, b) => b.length - a.length).slice(0, 2).sort((a, b) => a.i - b.i).map(p => {
    let run = 0; // the point halfway along
    for (let k = 1; k < p.coords.length; k++) { run += dist(p.coords[k - 1], p.coords[k]); if (run >= p.length / 2) return p.coords[k]; }
    return p.coords.at(-1);
  });
}
