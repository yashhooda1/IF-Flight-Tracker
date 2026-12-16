/* Infinite Flight Tracker — frontend.
   Talks only to this app's /api/* routes; the API key stays on the server. */

const REFRESH_MS = 15000;

const state = {
  sessionId: null,
  flights: [],
  atc: [],
  world: [],
  selectedFlightId: null,
  followSelection: false,
  timer: null,
  countdown: REFRESH_MS / 1000,
};

const $ = (sel) => document.querySelector(sel);

// ------------------------------------------------------------------- helpers
async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try { detail = (await res.json()).detail || detail; } catch (_) {}
    throw new Error(detail);
  }
  return res.json();
}

const fmt = {
  alt: (v) => (v == null ? '—' : Math.round(v).toLocaleString() + ' ft'),
  spd: (v) => (v == null ? '—' : Math.round(v) + ' kts'),
  vs: (v) => (v == null ? '—' : (v > 0 ? '+' : '') + Math.round(v) + ' fpm'),
  deg: (v) => (v == null ? '—' : Math.round(v) + '°'),
  hrs: (v) => (v == null ? '—' : v.toFixed(1) + ' h'),
  date: (s) => (s ? new Date(s.replace(' ', 'T').replace('Z', 'Z')).toLocaleString() : '—'),
};

function phaseColor(f) {
  if ((f.altitude || 0) < 1000) return '#8b98a8';        // ground / pattern
  if ((f.verticalSpeed || 0) > 300) return '#46d17f';    // climbing
  if ((f.verticalSpeed || 0) < -300) return '#ffb454';   // descending
  return '#4ea1ff';                                      // cruise
}

// ---------------------------------------------------------------------- map
const map = L.map('map', { zoomControl: false, worldCopyJump: true }).setView([25, 5], 3);
L.control.zoom({ position: 'bottomright' }).addTo(map);

const darkBase = L.tileLayer(
  'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
  { attribution: 'Tiles &copy; Esri · flight data: Infinite Flight Live API', maxZoom: 16 }
).addTo(map);
const satelliteBase = L.tileLayer(
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  { attribution: 'Imagery &copy; Esri · flight data: Infinite Flight Live API', maxZoom: 18 }
);

// Weather overlays — served through our backend so the OWM key stays private.
const wxLayer = (layer) => L.tileLayer('/api/wxtile/' + layer + '/{z}/{x}/{y}.png',
  { opacity: 0.6, maxZoom: 18 });
const wxClouds = wxLayer('clouds');
const wxPrecip = wxLayer('precipitation');
const wxWind = wxLayer('wind');
const wxTemp = wxLayer('temp');

// ------------------------------------------------------------------ live radar
// RainViewer's public radar mosaic: keyless, a new frame every ~10 minutes,
// native zoom up to 7 (Leaflet stretches it past that). The tile URL changes with
// each frame, so we look up the newest one when the layer is switched on and
// every few minutes while it stays on.
const RADAR_INDEX = 'https://api.rainviewer.com/public/weather-maps.json';
const RADAR_REFRESH_MS = 5 * 60 * 1000;
const BLANK_TILE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const radar = { url: null, timer: null };

// Satellite clouds get their own pane in a "screen" blend, so the dark (warm,
// clear-sky) parts of the infrared image drop away and only the bright cloud
// tops show over the map. Radar and rain/snow/ice sit in a pane above them.
map.createPane('cloudPane');
Object.assign(map.getPane('cloudPane').style, { zIndex: 250, mixBlendMode: 'screen', pointerEvents: 'none' });
map.createPane('precipPane');
Object.assign(map.getPane('precipPane').style, { zIndex: 260, pointerEvents: 'none' });

const radarLayer = L.tileLayer(BLANK_TILE, {
  opacity: 0.7, maxNativeZoom: 7, maxZoom: 18, pane: 'precipPane',
  attribution: 'Radar &copy; <a href="https://www.rainviewer.com/" target="_blank" rel="noopener">RainViewer</a>',
});

