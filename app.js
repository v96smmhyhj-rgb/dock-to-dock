import * as core from './core.js';
import { loadNetwork, planTrip } from './router.js';
const $ = id => document.getElementById(id);
const GBFS = 'https://gbfs.citibikenyc.com/gbfs/en/';
const onPhone = /iPhone|iPad|Android/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
const state = { from: null, to: null, stations: [], net: null, plan: null, chosen: 0, forced: {} };
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const n = (count, thing) => `${count} ${thing}${count === 1 ? '' : 's'}`;
const mins = s => Math.max(1, Math.round(s / 60)) + ' min';
const miles = m => m < 160 ? Math.round(m * 3.281 / 10) * 10 + ' ft' : (m / 1609.34).toFixed(1) + ' mi';
const fc = features => ({ type: 'FeatureCollection', features });
const line = (coordinates, properties = {}) => ({ type: 'Feature', properties, geometry: { type: 'LineString', coordinates } });
const point = (coordinates, properties = {}) => ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates } });
const say = t => { $('status').textContent = t; };

/* Map */
const map = new maplibregl.Map({ container: 'map', style: 'https://tiles.openfreemap.org/styles/dark', center: [-73.978, 40.725], zoom: 12.6, attributionControl: { compact: true } });
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true }), 'top-right');
const mapReady = new Promise(r => map.on('load', r)).then(() => {
  for (const s of ['lanes', 'docks', 'walk', 'route', 'ends']) map.addSource(s, { type: 'geojson', data: fc([]) });
  const round = { 'line-cap': 'round', 'line-join': 'round' };
  map.addLayer({ id: 'lanes', type: 'line', source: 'lanes', paint: { 'line-color': ['case', ['get', 'safe'], '#3f8f83', '#2f5563'], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 16, 3] } });
  map.addLayer({ id: 'docks', type: 'circle', source: 'docks', minzoom: 13.5, paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 13.5, 2, 17, 7], 'circle-color': ['case', ['get', 'usable'], '#c9d6d6', '#56666b'] } });
  map.addLayer({ id: 'route-edge', type: 'line', source: 'route', layout: round, paint: { 'line-color': '#0b1416', 'line-width': 11 } });
  map.addLayer({ id: 'route', type: 'line', source: 'route', filter: ['get', 'safe'], layout: round, paint: { 'line-color': '#ff6f3f', 'line-width': 6 } });
  map.addLayer({ id: 'route-open', type: 'line', source: 'route', filter: ['!', ['get', 'safe']], layout: round, paint: { 'line-color': '#ff6f3f', 'line-width': 5, 'line-dasharray': [0.1, 1.7] } });
  map.addLayer({ id: 'walk', type: 'line', source: 'walk', paint: { 'line-color': '#eef4f3', 'line-width': 2.5, 'line-dasharray': [1.5, 1.2] } });
  map.addLayer({ id: 'ends', type: 'circle', source: 'ends', paint: { 'circle-radius': ['case', ['get', 'dock'], 7, 9], 'circle-color': ['case', ['get', 'dock'], '#eef4f3', '#ff6f3f'], 'circle-stroke-color': '#0b1416', 'circle-stroke-width': 3 } });
  map.addLayer({ id: 'ends-label', type: 'symbol', source: 'ends', layout: { 'text-field': ['get', 'label'], 'text-font': ['Noto Sans Bold'], 'text-size': 13, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-variable-anchor': ['top', 'bottom', 'left', 'right'], 'text-radial-offset': 1 }, paint: { 'text-color': '#eef4f3', 'text-halo-color': '#0b1416', 'text-halo-width': 2 } });
  map.on('click', 'docks', e => {
    const p = e.features[0].properties;
    new maplibregl.Popup({ closeButton: false }).setLngLat(e.features[0].geometry.coordinates)
      .setDOMContent(el('div', {}, el('strong', { textContent: p.name }), el('small', { textContent: `${n(p.bikes, 'bike')}, ${n(p.docks, 'open dock')}` }))).addTo(map);
  });
});
const paint = async (src, features) => { await mapReady; map.getSource(src).setData(fc(features)); };
const getJson = async url => { const r = await fetch(url); if (!r.ok) throw new Error('Could not load ' + url); return r.json(); };

/* Data */
let info;
async function refreshDocks() {
  info ||= await getJson(GBFS + 'station_information.json');
  state.stations = core.mergeStations(info, await getJson(GBFS + 'station_status.json'));
  paint('docks', state.stations.map(s => point(s.at, { name: s.name, bikes: s.bikes, docks: s.docks, usable: s.renting && s.returning })));
  const drop = state.plan && state.stations.find(s => s.id === state.plan.options[state.chosen].drop.id);
  if (state.plan && !(drop?.returning && drop.docks)) {
    $('alert').replaceChildren('Your drop-off dock just filled up. ', el('button', { type: 'button', textContent: 'Find another', onclick: () => { delete state.forced.dropId; plan(); } }));
    $('alert').hidden = false;
  }
}
const docksReady = refreshDocks();
setInterval(() => refreshDocks().catch(() => say('Dock counts could not refresh, so they may be out of date.')), 60000);
const netReady = getJson('network.json').then(raw => {
  state.net = loadNetwork(raw);
  const best = e => Math.min(...e.cls.filter(Boolean), 9);
  paint('lanes', state.net.edges.filter(e => best(e) <= 3).map(e => line(e.line, { safe: best(e) <= 2 })));
});
for (const p of [docksReady, netReady]) p.catch(e => say(e.message + '. Reload to try again.'));

/* Search: Enter takes the top match; a blank start means where you are now. */
const locate = () => new Promise((ok, no) => navigator.geolocation.getCurrentPosition(
  p => ok({ name: 'My location', at: [p.coords.longitude, p.coords.latitude] }), () => no(new Error('I can’t see your location, so type a start.')), { enableHighAccuracy: true, timeout: 10000 }));
async function choose(end, place) {
  state[end] = place; state.forced = {};
  $(end).value = place.name;
  $('r-' + end).replaceChildren();
  side = end === 'from' && !state.to ? 'to' : side;
  showStops(!state.to);
  if (state.to && !state.from && !$('from').value.trim()) {
    say('Finding you…');
    try { state.from = await locate(); $('from').value = state.from.name; } catch (e) { say('I can’t see your location. Pick a start below, or type one.'); side = 'from'; showStops(true); return; }
  }
  if (state.from && state.to) plan();
}
for (const side of ['from', 'to']) {
  let timer, turn = 0;
  const search = async take => {
    const text = $(side).value.trim(), mine = ++turn;
    if (text.length < 3) return $('r-' + side).replaceChildren();
    if (take) say(`Looking up ${text}…`);
    try {
      const found = await core.searchPlaces(text);
      if (mine !== turn) return;
      say('');
      if (!found.length) return say(`Nothing found for “${text}”. Try the address or two cross streets.`);
      if (take) return choose(side, found[0]);
      $('r-' + side).replaceChildren(...found.map(p => el('button', { type: 'button', onclick: () => { turn++; choose(side, p); } }, p.name, el('small', { textContent: p.detail }))));
    } catch (e) { if (mine === turn) say(e.message); }
  };
  $(side).addEventListener('input', () => { state[side] = null; turn++; clearTimeout(timer); timer = setTimeout(search, 400); });
  $(side).addEventListener('focus', () => { $(side).select(); pickFor(side); });
  $('f-' + side).addEventListener('submit', e => { e.preventDefault(); clearTimeout(timer); if (!state[side]) search(true); $(side).blur(); });
}
$('here').onclick = async () => { say('Finding you…'); try { const p = await locate(); say(''); choose('from', p); } catch (e) { say(e.message); } };
/* Your key stops: kept on this device, first loaded from a setup link or my-stops.json. */
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private browsing */ } } };
let stops = [], side = 'to', editing = false;
const pickFor = end => { side = end; showStops(true); };
const keep = () => { store.set('stops', JSON.stringify(stops)); core.savePlaces(stops); showStops(); };
function showStops(open = !state.plan) {
  $('stops').hidden = !open || !stops.length;
  $('stops-title').textContent = side === 'from' ? 'Start from' : 'Go to';
  $('edit').textContent = editing ? 'Done' : 'Edit';
  $('edit').setAttribute('aria-pressed', editing);
  $('stop-list').replaceChildren(...stops.map(s => {
    const b = el('button', { type: 'button', className: 'stop', onclick: () => {
      if (editing) { stops = stops.filter(x => x !== s); editing = stops.length > 0; keep(); } else choose(side, s);
    } }, el('span', {}, s.name, el('small', { textContent: s.detail || '' })), el('span', { className: 'act', textContent: editing ? 'Remove' : '' }));
    return b;
  }));
}
$('edit').onclick = () => { editing = !editing; showStops(true); };
(async () => {
  const linked = core.stopsFromLink(location.hash);
  if (linked && store.get('link') !== location.hash) { stops = linked; store.set('link', location.hash); return keep(); }
  const had = store.get('stops');
  if (had) stops = JSON.parse(had);
  else { const r = await fetch('my-stops.json'); if (r.ok) stops = await r.json(); }
  core.savePlaces(stops); showStops();
})().catch(() => {});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