async function updateRadarFrame() {
  try {
    const res = await fetch(RADAR_INDEX, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    const frames = (j.radar && j.radar.past) || [];
    const last = frames[frames.length - 1];
    if (!last || !j.host) return;
    // 256px tiles, colour scheme 2 (Universal Blue), smoothed, snow shown apart.
    const url = j.host + last.path + '/256/{z}/{x}/{y}/2/1_1.png';
    if (url === radar.url) return;
    radar.url = url;
    radarLayer.setUrl(url);
    sync3dOverlays();
  } catch (_) {
    // Radar is a nice-to-have; leave the last good frame (or nothing) on screen.
  }
}

radarLayer.on('add', () => {
  updateRadarFrame();
  sync3dOverlays();
  clearInterval(radar.timer);
  radar.timer = setInterval(updateRadarFrame, RADAR_REFRESH_MS);
});
radarLayer.on('remove', () => {
  clearInterval(radar.timer);
  radar.timer = null;
  sync3dOverlays();
});

// ------------------------------------------------------- live satellite clouds
// NASA GIBS infrared (band 13) from three geostationary satellites: GOES-East
// (Americas, Atlantic), GOES-West (Pacific) and Himawari (Asia, Australia).
// Keyless, a new image about every 10 minutes. GIBS has no Meteosat feed, so
// Europe, Africa and the Indian Ocean stay clear.
const GIBS_WMS = 'https://gibs.earthdata.nasa.gov/wms/epsg3857/best/wms.cgi';
const IR_LAYERS = [
  'GOES-East_ABI_Band13_Clean_Infrared',
  'GOES-West_ABI_Band13_Clean_Infrared',
  'Himawari_AHI_Band13_Clean_Infrared',
];
const CLOUD_REFRESH_MS = 10 * 60 * 1000;
const clouds = { ts: Math.floor(Date.now() / CLOUD_REFRESH_MS), timer: null };
const cloudBucket = () => Math.floor(Date.now() / CLOUD_REFRESH_MS);

const cloudSats = IR_LAYERS.map((id, i) => L.tileLayer.wms(GIBS_WMS, {
  layers: id, format: 'image/png', transparent: true, version: '1.3.0',
  pane: 'cloudPane', opacity: 0.85, maxZoom: 18, ts: cloudBucket(),
  attribution: i ? '' : 'Clouds &copy; <a href="https://earthdata.nasa.gov/gibs" target="_blank" rel="noopener">NASA GIBS</a>',
}));
const cloudLayer = L.layerGroup(cloudSats);

// The newest image always sits at the same URL, so a 10-minute bucket in the
// query string is what makes the browser fetch a fresh one.
function refreshClouds() {
  const ts = cloudBucket();
  if (ts === clouds.ts) return;
  clouds.ts = ts;
  cloudSats.forEach((l) => l.setParams({ ts }));
  sync3dOverlays();
}
cloudLayer.on('add', () => {
  refreshClouds();
  clearInterval(clouds.timer);
  clouds.timer = setInterval(refreshClouds, 60 * 1000);
  sync3dOverlays();
});
cloudLayer.on('remove', () => {
  clearInterval(clouds.timer);
  clouds.timer = null;
  sync3dOverlays();
});

// ----------------------------------------------- rain / snow / ice (US only)
// Precipitation type from NOAA's HRRR model, tiled by the Iowa Environmental
// Mesonet: rain, snow, freezing rain and ice each get their own colour ramp.
// HRRR runs hourly and IEM has each run up about 1h50 after it starts, so we
// ask for the run two hours back at the 15-minute forecast step nearest now.
// Covers the lower 48 only.
const PTYPE_REFRESH_MS = 5 * 60 * 1000;
const PTYPE_BOUNDS = [[20, -135], [53, -59]];
const PTYPE_LEGEND = 'https://mesonet.agron.iastate.edu/GIS/legends/REFP.png';
const ptype = { url: null, timer: null };

function ptypeUrl(now = new Date()) {
  const run = new Date(now.getTime() - 2 * 3600 * 1000);
  run.setUTCMinutes(0, 0, 0);
  const step = Math.floor((now - run) / 60000 / 15) * 15;
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = run.getUTCFullYear() + pad(run.getUTCMonth() + 1) + pad(run.getUTCDate())
    + pad(run.getUTCHours()) + '00';
  return 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/hrrr::REFP-F'
    + pad(step, 4) + '-' + stamp + '/{z}/{x}/{y}.png';
}

const ptypeLayer = L.tileLayer(BLANK_TILE, {
  opacity: 0.75, maxNativeZoom: 9, maxZoom: 18, pane: 'precipPane',
  bounds: L.latLngBounds(PTYPE_BOUNDS),
  attribution: 'Rain/snow/ice: NOAA HRRR via <a href="https://mesonet.agron.iastate.edu/" target="_blank" rel="noopener">IEM</a>',
});

function updatePtype() {
  const url = ptypeUrl();
  if (url === ptype.url) return;
  ptype.url = url;
  ptypeLayer.setUrl(url);
  sync3dOverlays();
}
ptypeLayer.on('add', () => {
  updatePtype();
  sync3dOverlays();
  clearInterval(ptype.timer);
  ptype.timer = setInterval(updatePtype, PTYPE_REFRESH_MS);
});
ptypeLayer.on('remove', () => {
  clearInterval(ptype.timer);
  ptype.timer = null;
  sync3dOverlays();
});

L.control.layers(
  { 'Dark map': darkBase, 'Satellite': satelliteBase },
  {
    'Live radar': radarLayer,
    'Rain · snow · ice (US)': ptypeLayer,
    'Live clouds (satellite)': cloudLayer,
    'Cloud cover (forecast)': wxClouds,
    'Precipitation': wxPrecip,
    'Wind': wxWind,
    'Temperature': wxTemp,
  },
  { position: 'bottomleft', collapsed: false }
).addTo(map);

// ------------------------------------------------------------ weather legend
// Shows a key for whichever live weather layers are switched on. Colours for
// the radar are RainViewer's Universal Blue table (rain and snow ramps).
const RADAR_RAIN = ['#cec087', '#00a3e0', '#005588', '#ffaa00', '#c10000', '#ff77ff'];
const RADAR_SNOW = ['#bfffff', '#7fbfff', '#4f8fff', '#2f6fff', '#0f4fff', '#002fff'];
const legend = L.control({ position: 'bottomleft' });
legend.onAdd = () => {
  const box = L.DomUtil.create('div', 'wxlegend hidden');
  L.DomEvent.disableClickPropagation(box);
  L.DomEvent.disableScrollPropagation(box);
  return box;
};
legend.addTo(map);

const ramp = (colors) =>
  '<span class="ramp" style="background:linear-gradient(90deg,' + colors.join(',') + ')"></span>';

function renderLegend() {
  const rows = [];
  if (map.hasLayer(radarLayer)) {
    rows.push('<div class="lgrow"><b>Live radar</b>'
      + '<span class="lgname">Rain</span>' + ramp(RADAR_RAIN)
      + '<span class="lgname">Snow</span>' + ramp(RADAR_SNOW)
      + '<span class="lglbl"><span>light</span><span>heavy</span></span></div>');
  }
  if (map.hasLayer(ptypeLayer)) {
    rows.push('<div class="lgrow"><b>Rain · snow · ice (US)</b>'
      + '<img src="' + PTYPE_LEGEND + '" alt="Rain, snow, freezing rain and ice colour key">'
      + '<span class="lglbl"><span>HRRR model, near now</span><span>lower 48</span></span></div>');
  }
  if (map.hasLayer(cloudLayer)) {
    rows.push('<div class="lgrow"><b>Live clouds</b>' + ramp(['#2a3440', '#9aa4ae', '#ffffff'])
      + '<span class="lglbl"><span>low / thin</span><span>high / thick</span></span></div>');
  }
  const box = legend.getContainer();
  box.innerHTML = rows.join('');
  box.classList.toggle('hidden', !rows.length);
}
map.on('overlayadd overlayremove', renderLegend);

const flightLayer = L.layerGroup().addTo(map);
const atcLayer = L.layerGroup().addTo(map);
const airportLayer = L.layerGroup().addTo(map);
const routeLayer = L.layerGroup().addTo(map);
const markers = new Map(); // flightId -> marker

// --------------------------------------------------------- day / night overlay
// Solar terminator: shade the half of the globe currently in darkness.
const nightLayer = L.layerGroup().addTo(map);

function solarDeclination(d) {
  const start = Date.UTC(d.getUTCFullYear(), 0, 0);
  const day = (d - start) / 864e5;
  return -23.44 * Math.cos(((2 * Math.PI) / 365) * (day + 10));
}

function drawTerminator() {
  nightLayer.clearLayers();
  const now = new Date();
  const dec = solarDeclination(now);
  // Subsolar longitude from UTC time.
  const utcHours = now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;
  const subsolarLon = -15 * (utcHours - 12);
  const decRad = (dec * Math.PI) / 180;

  const pts = [];
  for (let lon = -180; lon <= 180; lon += 2) {
    const hourAngle = ((lon - subsolarLon) * Math.PI) / 180;
    // Latitude where the sun is exactly on the horizon for this longitude.
    let lat = Math.atan(-Math.cos(hourAngle) / Math.tan(decRad)) * 180 / Math.PI;
    pts.push([lat, lon]);
  }
  // Close the polygon over whichever pole is in darkness.
  const nightPole = dec > 0 ? -90 : 90;
  pts.push([nightPole, 180], [nightPole, -180]);

  L.polygon(pts, {
    stroke: false, fillColor: '#000', fillOpacity: 0.32, interactive: false,
  }).addTo(nightLayer);
}
drawTerminator();
setInterval(drawTerminator, 60000); // nudge the line once a minute

function planeIcon(f, selected) {
  const color = selected ? '#ffffff' : phaseColor(f);
  const size = selected ? 26 : 20;
  const svg =
    '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" ' +
    'style="transform: rotate(' + (f.track || 0) + 'deg);">' +
    '<path fill="' + color + '" d="M12 2c.6 0 1 .9 1 2v5.2l8 4.4v2l-8-2.4v4.5l2.6 1.8v1.6L12 20l-3.6.9v-1.6L11 17.7v-4.5L3 15.6v-2l8-4.4V4c0-1.1.4-2 1-2z"/>' +
    '</svg>';
  return L.divIcon({ className: 'plane-icon', html: svg, iconSize: [size, size],
                     iconAnchor: [size / 2, size / 2] });
}

// ------------------------------------------------------------------ loading
async function loadSessions() {
  const sessions = await api('/api/sessions');
  const sel = $('#serverSelect');
  sel.innerHTML = '';
  sessions.forEach((s) => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name + ' (' + s.userCount + ')';
    sel.appendChild(opt);
  });
  const expert = sessions.find((s) => /expert/i.test(s.name));
  state.sessionId = (expert || sessions[0]).id;
  sel.value = state.sessionId;
}

async function refresh() {
  if (!state.sessionId) return;
  try {
    const [flights, atc, world] = await Promise.all([
      api('/api/sessions/' + state.sessionId + '/flights'),
      api('/api/sessions/' + state.sessionId + '/atc').catch(() => ({ facilities: [], airports: [] })),
      api('/api/sessions/' + state.sessionId + '/world').catch(() => []),
    ]);
    state.flights = flights.flights || [];
    state.atc = atc.airports || [];
    state.world = Array.isArray(world) ? world : [];
    renderFlights();
    renderAtc();
    renderAirports();
    if (state.selectedFlightId) renderDetail(findFlight(state.selectedFlightId));
    $('#status').textContent = state.flights.length + ' flights · updated ' +
      new Date().toLocaleTimeString();
    $('#status').classList.remove('err', 'warming');
  } catch (err) {
    // A blip (e.g. the instance briefly napping) shouldn't look fatal — say so
    // gently and retry on a short timer instead of the full interval.
    $('#status').textContent = 'reconnecting…';
    $('#status').classList.add('warming');
    $('#status').classList.remove('err');
    state.countdown = 4;
    return;
  }
  state.countdown = REFRESH_MS / 1000;
}

const findFlight = (id) => state.flights.find((f) => f.flightId === id);

function filteredFlights() {
  const q = $('#flightSearch').value.trim().toLowerCase();
  if (!q) return state.flights;
  return state.flights.filter((f) =>
    (f.callsign || '').toLowerCase().includes(q) ||
    (f.username || '').toLowerCase().includes(q) ||
    (f.virtualOrganization || '').toLowerCase().includes(q));
}

// ---------------------------------------------------------------- rendering
function renderFlights() {
  const visible = filteredFlights();
  const seen = new Set();

  visible.forEach((f) => {
    seen.add(f.flightId);
    const selected = f.flightId === state.selectedFlightId;
    let m = markers.get(f.flightId);
    if (m) {
      m.setLatLng([f.latitude, f.longitude]);
      m.setIcon(planeIcon(f, selected));
    } else {
      m = L.marker([f.latitude, f.longitude], { icon: planeIcon(f, selected) });
      m.on('click', () => selectFlight(f.flightId));
      m.addTo(flightLayer);
      markers.set(f.flightId, m);
    }
    m.bindTooltip(
      (f.callsign || 'n/a') + ' · ' + fmt.alt(f.altitude),
      { direction: 'top', offset: [0, -10] }
    );
  });

  for (const [id, m] of markers) {
    if (!seen.has(id)) { flightLayer.removeLayer(m); markers.delete(id); }
  }

  const list = $('#flightList');
  list.innerHTML = '';
  visible.slice(0, 300).forEach((f) => {
    const li = document.createElement('li');
    if (f.flightId === state.selectedFlightId) li.className = 'sel';
    li.innerHTML =
      '<div class="row"><span class="callsign">' + esc(f.callsign || '—') +
      '</span><span class="sub mono">' + fmt.alt(f.altitude) + '</span></div>' +
      '<div class="row sub"><span>' + esc(f.username || 'unlinked account') +
      '</span><span>' + esc(f.aircraftName || '') + '</span></div>';
    li.onclick = () => { selectFlight(f.flightId); panTo(f); };
    list.appendChild(li);
  });
  $('#flightCount').textContent = visible.length + ' of ' + state.flights.length + ' flights';
  sync3dFlights();
}

function renderAtc() {
  atcLayer.clearLayers();
  const list = $('#atcList');
  list.innerHTML = '';
  let total = 0;

  state.atc.forEach((apt) => {
    total += apt.frequencies.length;
    const types = apt.frequencies.map((f) => f.typeName).join(' · ');
    if (apt.latitude != null) {
      L.marker([apt.latitude, apt.longitude], {
        icon: L.divIcon({ className: '', html: '<div class="atc-badge">' + esc(apt.icao) + '</div>',
                          iconSize: [null, null] }),
      }).bindPopup('<strong>' + esc(apt.icao) + '</strong><br>' +
        apt.frequencies.map((f) => esc(f.typeName) + ' — ' + esc(f.username || 'unknown')).join('<br>'))
        .addTo(atcLayer);
    }
    const li = document.createElement('li');
    li.innerHTML =
      '<div class="row"><span class="callsign">' + esc(apt.icao) + '</span>' +
      '<span class="tag atc">' + apt.frequencies.length + '</span></div>' +
      '<div class="sub">' + esc(types) + '</div>' +
      '<div class="sub">' + esc([...new Set(apt.frequencies.map((f) => f.username).filter(Boolean))].join(', ')) + '</div>';
    li.onclick = () => { focusMap(apt.latitude, apt.longitude, 9); showAtis(apt.icao); };
    list.appendChild(li);
  });

  $('#atcCount').textContent = total + ' open frequencies · ' + state.atc.length + ' airports';
}

function renderAirports() {
  airportLayer.clearLayers();
  const busy = state.world.filter((a) => (a.traffic || 0) > 0);

  // Map badges: the Live API only gives coordinates for ATC-staffed airports.
  busy.forEach((a) => {
    if (a.latitude == null || a.longitude == null) return;
    L.marker([a.latitude, a.longitude], {
      icon: L.divIcon({
        className: '',
        html: '<div class="apt-badge">' + esc(a.airportIcao) + ' &#8595;' +
              (a.inboundFlightsCount || 0) + ' &#8593;' + (a.outboundFlightsCount || 0) + '</div>',
        iconSize: [null, null],
      }),
    }).on('click', () => showAirport(a)).addTo(airportLayer);
  });

  // Everything else is reachable from the list.
  const list = $('#aptList');
  list.innerHTML = '';
  busy.slice(0, 40).forEach((a) => {
    const li = document.createElement('li');
    li.innerHTML =
      '<div class="row"><span class="callsign">' + esc(a.airportIcao || '—') + '</span>' +
      '<span class="sub mono">&#8595;' + (a.inboundFlightsCount || 0) +
      ' &#8593;' + (a.outboundFlightsCount || 0) + '</span></div>' +
      (a.atcFacilities.length
        ? '<div class="sub">' + esc(a.atcFacilities.map((f) => f.typeName).join(' · ')) + '</div>'
        : '<div class="sub">unstaffed</div>');
    li.onclick = () => showAirport(a);
    list.appendChild(li);
  });
}