/* Trip */
async function plan() {
  side = 'to'; showStops(false);
  const { from, to } = state;
  $('alert').hidden = true;
  say('Planning…');
  try {
    await Promise.all([docksReady, netReady]);
    if (from !== state.from || to !== state.to) return;
    state.plan = planTrip(state.net, state.stations, from.at, to.at, state.forced);
    state.chosen = 0;
    const quicker = state.plan.walkOnly <= state.plan.options[0].total;
    say(quicker ? `It’s quicker to walk: about ${mins(state.plan.walkOnly)}.` : '');
    render();
  } catch (e) {
    state.plan = null; say(e.message); $('result').replaceChildren();
    for (const s of ['route', 'walk', 'ends']) paint(s, []);
  }
}
const pct = v => Math.round(v * 100) + '%';
const TURN = { start: 'Start', left: 'Left', right: 'Right', straight: 'Onto' };
function render() {
  const saveStop = stops.some(s => s.name === state.to.name) ? '' : el('button', { type: 'button', className: 'map', textContent: `Save ${state.to.name} to my stops`, onclick: e => { stops.push({ name: state.to.name, detail: state.to.detail || '', at: state.to.at }); keep(); e.target.remove(); say('Saved to your stops.'); } });
  const { options, picks, drops } = state.plan, r = options[state.chosen], { from, to } = state;
  const out = (label, cls, href) => el('a', { className: cls, target: '_blank', rel: 'noopener', href, textContent: label });
  const swap = (title, list, current, key, count) => el('details', {}, el('summary', { textContent: title }),
    ...list.filter(s => s.id !== current.id).slice(0, 7).map(s => el('button', { type: 'button', className: 'swap', onclick: () => { state.forced[key] = s.id; plan(); } }, s.name, el('small', { textContent: `${mins(s.walk)} walk, ${count(s)}` }))));
  const leg = (title, note, ...rest) => el('div', { className: 'leg' }, el('strong', { textContent: title }), el('small', { textContent: note }), ...rest);
  const walkLinks = (a, b) => el('div', { className: 'row' }, out('Apple Maps', 'map', core.appleLink(a, b, 'walk', onPhone)), out('Google Maps', 'map', core.googleLink(a, b, 'walk', onPhone)));
  $('result').replaceChildren(
    el('div', { className: 'big', textContent: mins(r.total) }),
    el('small', { textContent: `${mins(r.seconds)} riding, ${miles(r.length)}, dock at ${r.drop.name}` }),
    out('Ride to the dock in Apple Maps', 'go', core.appleLink(r.pick.at, r.drop.at, 'bike', onPhone)),
    el('ol', { className: 'streets' }, ...r.steps.map(s => el('li', {}, el('b', { textContent: TURN[s.turn] }), s.name, el('small', { textContent: miles(s.length) })))),
    el('div', { className: 'row' }, out('Google Maps, held to this route', 'map', core.googleLink(r.pick.at, r.drop.at, 'bike', onPhone, core.guidePoints(r))), saveStop),
    options.length > 1 ? el('h2', { textContent: 'Other ways to go' }) : '',
    ...(options.length > 1 ? options.map((o, i) => {
      const b = el('button', { type: 'button', className: 'card option', onclick: () => { state.chosen = i; render(); } }, el('span', { className: 'dot', textContent: 'ABC'[i] }),
        el('span', {}, el('div', { className: 'big', textContent: mins(o.total) }), el('small', { textContent: 'via ' + [...o.steps].sort((a, b) => b.length - a.length).slice(0, 3).map(s => s.name).join(', ') }),
          el('div', { className: 'chips' }, el('span', { className: 'safe', textContent: pct(o.safeShare) + ' protected' }), o.carFree > 0.05 ? el('span', { textContent: pct(o.carFree) + ' car-free' }) : '', el('span', { textContent: { safest: 'Safest', balanced: 'Balanced', fastest: 'Quickest' }[o.style] }))));
      b.setAttribute('aria-pressed', i === state.chosen);
      return b;
    }) : [el('div', { className: 'chips' }, el('span', { className: 'safe', textContent: pct(r.safeShare) + ' protected' }), el('span', { textContent: pct(r.carFree) + ' car-free' }), el('span', { textContent: 'Safest and quickest' }))]),
    el('h2', { textContent: 'Docks and walking' }),
    el('div', { className: 'card' },
      leg(`Pick up at ${r.pick.name}`, `${mins(r.pick.walk)} walk, ${n(r.pick.bikes, 'bike')}`, walkLinks(from.at, r.pick.at), swap('Change pickup dock', picks, r.pick, 'pickId', s => n(s.bikes, 'bike'))),
      leg(`Drop off at ${r.drop.name}`, `${n(r.drop.docks, 'open dock')}, then ${mins(r.drop.walk)} walk to ${to.name}`, walkLinks(r.drop.at, to.at), swap('Change drop-off dock', drops, r.drop, 'dropId', s => n(s.docks, 'open dock')))),
    el('small', { className: 'key' }, el('i'), 'Protected or car-free', el('i', { className: 'dash' }), 'Other streets'));
  const safe = t => t === 'greenway' || t === 'protected';
  paint('route', r.parts.map(p => line(p.coords, { safe: safe(p.type) })));
  paint('walk', [line(r.walkOut), line(r.walkIn)]);
  paint('ends', [point(from.at, { label: 'Start', dock: false }), point(r.pick.at, { label: 'Pick up', dock: true }), point(r.drop.at, { label: 'Drop off', dock: true }), point(to.at, { label: to.name, dock: false })]);
  const b = new maplibregl.LngLatBounds();
  [...r.coords, from.at, to.at].forEach(c => b.extend(c));
  map.fitBounds(b, { padding: { top: 50, left: 50, right: 60, bottom: 60 }, duration: 600 });
}