async function showAirport(a) {
  if (a.latitude != null) focusMap(a.latitude, a.longitude, 9);
  openDetail(
    '<h2>' + esc(a.airportIcao) + '</h2>' +
    '<dl class="kv">' +
    kv('Inbound', a.inboundFlightsCount || 0) +
    kv('Outbound', a.outboundFlightsCount || 0) +
    kv('Open frequencies', a.atcFacilities.length) +
    '</dl>' +
    (a.atcFacilities.length
      ? '<div class="sub" style="margin-top:8px">' +
        a.atcFacilities.map((f) => esc(f.typeName) + ' — ' + esc(f.username || 'unknown')).join('<br>') +
        '</div>'
      : '') +
    '<div id="atisBox" class="sub" style="margin-top:10px">loading ATIS…</div>'
  );
  try {
    const r = await api('/api/sessions/' + state.sessionId + '/atis/' + a.airportIcao);
    const box = $('#atisBox');
    if (box) box.innerHTML = '<strong>ATIS</strong><br>' + esc(r.atis || 'No ATIS available.');
  } catch (_) {
    const box = $('#atisBox');
    if (box) box.textContent = 'No ATIS available.';
  }
}

async function showAtis(icao) {
  try {
    const r = await api('/api/sessions/' + state.sessionId + '/atis/' + icao);
    openDetail('<h2>' + esc(icao) + '</h2><div class="sub">ATIS</div><p>' +
      esc(r.atis || 'No ATIS available.') + '</p>');
  } catch (err) {
    openDetail('<h2>' + esc(icao) + '</h2><p class="err">' + esc(err.message) + '</p>');
  }
}

// ------------------------------------------------------------------ detail
function selectFlight(id) {
  state.selectedFlightId = id;
  renderFlights();
  const f = findFlight(id);
  if (f) { renderDetail(f); loadRoute(f); loadDestination(f); }
}

function panTo(f) {
  if (view3d.on) focusMap(f.latitude, f.longitude, 7);
  else map.setView([f.latitude, f.longitude], Math.max(map.getZoom(), 6));
}

function flightKv(f) {
  return kv('Aircraft', f.aircraftName || '—') +
    kv('Livery', f.liveryName || '—') +
    kv('Altitude', fmt.alt(f.altitude)) +
    kv('Ground speed', fmt.spd(f.speed)) +
    kv('Vertical speed', fmt.vs(f.verticalSpeed)) +
    kv('Track / heading', fmt.deg(f.track) + ' / ' + fmt.deg(f.heading)) +
    kv('Position', f.latitude.toFixed(3) + ', ' + f.longitude.toFixed(3)) +
    kv('Last report', fmt.date(f.lastReport));
}

function renderDetail(f) {
  if (!f) return;
  // On an auto-refresh of the same flight, update only the live numbers so the
  // destination, weather and flight plan already loaded below stay in place.
  const live = $('#flightKv');
  if (live && live.dataset.flight === String(f.flightId) &&
      !$('#detail').classList.contains('hidden')) {
    live.innerHTML = flightKv(f);
    return;
  }
  openDetail(
    '<h2>' + esc(f.callsign || 'Unknown callsign') + '</h2>' +
    '<div class="sub">' + esc(f.username || 'unlinked account') +
    (f.virtualOrganization ? ' · <span class="tag">' + esc(f.virtualOrganization) + '</span>' : '') +
    '</div>' +
    '<dl class="kv" id="flightKv" data-flight="' + esc(f.flightId) + '">' + flightKv(f) +
    '</dl>' +
    '<div id="destBox" class="destbox">loading destination…</div>' +
    '<div id="fpBox" class="sub" style="margin-top:10px">loading flight plan…</div>' +
    '<div class="pager"><button id="pilotFromFlight">Pilot logbook</button>' +
    '<button id="centreBtn">Centre map</button></div>'
  );
  $('#centreBtn').onclick = () => panTo(findFlight(f.flightId) || f);
  $('#pilotFromFlight').onclick = () => {
    switchTab('pilot');
    if (f.username) { $('#pilotName').value = f.username; $('#pilotForm').requestSubmit(); }
    else { $('#pilotResult').innerHTML = '<p class="err">This flight has no linked forum account.</p>'; }
  };
}

async function loadRoute(f) {
  routeLayer.clearLayers();
  const r3 = state.route3d = { flown: [], plan: [], dest: null };   // mirrored on the 3D globe
  sync3dRoute();
  const base = '/api/sessions/' + state.sessionId + '/flights/' + f.flightId;

  api(base + '/route').then((points) => {
    if (!Array.isArray(points) || !points.length) return;
    const latlngs = points.map((p) => [p.latitude, p.longitude]);
    L.polyline(latlngs, { color: '#4ea1ff', weight: 2, opacity: 0.85 }).addTo(routeLayer);
    r3.flown = latlngs;
    sync3dRoute();
  }).catch(() => {});

  api(base + '/flightplan').then((fp) => {
    const items = (fp && fp.flightPlanItems) || [];
    const pts = [];
    const walk = (nodes) => nodes.forEach((n) => {
      if (n.children && n.children.length) walk(n.children);
      else if (n.location && n.location.latitude) pts.push(n);
    });
    walk(items);
    if (pts.length > 1) {
      L.polyline(pts.map((p) => [p.location.latitude, p.location.longitude]),
        { color: '#ffb454', weight: 1.5, dashArray: '5,6', opacity: 0.9 }).addTo(routeLayer);
      pts.forEach((p) => L.circleMarker([p.location.latitude, p.location.longitude],
        { radius: 2.5, color: '#ffb454', fillOpacity: 1 })
        .bindTooltip(esc(p.identifier || p.name || '')).addTo(routeLayer));
      r3.plan = pts.map((p) => [p.location.latitude, p.location.longitude]);
      sync3dRoute();
    }
    const box = $('#fpBox');
    if (box) {
      box.innerHTML = pts.length
        ? '<strong>Flight plan</strong><br>' + esc(pts.map((p) => p.identifier || p.name).join(' → '))
        : 'No flight plan filed.';
    }
  }).catch(() => { const box = $('#fpBox'); if (box) box.textContent = 'No flight plan filed.'; });
}

// ------------------------------------------------------- destination + weather
const owmIcon = (code) =>
  code ? 'https://openweathermap.org/img/wn/' + code + '@2x.png' : null;

function localTime(tz) {
  if (!tz) return null;
  try {
    return new Intl.DateTimeFormat('en-GB',
      { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date());
  } catch (_) { return null; }
}

function etaText(d) {
  if (d.etaMinutes == null) {
    return d.distanceNm != null ? d.distanceNm.toLocaleString() + ' nm to run' : '—';
  }
  const h = Math.floor(d.etaMinutes / 60);
  const m = d.etaMinutes % 60;
  const arrive = d.destination && d.destination.tz && d.etaUtc
    ? new Intl.DateTimeFormat('en-GB',
        { timeZone: d.destination.tz, hour: '2-digit', minute: '2-digit' })
        .format(new Date(d.etaUtc.replace(' ', 'T')))
    : null;
  return (h ? h + 'h ' : '') + m + 'm' +
    (d.distanceNm != null ? ' · ' + d.distanceNm.toLocaleString() + ' nm' : '') +
    (arrive ? ' · arr ' + arrive + ' local' : '');
}

async function loadDestination(f) {
  const box = () => $('#destBox');
  let dest;
  try {
    dest = await api('/api/sessions/' + state.sessionId + '/flights/' + f.flightId + '/destination');
  } catch (_) { if (box()) box().style.display = 'none'; return; }

  if (f.flightId !== state.selectedFlightId) return;      // selection moved on
  if (!dest.hasDestination || !dest.destination) {
    if (box()) box().innerHTML = '<div class="hint">Destination</div>' +
      '<div class="sub">No arrival airport in the filed plan.</div>';
    return;
  }

  const a = dest.destination;
  const lt = localTime(a.tz);

  // Origin block (shown above Destination). dest.origin is the full airport
  // record when the ICAO resolves; fall back to just the code, or nothing.
  const o = dest.origin;
  let originHtml = '';
  if (o) {
    const olt = localTime(o.tz);
    originHtml =
      '<div class="hint">Origin</div>' +
      '<div class="desthead">' +
      '<div><div class="callsign">' + esc(o.icao) + (o.iata ? ' / ' + esc(o.iata) : '') + '</div>' +
      '<div class="sub">' + esc([o.city, o.country].filter(Boolean).join(', ')) + '</div></div>' +
      (olt ? '<div class="localtime">' + esc(olt) + '<div class="sub">local</div></div>' : '') +
      '</div>' +
      '<div class="sub">' + esc(o.name) + '</div>' +
      (o.latitude != null ? '<div id="wxOrigin" class="sub">loading weather…</div>' : '') +
      '<div style="margin-bottom:12px"></div>';
  } else if (dest.originIcao) {
    originHtml = '<div class="hint">Origin</div>' +
      '<div class="callsign" style="margin-bottom:12px">' + esc(dest.originIcao) + '</div>';
  }

  if (box()) {
    box().innerHTML =
      originHtml +
      '<div class="hint">Destination</div>' +
      '<div class="desthead">' +
      '<div><div class="callsign">' + esc(a.icao) + (a.iata ? ' / ' + esc(a.iata) : '') + '</div>' +
      '<div class="sub">' + esc([a.city, a.country].filter(Boolean).join(', ')) + '</div></div>' +
      (lt ? '<div class="localtime">' + esc(lt) + '<div class="sub">local</div></div>' : '') +
      '</div>' +
      '<div class="sub">' + esc(a.name) + '</div>' +
      '<dl class="kv">' +
      kv('ETA', etaText(dest)) +
      kv('Field elevation', a.elevation != null ? Math.round(a.elevation).toLocaleString() + ' ft' : '—') +
      '</dl>' +
      '<div id="wxBox" class="sub">loading weather…</div>' +
      '<div id="photoBox"></div>';
  }

  // Draw destination marker on the plan overlay.
  if (a.latitude != null) {
    L.marker([a.latitude, a.longitude], {
      icon: L.divIcon({ className: '',
        html: '<div class="dest-badge">&#9992; ' + esc(a.icao) + '</div>', iconSize: [null, null] }),
    }).addTo(routeLayer);
    if (state.route3d) { state.route3d.dest = [a.latitude, a.longitude]; sync3dRoute(); }
  }

  state.wx = {};
  if (o && o.latitude != null) loadWeather(o, 'wxOrigin', f.flightId);
  loadWeather(a, 'wxBox', f.flightId);
  loadPhoto(a.city, f.flightId);
}

// Weather boxes in the flight card, by element id, with their headings.
const WX_BOXES = { wxOrigin: 'Weather at departure', wxBox: 'Weather at arrival' };

async function loadWeather(a, boxId, flightId) {
  let wx;
  try {
    wx = await api('/api/wx?lat=' + a.latitude + '&lon=' + a.longitude);
  } catch (_) { const b = $('#' + boxId); if (b) b.textContent = 'Weather unavailable.'; return; }
  if (flightId !== state.selectedFlightId) return;      // selection moved on
  const b = $('#' + boxId);
  if (!b) return;

  if (wx.provider === 'unavailable') {
    b.innerHTML = '<span class="sub">Add an OpenWeatherMap key (IF_OWM_API_KEY) for live weather.</span>';
    return;
  }
  state.wx[boxId] = wx;   // kept so the °C/°F switch can re-render without refetching
  renderWeather(boxId);
}

// Units for the departure and arrival weather. °C pairs with km visibility, °F with statute
// miles (as in US METARs). Wind stays in knots either way. The choice is saved
// in localStorage so it sticks between visits.
const UNIT_KEY = 'ift.tempUnit';
let tempUnit = 'C';
try { if (localStorage.getItem(UNIT_KEY) === 'F') tempUnit = 'F'; } catch (_) {}

const toTemp = (c) => Math.round(tempUnit === 'F' ? (c * 9) / 5 + 32 : c);
const toVis = (km) => {
  if (km == null) return '—';
  if (tempUnit === 'F') return (Math.round(km * 0.621371 * 10) / 10) + ' mi';
  return km + ' km';
};

function setTempUnit(u) {
  tempUnit = u === 'F' ? 'F' : 'C';
  try { localStorage.setItem(UNIT_KEY, tempUnit); } catch (_) {}
  Object.keys(WX_BOXES).forEach(renderWeather);   // keep departure and arrival in step
}

function renderWeather(boxId) {
  const b = $('#' + boxId);
  const wx = state.wx && state.wx[boxId];
  if (!b || !wx || !wx.current) return;
  const c = wx.current;
  const icon = owmIcon(c.icon);
  const unitBtn = (u) => '<button type="button" data-unit="' + u + '"' +
    (tempUnit === u ? ' class="on"' : '') + '>°' + u + '</button>';
  b.innerHTML =
    '<div class="wxhead"><span class="hint">' + WX_BOXES[boxId] + '</span>' +
    '<span class="unitsw" title="Temperature units">' + unitBtn('C') + unitBtn('F') + '</span></div>' +
    '<div class="wxnow">' +
    (icon ? '<img src="' + icon + '" width="48" height="48" alt="">' : '') +
    '<div class="wxtemp">' + toTemp(c.temp) + '°' + tempUnit + '</div>' +
    '<div class="sub">' + esc(c.description || '') +
    '<br>wind ' + Math.round(c.windSpeedKts) + ' kt' +
    (c.windDir != null ? ' @ ' + Math.round(c.windDir) + '°' : '') +
    '<br>cloud ' + (c.cloudCover != null ? c.cloudCover + '%' : '—') +
    ' · vis ' + toVis(c.visibilityKm) +
    '</div></div>' +
    (wx.forecast && wx.forecast.length
      ? '<div class="fcstrip">' + wx.forecast.map((d) => {
          const wd = new Date(d.date).toLocaleDateString('en-GB', { weekday: 'short' });
          const fi = owmIcon(d.icon);
          return '<div class="fcday"><div class="sub">' + esc(wd) + '</div>' +
            (fi ? '<img src="' + fi + '" width="34" height="34" alt="">' : '') +
            '<div class="mono">' + toTemp(d.tempMax) + '°</div>' +
            '<div class="sub mono">' + toTemp(d.tempMin) + '°</div></div>';
        }).join('') + '</div>'
      : '');
  b.querySelectorAll('.unitsw button').forEach((btn) => {
    btn.onclick = () => setTempUnit(btn.dataset.unit);
  });
}

async function loadPhoto(city, flightId) {
  if (!city) return;
  let p;
  try { p = await api('/api/photo?title=' + encodeURIComponent(city)); }
  catch (_) { return; }
  if (flightId !== state.selectedFlightId) return;
  const box = $('#photoBox');
  if (!box || !p || !p.thumbnail) return;
  box.innerHTML =
    '<div class="hint" style="margin-top:8px">' + esc(p.title || city) + '</div>' +
    '<img class="cityphoto" src="' + esc(p.originalImage || p.thumbnail) + '" alt="' + esc(city) + '">' +
    (p.extract ? '<div class="sub photocap">' + esc(p.extract.slice(0, 160)) +
      (p.extract.length > 160 ? '…' : '') + '</div>' : '');
}

function openDetail(html) {
  $('#detailBody').innerHTML = html;
  $('#detail').classList.remove('hidden');
}
const kv = (k, v) => '<dt>' + esc(k) + '</dt><dd>' + esc(String(v)) + '</dd>';
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ------------------------------------------------------------------- pilot
async function lookupPilot(name) {
  const out = $('#pilotResult');
  out.innerHTML = '<p class="sub">searching…</p>';
  try {
    const r = await api('/api/users/stats', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ discourseNames: [name] }),
    });
    const u = (r.users || [])[0];
    if (!u) { out.innerHTML = '<p class="err">No user found.</p>'; return; }

    const live = state.flights.find((f) => (f.username || '').toLowerCase() === name.toLowerCase());
    out.innerHTML =
      '<h2 style="margin:6px 0 0">' + esc(u.discourseUsername || name) + '</h2>' +
      '<div class="sub">' + esc(u.virtualOrganization || 'no virtual organisation') + '</div>' +
      '<dl class="kv">' +
      kv('Grade', u.gradeName || '—') +
      kv('XP', (u.xp || 0).toLocaleString()) +
      kv('Online flights', (u.onlineFlights || 0).toLocaleString()) +
      kv('Flight time', fmt.hrs(u.flightTimeHours)) +
      kv('Landings', (u.landingCount || 0).toLocaleString()) +
      kv('Violations', u.violations ?? 0) +
      kv('ATC ops', (u.atcOperations || 0).toLocaleString()) +
      (u.atcRankName ? kv('ATC rank', u.atcRankName) : '') +
      '</dl>' +
      (live
        ? '<p><button id="jumpLive">Airborne now as ' + esc(live.callsign) + ' — track</button></p>'
        : '<p class="sub">Not currently flying on this server.</p>') +
      '<div id="logbook"></div>';

    if (live) $('#jumpLive').onclick = () => { switchTab('flights'); selectFlight(live.flightId); panTo(live); };
    loadLogbook(u.userId, 1);
  } catch (err) {
    out.innerHTML = '<p class="err">' + esc(err.message) + '</p>';
  }
}

async function loadLogbook(userId, page) {
  const box = $('#logbook');
  box.innerHTML = '<p class="sub">loading logbook…</p>';
  try {
    const r = await api('/api/users/' + userId + '/flights?page=' + page);
    const rows = (r && r.data) || [];
    if (!rows.length) { box.innerHTML = '<p class="sub">No logged flights.</p>'; return; }
    box.innerHTML =
      '<div class="hint" style="margin-top:10px">Logbook</div>' +
      '<table class="log"><thead><tr><th>Date</th><th>Route</th><th>Callsign</th><th>Time</th></tr></thead><tbody>' +
      rows.map((f) =>
        '<tr><td>' + esc(new Date(f.created).toLocaleDateString()) + '</td>' +
        '<td>' + esc((f.originAirport || '???') + '→' + (f.destinationAirport || '???')) + '</td>' +
        '<td>' + esc(f.callsign || '—') + '</td>' +
        '<td>' + fmt.hrs(f.totalTime) + '</td></tr>').join('') +
      '</tbody></table>' +
      '<div class="pager">' +
      '<button ' + (r.hasPreviousPage ? '' : 'disabled') + ' id="prevPage">Prev</button>' +
      '<span class="sub">page ' + r.pageIndex + ' / ' + r.totalPages + '</span>' +
      '<button ' + (r.hasNextPage ? '' : 'disabled') + ' id="nextPage">Next</button></div>';
    const prev = $('#prevPage'), next = $('#nextPage');
    if (prev && !prev.disabled) prev.onclick = () => loadLogbook(userId, page - 1);
    if (next && !next.disabled) next.onclick = () => loadLogbook(userId, page + 1);
  } catch (err) {
    box.innerHTML = '<p class="err">' + esc(err.message) + '</p>';
  }
}

// --------------------------------------------------------- 3D satellite globe
// A second, WebGL view built on MapLibre GL: Esri World Imagery draped over a
// globe with real terrain (AWS Open Data "Terrarium" elevation tiles), tiltable
// and rotatable. All sources are keyless. MapLibre is only downloaded the first
// time 3D is switched on, so the 2D map loads exactly as before.
const MAPLIBRE_VER = '5.24.2';
const MAPLIBRE_BASE = 'https://unpkg.com/maplibre-gl@' + MAPLIBRE_VER + '/dist/';
const PLANE_PATH = 'M12 2c.6 0 1 .9 1 2v5.2l8 4.4v2l-8-2.4v4.5l2.6 1.8v1.6L12 20l-3.6.9v-1.6L11 17.7v-4.5L3 15.6v-2l8-4.4V4c0-1.1.4-2 1-2z';
const PLANE_COLORS = ['#8b98a8', '#46d17f', '#ffb454', '#4ea1ff', '#ffffff'];

const view3d = { on: false, map: null, ready: false, loading: null, rasters: {}, popup: null };

function loadAsset(tag, attrs) {
  return new Promise((resolve, reject) => {
    const el = document.createElement(tag);
    Object.assign(el, attrs);
    el.onload = resolve;
    el.onerror = () => reject(new Error('Could not load ' + (attrs.src || attrs.href)));
    document.head.appendChild(el);
  });
}

function ensureMapLibre() {
  if (window.maplibregl) return Promise.resolve();
  if (!view3d.loading) {
    view3d.loading = Promise.all([
      loadAsset('link', { rel: 'stylesheet', href: MAPLIBRE_BASE + 'maplibre-gl.css' }),
      loadAsset('script', { src: MAPLIBRE_BASE + 'maplibre-gl.js' }),
    ]).catch((err) => { view3d.loading = null; throw err; });
  }
  return view3d.loading;
}

// Same plane silhouette as the 2D markers, rasterised once per phase colour.
function planeImage(color) {
  const px = 48;
  const c = document.createElement('canvas');
  c.width = c.height = px;
  const g = c.getContext('2d');
  g.shadowColor = 'rgba(0,0,0,.9)';
  g.shadowBlur = 4;
  g.scale(px / 24, px / 24);
  g.fillStyle = color;
  g.fill(new Path2D(PLANE_PATH));
  return g.getImageData(0, 0, px, px);
}
const planeImageId = (color) => 'plane-' + color.slice(1);

function build3dMap() {
  const ll = map.getCenter();
  const m = new maplibregl.Map({
    container: 'map3d',
    center: [ll.lng, ll.lat],
    zoom: Math.max(map.getZoom() - 1, 1),   // MapLibre tiles are 512px, Leaflet's 256px
    pitch: 50,
    maxPitch: 80,
    attributionControl: { compact: true },
    style: {
      version: 8,
      projection: { type: 'globe' },
      sources: {
        satellite: {
          type: 'raster',
          tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
          tileSize: 256, maxzoom: 18,
          attribution: 'Imagery &copy; Esri · flight data: Infinite Flight Live API',
        },
        terrain: {
          type: 'raster-dem',
          tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
          tileSize: 256, maxzoom: 15, encoding: 'terrarium',
          attribution: 'Terrain: Mapzen / AWS Open Data',
        },
      },
      layers: [{ id: 'satellite', type: 'raster', source: 'satellite' }],
      terrain: { source: 'terrain', exaggeration: 1.5 },
      sky: {
        'sky-color': '#0b1d33',
        'horizon-color': '#3d6f9e',
        'fog-color': '#0b0f14',
        'sky-horizon-blend': 0.5,
        'horizon-fog-blend': 0.6,
        'fog-ground-blend': 0.8,
        'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 1, 8, 0],
      },
    },
  });
  m.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

  m.on('load', () => {
    PLANE_COLORS.forEach((c) => m.addImage(planeImageId(c), planeImage(c), { pixelRatio: 2 }));
    const empty = { type: 'FeatureCollection', features: [] };
    m.addSource('route3d', { type: 'geojson', data: empty });
    m.addSource('flights3d', { type: 'geojson', data: empty });

    m.addLayer({ id: 'route-flown', type: 'line', source: 'route3d',
      filter: ['==', ['get', 'kind'], 'flown'],
      paint: { 'line-color': '#4ea1ff', 'line-width': 2.5, 'line-opacity': 0.9 } });
    m.addLayer({ id: 'route-plan', type: 'line', source: 'route3d',
      filter: ['==', ['get', 'kind'], 'plan'],
      paint: { 'line-color': '#ffb454', 'line-width': 1.8, 'line-dasharray': [2, 2] } });
    m.addLayer({ id: 'route-dest', type: 'circle', source: 'route3d',
      filter: ['==', ['get', 'kind'], 'dest'],
      paint: { 'circle-radius': 6, 'circle-color': '#46d17f',
               'circle-stroke-color': '#0b0f14', 'circle-stroke-width': 2 } });
    m.addLayer({ id: 'flights-3d', type: 'symbol', source: 'flights3d',
      layout: {
        'icon-image': ['get', 'icon'],
        'icon-rotate': ['get', 'track'],
        'icon-rotation-alignment': 'map',
        'icon-pitch-alignment': 'viewport',
        'icon-size': ['case', ['get', 'sel'], 1.3, 1],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'symbol-sort-key': ['case', ['get', 'sel'], 1, 0],
      } });

    view3d.popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false,
      offset: 12, className: 'pop3d' });
    m.on('mousemove', 'flights-3d', (e) => {
      m.getCanvas().style.cursor = 'pointer';
      view3d.popup.setLngLat(e.lngLat).setText(e.features[0].properties.label).addTo(m);
    });
    m.on('mouseleave', 'flights-3d', () => {
      m.getCanvas().style.cursor = '';
      view3d.popup.remove();
    });
    m.on('click', 'flights-3d', (e) => selectFlight(e.features[0].properties.flightId));

    view3d.ready = true;
    sync3dFlights();
    sync3dRoute();
    sync3dOverlays();
  });
  return m;
}

function sync3dFlights() {
  if (!view3d.ready || !view3d.on) return;
  view3d.map.getSource('flights3d').setData({
    type: 'FeatureCollection',
    features: filteredFlights().map((f) => {
      const sel = f.flightId === state.selectedFlightId;
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [f.longitude, f.latitude] },
        properties: {
          flightId: f.flightId,
          icon: planeImageId(sel ? '#ffffff' : phaseColor(f)),
          track: f.track || 0,
          sel,
          label: (f.callsign || 'n/a') + ' · ' + fmt.alt(f.altitude),
        },
      };
    }),
  });
}

function sync3dRoute() {
  if (!view3d.ready) return;
  const r = state.route3d;
  const features = [];
  const line = (pts, kind) => {
    if (pts && pts.length > 1) {
      features.push({ type: 'Feature', properties: { kind },
        geometry: { type: 'LineString', coordinates: pts.map(([lat, lon]) => [lon, lat]) } });
    }
  };
  if (r) {
    line(r.flown, 'flown');
    line(r.plan, 'plan');
    if (r.dest) {
      features.push({ type: 'Feature', properties: { kind: 'dest' },
        geometry: { type: 'Point', coordinates: [r.dest[1], r.dest[0]] } });
    }
  }
  view3d.map.getSource('route3d').setData({ type: 'FeatureCollection', features });
}

// Mirrors the 2D live weather switches onto the globe: clouds lowest, then
// radar, then rain/snow/ice, all under the route lines.
const OVERLAY_ORDER = ['clouds0', 'clouds1', 'clouds2', 'radar', 'ptype'];

function cloudTiles(id) {
  return GIBS_WMS + '?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0&STYLES=&FORMAT=image/png'
    + '&TRANSPARENT=true&CRS=EPSG:3857&WIDTH=256&HEIGHT=256&LAYERS=' + id
    + '&TS=' + clouds.ts + '&BBOX={bbox-epsg-3857}';
}

function set3dRaster(id, tiles, source, opacity) {
  const m = view3d.map;
  const key = tiles || null;
  if (view3d.rasters[id] === key) return;
  if (m.getLayer(id)) m.removeLayer(id);
  if (m.getSource(id)) m.removeSource(id);
  view3d.rasters[id] = key;
  if (!tiles) return;
  m.addSource(id, Object.assign({ type: 'raster', tiles: [tiles], tileSize: 256 }, source));
  const later = OVERLAY_ORDER.slice(OVERLAY_ORDER.indexOf(id) + 1).find((l) => m.getLayer(l));
  m.addLayer({ id, type: 'raster', source: id, paint: { 'raster-opacity': opacity } },
    later || 'route-flown');
}

function sync3dOverlays() {
  if (!view3d.ready) return;
  const cloudsOn = map.hasLayer(cloudLayer);
  IR_LAYERS.forEach((l, i) => set3dRaster('clouds' + i, cloudsOn ? cloudTiles(l) : null,
    i ? {} : { attribution: 'Clouds &copy; NASA GIBS' }, 0.5));
  set3dRaster('radar', map.hasLayer(radarLayer) && radar.url ? radar.url : null,
    { maxzoom: 7, attribution: 'Radar &copy; RainViewer' }, 0.7);
  const [[s, w], [n, e]] = PTYPE_BOUNDS;
  set3dRaster('ptype', map.hasLayer(ptypeLayer) && ptype.url ? ptype.url : null,
    { maxzoom: 9, bounds: [w, s, e, n], attribution: 'Rain/snow/ice: NOAA HRRR via IEM' }, 0.75);
}

async function set3d(on) {
  const box = $('#map3d');
  if (!on) {
    view3d.on = false;
    if (view3d.popup) view3d.popup.remove();
    box.classList.add('hidden');
    $('#map').style.display = '';
    map.invalidateSize();
    if (view3d.map) {
      const c = view3d.map.getCenter();
      map.setView([c.lat, c.lng], Math.round(view3d.map.getZoom() + 1));
    }
    return;
  }
  try {
    $('#status').textContent = 'loading 3D view…';
    await ensureMapLibre();
  } catch (err) {
    $('#show3d').checked = false;
    $('#status').textContent = '3D view unavailable: ' + err.message;
    $('#status').classList.add('err');
    return;
  }
  view3d.on = true;
  $('#map').style.display = 'none';
  box.classList.remove('hidden');
  if (!view3d.map) {
    view3d.map = build3dMap();
  } else {
    const ll = map.getCenter();
    view3d.map.resize();
    view3d.map.jumpTo({ center: [ll.lng, ll.lat], zoom: Math.max(map.getZoom() - 1, 1) });
    sync3dFlights();
    sync3dOverlays();
  }
  $('#status').textContent = state.flights.length + ' flights · 3D view';
}

// Move whichever view is showing.
function focusMap(lat, lon, zoom) {
  if (view3d.on && view3d.map) {
    view3d.map.flyTo({ center: [lon, lat], zoom: Math.max(view3d.map.getZoom(), zoom - 1),
                       pitch: Math.max(view3d.map.getPitch(), 50) });
  } else {
    map.setView([lat, lon], zoom);
  }
}

// -------------------------------------------------------------------- wiring
function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tabpane').forEach((p) => p.classList.toggle('active', p.id === 'pane-' + name));
}
document.querySelectorAll('.tab').forEach((t) => (t.onclick = () => switchTab(t.dataset.tab)));

$('#serverSelect').onchange = (e) => {
  state.sessionId = e.target.value;
  state.selectedFlightId = null;
  routeLayer.clearLayers();
  state.route3d = null;
  sync3dRoute();
  flightLayer.clearLayers();
  markers.clear();
  refresh();
};
$('#flightSearch').oninput = renderFlights;
$('#refreshBtn').onclick = refresh;
$('#detailClose').onclick = () => {
  $('#detail').classList.add('hidden');
  state.selectedFlightId = null;
  routeLayer.clearLayers();
  state.route3d = null;
  sync3dRoute();
  renderFlights();
};
$('#show3d').onchange = (e) => set3d(e.target.checked);

// ------------------------------------------------- draggable flight details card
// Drag the card by its grip bar (or its title) to uncover the map controls.
// The spot is saved in localStorage; double-click the grip to put it back.
const DETAIL_POS_KEY = 'ift.detailPos';
const detailEl = $('#detail');

function placeDetail(left, top) {
  const w = detailEl.offsetWidth || 320;
  const x = Math.min(Math.max(left, 0), Math.max(window.innerWidth - w, 0));
  const y = Math.min(Math.max(top, 0), Math.max(window.innerHeight - 60, 0));
  detailEl.style.left = x + 'px';
  detailEl.style.top = y + 'px';
  detailEl.style.right = 'auto';
  detailEl.style.maxHeight = Math.max(window.innerHeight - y - 12, 160) + 'px';
  return { left: x, top: y };
}

function resetDetailPos() {
  detailEl.style.left = detailEl.style.top = detailEl.style.right = detailEl.style.maxHeight = '';
  try { localStorage.removeItem(DETAIL_POS_KEY); } catch (_) {}
}

(function restoreDetailPos() {
  try {
    const p = JSON.parse(localStorage.getItem(DETAIL_POS_KEY) || 'null');
    if (p && Number.isFinite(p.left) && Number.isFinite(p.top)) placeDetail(p.left, p.top);
  } catch (_) {}
})();

detailEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !e.target.closest('.draghandle, #detailBody > h2')) return;
  e.preventDefault();
  const r = detailEl.getBoundingClientRect();
  const dx = e.clientX - r.left;
  const dy = e.clientY - r.top;
  detailEl.classList.add('dragging');
  detailEl.setPointerCapture(e.pointerId);
  let pos = { left: r.left, top: r.top };
  const move = (ev) => { pos = placeDetail(ev.clientX - dx, ev.clientY - dy); };
  const up = () => {
    detailEl.classList.remove('dragging');
    detailEl.removeEventListener('pointermove', move);
    detailEl.removeEventListener('pointerup', up);
    detailEl.removeEventListener('pointercancel', up);
    try { localStorage.setItem(DETAIL_POS_KEY, JSON.stringify(pos)); } catch (_) {}
  };
  detailEl.addEventListener('pointermove', move);
  detailEl.addEventListener('pointerup', up);
  detailEl.addEventListener('pointercancel', up);
});
$('#detailDrag').addEventListener('dblclick', resetDetailPos);

// Keep a moved card on screen when the window shrinks.
window.addEventListener('resize', () => {
  if (detailEl.style.left) placeDetail(parseFloat(detailEl.style.left), parseFloat(detailEl.style.top));
});
$('#showAtc').onchange = (e) => (e.target.checked ? map.addLayer(atcLayer) : map.removeLayer(atcLayer));
$('#showAirports').onchange = (e) =>
  (e.target.checked ? map.addLayer(airportLayer) : map.removeLayer(airportLayer));
$('#pilotForm').onsubmit = (e) => {
  e.preventDefault();
  const name = $('#pilotName').value.trim();
  if (name) lookupPilot(name);
};

setInterval(() => {
  if (!$('#autoRefresh').checked) { $('#countdown').textContent = '–'; return; }
  state.countdown -= 1;
  $('#countdown').textContent = Math.max(0, state.countdown);
  if (state.countdown <= 0) refresh();
}, 1000);

(async function init() {
  const banner = $('#wakeBanner');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    // First contact may land on a sleeping free-tier instance (~50s to wake).
    // Retry patiently behind a friendly banner instead of failing hard.
    let health;
    for (let i = 0; ; i++) {
      try { health = await api('/api/health'); break; }
      catch (err) {
        if (i === 0) banner.classList.remove('hidden');
        if (i >= 20) throw err;                 // ~80s of retries, then give up
        $('#wakeMsg').textContent = 'Waking the server…';
        $('#status').textContent = 'waking up…';
        $('#status').classList.add('warming');
        await sleep(4000);
      }
    }
    banner.classList.add('hidden');
    $('#status').classList.remove('warming');
    if (health.mode === 'mock') $('#status').textContent = 'sample data (IF_MOCK=true)';
    await loadSessions();
    await refresh();
  } catch (err) {
    banner.classList.add('hidden');
    $('#status').textContent = err.message;
    $('#status').classList.add('err');
  }
})();
