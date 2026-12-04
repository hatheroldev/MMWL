'use strict';

const $ = id => document.getElementById(id);
const canvas = $('terrain');
const ctx = canvas.getContext('2d');
const profile = $('profile');
const profileCtx = profile.getContext('2d');
const paceProfile = $('paceProfile');
const paceCtx = paceProfile.getContext('2d');
const radians = Math.PI / 180;
const center = [47.668, 12.469];
const metersLat = 111195;
const metersLon = metersLat * Math.cos(center[0] * radians);
const toLocal = ([lat, lon, ele]) => [(lon - center[1]) * metersLon, (center[0] - lat) * metersLat, ele];
const route = track.map(toLocal);
const cumulative = [0];
for (let i = 1; i < track.length; i++) {
  const [lat, lon] = track[i].map(value => value * radians);
  const [previousLat, previousLon] = track[i - 1].map(value => value * radians);
  const a = Math.sin((lat - previousLat) / 2) ** 2 +
    Math.cos(lat) * Math.cos(previousLat) * Math.sin((lon - previousLon) / 2) ** 2;
  cumulative.push(cumulative[i - 1] + 12742000 * Math.asin(Math.sqrt(a)));
}
const length = cumulative.at(-1);
const heights = route.map(point => point[2]);
const low = Math.min(...heights);
const high = Math.max(...heights);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
$('gpxStats').textContent = Math.round(low) + '–' + Math.round(high) + ' m · ' + (length / 1000).toFixed(2) + ' km';
const gradeBands = [
  {lessThan: -12, grade: 'Below −12%', factor: .68},
  {lessThan: -7, grade: '−12% to < −7%', factor: .84},
  {lessThan: -2, grade: '−7% to < −2%', factor: 1.08},
  {lessThan: 2, grade: '−2% to < +2%', factor: 1},
  {lessThan: 5, grade: '+2% to < +5%', factor: .93},
  {lessThan: 9, grade: '+5% to < +9%', factor: .80},
  {lessThan: 13, grade: '+9% to < +13%', factor: .68},
  {lessThan: Infinity, grade: '+13% and above', factor: .57},
];

function routePointAt(distance) {
  const match = cumulative.findIndex((value, i) => i > 0 && value >= distance);
  const index = match < 1 ? route.length - 1 : match;
  const blend = (distance - cumulative[index - 1]) / (cumulative[index] - cumulative[index - 1] || 1);
  return route[index - 1].map((value, axis) => value + (route[index][axis] - value) * blend);
}

// Distance divided by a relative speed gives a time weight. Scaling their sum
// to the moving budget preserves lap duration while changing local speed.
const segmentCount = Math.ceil(length / 20);
let totalTimeWeight = 0;
const speedSegments = Array.from({length: segmentCount}, (_, i) => {
  const start = length * i / segmentCount;
  const end = length * (i + 1) / segmentCount;
  const middle = (start + end) / 2;
  const left = Math.max(0, middle - 35), right = Math.min(length, middle + 35);
  const grade = 100 * (routePointAt(right)[2] - routePointAt(left)[2]) / (right - left);
  const factor = gradeBands.find(band => grade < band.lessThan).factor;
  const startWeight = totalTimeWeight;
  totalTimeWeight += (end - start) / factor;
  return {start, end, grade, factor, startWeight, endWeight: totalTimeWeight};
});
const minFactor = Math.min(...speedSegments.map(segment => segment.factor));
const maxFactor = Math.max(...speedSegments.map(segment => segment.factor));
const kmh = (factor, moving) => factor * totalTimeWeight / moving * 3.6;
const paceSeconds = speed => 3600 / speed;
function formatPace(secondsPerKm) {
  const seconds = Math.round(secondsPerKm);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
const span = 1800;
const gridSize = 72;
let terrainHeight = (x, z) => {
  let total = 0;
  let weights = 0;
  for (const [px, pz, h] of route) {
    const weight = 1 / (100 + (x - px) ** 2 + (z - pz) ** 2) ** 1.65;
    weights += weight;
    total += h * weight;
  }
  return total / weights;
};
let yaw = -.37, pitch = .88, zoom = 1, mode = 'orbit', night = false;
let elapsed = 0, playing = false, previousFrame = 0, dirty = true;
let terrain = [], displayRoute = [];
let mapGround = false, showBuildings = true, measuredTerrain = false;
let groundColors = [], mapLines = [], buildingGeometry = [];
const mapPalette = {
  land: [211, 217, 180], residential: [215, 205, 182],
  grass: [176, 199, 144], forest: [118, 163, 123], water: [113, 174, 197],
};

function updateTerrainStatus() {
  $('terrainStatus').textContent = (mapGround ? 'OpenStreetMap ground' : 'Snow ground') +
    (measuredTerrain ? ' · Mapzen elevation' : ' · GPX terrain approximation');
}

function pointInPolygon(x, z, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ax, az] = polygon[i], [bx, bz] = polygon[j];
    if ((az > z) !== (bz > z) && x < (bx - ax) * (z - az) / (bz - az) + ax) inside = !inside;
  }
  return inside;
}

function prepareMapGeometry() {
  const covers = osmData.areas.map(([type, points]) => {
    const polygon = points.map(toLocal);
    const xs = polygon.map(p => p[0]), zs = polygon.map(p => p[1]);
    return {type, polygon, left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...zs), bottom: Math.max(...zs)};
  });
  const step = span / gridSize;
  groundColors = terrain.slice(0, -1).map(row => row.slice(0, -1).map(([x, z]) => {
    x += step;
    z += step;
    const match = covers.findLast(shape => x >= shape.left && x <= shape.right &&
      z >= shape.top && z <= shape.bottom && pointInPolygon(x, z, shape.polygon));
    return mapPalette[match?.type ?? 'land'];
  }));
  mapLines = osmData.lines.map(([type, points]) => {
    const vertices = [];
    const local = points.map(toLocal);
    for (let i = 1; i < local.length; i++) {
      const [x, z] = local[i - 1], [xx, zz] = local[i];
      const count = Math.max(1, Math.ceil(Math.hypot(xx - x, zz - z) / 22));
      for (let j = 0; j < count; j++) {
        const a = x + (xx - x) * j / count, b = z + (zz - z) * j / count;
        vertices.push([a, b, terrainHeight(a, b) + 2]);
      }
    }
    const [x, z] = local.at(-1);
    vertices.push([x, z, terrainHeight(x, z) + 2]);
    return [type, vertices];
  });
  buildingGeometry = osmData.buildings.map(([height, points]) => {
    const footprint = points.map(toLocal);
    const base = footprint.map(([x, z]) => [x, z, terrainHeight(x, z)]);
    const roofHeight = Math.max(...base.map(point => point[2])) + height;
    const roof = base.map(([x, z]) => [x, z, roofHeight]);
    return {base, roof};
  });
}

const raceSeconds = 12 * 3600;
const lapCount = 10;

function mercator(lat, lon, zoomLevel) {
  const world = 256 * 2 ** zoomLevel;
  return [(lon + 180) / 360 * world, (1 - Math.asinh(Math.tan(lat * radians)) / Math.PI) / 2 * world];
}
function worldPixel(x, z, zoomLevel) {
  return mercator(center[0] - z / metersLat, center[1] + x / metersLon, zoomLevel);
}
function image(url, cors = false) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error('Tile timed out')), 11000);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => { clearTimeout(timer); reject(new Error('Tile unavailable')); };
    if (cors) img.crossOrigin = 'anonymous';
    img.src = url;
  });
}
async function loadTerrain() {
  const level = 13;
  const [left, top] = worldPixel(-span, -span, level).map(v => Math.floor(v / 256));
  const [right, bottom] = worldPixel(span, span, level).map(v => Math.floor(v / 256));
  const tiles = new Map();
  const scratch = document.createElement('canvas');
  scratch.width = scratch.height = 256;
  const pixels = scratch.getContext('2d', {willReadFrequently: true, colorSpace: 'srgb'});
  const requests = [];
  for (let x = left; x <= right; x++) {
    for (let y = top; y <= bottom; y++) {
      const key = x + '-' + y;
      const url = globalThis.embeddedTerrain?.[key] ?? key + '.png';
      requests.push(image(url).then(img => {
        pixels.drawImage(img, 0, 0);
        tiles.set(x + ',' + y, pixels.getImageData(0, 0, 256, 256).data);
      }));
    }
  }
  await Promise.all(requests);
  function heightAt(x, y) {
    const data = tiles.get(Math.floor(x / 256) + ',' + Math.floor(y / 256));
    if (!data) return undefined;
    const i = ((y % 256) * 256 + x % 256) * 4;
    return data[i] * 256 + data[i + 1] + data[i + 2] / 256 - 32768;
  }
  const fallback = terrainHeight;
  terrainHeight = (x, z) => {
    const [u, v] = worldPixel(x, z, level);
    const i = Math.floor(u), j = Math.floor(v);
    const a = heightAt(i, j);
    if (a === undefined) return fallback(x, z);
    const b = heightAt(i + 1, j) ?? a, c = heightAt(i, j + 1) ?? a, d = heightAt(i + 1, j + 1) ?? a;
    return (a + (b - a) * (u - i)) * (1 - (v - j)) + (c + (d - c) * (u - i)) * (v - j);
  };
  measuredTerrain = true;
  buildTerrain();
  updateTerrainStatus();
}

function buildTerrain() {
  terrain = Array.from({length: gridSize + 1}, (_, row) =>
    Array.from({length: gridSize + 1}, (_, col) => {
      const x = (2 * col / gridSize - 1) * span;
      const z = (2 * row / gridSize - 1) * span;
      return [x, z, terrainHeight(x, z)];
    }));
  displayRoute = [];
  for (let i = 1; i < route.length; i++) {
    const [x, z] = route[i - 1], [endX, endZ] = route[i];
    const steps = Math.max(1, Math.ceil(Math.hypot(endX - x, endZ - z) / 12));
    for (let j = 0; j < steps; j++) {
      const xx = x + (endX - x) * j / steps, zz = z + (endZ - z) * j / steps;
      displayRoute.push([xx, zz, terrainHeight(xx, zz) + 10]);
    }
  }
  const [x, z] = route.at(-1);
  displayRoute.push([x, z, terrainHeight(x, z) + 10]);
  prepareMapGeometry();
  dirty = true;
}
function resize(frameCanvas, context) {
  const width = frameCanvas.clientWidth, height = frameCanvas.clientHeight;
  if (!width || !height) return [0, 0];
  const dpr = Math.min(devicePixelRatio || 1, 2);
  if (frameCanvas.width !== Math.round(width * dpr) || frameCanvas.height !== Math.round(height * dpr)) {
    frameCanvas.width = Math.round(width * dpr);
    frameCanvas.height = Math.round(height * dpr);
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  return [width, height];
}
function currentPosition() {
  const stop = Number($('rest').value) * 60;
  const moving = (raceSeconds - stop * (lapCount - 1)) / lapCount;
  const lap = Math.min(lapCount - 1, Math.floor(elapsed / (moving + stop)));
  const lapTime = elapsed - lap * (moving + stop);
  const timeWeight = clamp(lapTime / moving, 0, 1) * totalTimeWeight;
  const segment = speedSegments.find(part => timeWeight < part.endWeight) ?? speedSegments.at(-1);
  const distance = lapTime >= moving ? length : segment.start + (timeWeight - segment.startWeight) * segment.factor;
  const stopping = lap < lapCount - 1 && lapTime >= moving;
  const speed = stopping || elapsed >= raceSeconds ? 0 : kmh(segment.factor, moving);
  return {lap, fraction: distance / length, moving, stopping, speed, grade: segment.grade, p: routePointAt(distance)};
}

function drawTerrain(position) {
  const [w, h] = resize(canvas, ctx);
  if (!w || !h) return;
  const sky = ctx.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, night ? '#0b152d' : '#557e9e');
  sky.addColorStop(.71, night ? '#263c57' : '#d7e8ef');
  sky.addColorStop(1, night ? '#142331' : '#a9bdcb');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);
  const following = mode === 'follow';
  const [focusX, focusZ] = following ? position.p : [0, 0];
  const focusHeight = following ? terrainHeight(focusX, focusZ) : 702;
  const scale = Math.min(w / 4080, h / 3050) * zoom * (following ? 2.65 : 1);
  const cosine = Math.cos(yaw), sine = Math.sin(yaw);
  const rise = Math.sin(pitch), tilt = Math.cos(pitch);
  const project = ([x, z, height]) => {
    x -= focusX;
    z -= focusZ;
    const side = x * cosine - z * sine;
    const forward = x * sine + z * cosine;
    const up = (height - focusHeight) * 1.35;
    return [w / 2 + side * scale, h * .55 + (forward * rise - up * tilt) * scale, forward * tilt + up * rise];
  };
  // Compare two equal-elevation points so the needle reflects the camera projection.
  const [originX, originY] = project([focusX, focusZ, focusHeight]);
  const [northX, northY] = project([focusX, focusZ - 100, focusHeight]);
  const northAngle = Math.atan2(northX - originX, originY - northY) / radians;
  $('compass').style.transform = 'rotate(' + northAngle + 'deg)';
  const projected = terrain.map(row => row.map(project));
  const faces = [];
  for (let r = 0; r < gridSize; r++) {
    for (let c = 0; c < gridSize; c++) {
      const corners = [projected[r][c], projected[r][c + 1], projected[r + 1][c + 1], projected[r + 1][c]];
      const height = terrain[r][c][2];
      const east = terrain[r][c + 1][2] - height;
      const south = terrain[r + 1][c][2] - height;
      const light = clamp(.89 + (east + south * .63) / 115, .50, .99);
      const depth = corners.reduce((sum, p) => sum + p[2], 0) / 4;
      faces.push({depth, corners, light, ground: groundColors[r][c]});
    }
  }
  faces.sort((a, b) => a.depth - b.depth);
  ctx.lineWidth = .65;
  for (const {corners, light, ground} of faces) {
    ctx.beginPath();
    for (const [x, y] of corners) ctx.lineTo(x, y);
    ctx.closePath();
    const base = mapGround ? (night ? ground.map(value => value * .48) : ground) :
      night ? [76, 105, 139] : [238, 246, 255];
    ctx.strokeStyle = ctx.fillStyle = 'rgb(' + base.map(value => Math.round(value * light)).join(',') + ')';
    ctx.fill();
    ctx.stroke();
  }
  if (mapGround) drawMapLines(project, scale);
  if (showBuildings) drawBuildings(project, w, h);
  const path = displayRoute.map(project);
  ctx.beginPath();
  path.forEach(([x, y]) => ctx.lineTo(x, y));
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.strokeStyle = night ? '#191524' : '#74331e';
  ctx.lineWidth = 6;
  ctx.stroke();
  ctx.strokeStyle = night ? '#ffb36b' : '#ff703b';
  ctx.lineWidth = 3.5;
  ctx.stroke();
  const [sx, sy] = path[0];
  const [runX, runZ] = position.p;
  const [rx, ry] = project([runX, runZ, terrainHeight(runX, runZ) + 10]);
  ctx.beginPath();
  ctx.arc(rx, ry, 7, 0, 2 * Math.PI);
  ctx.fillStyle = '#fff';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#f9733b';
  ctx.stroke();
  ctx.font = '600 13px system-ui';
  const label = 'Festsaal  ·  Start / Finish';
  const labelWidth = ctx.measureText(label).width + 20;
  const labelX = clamp(sx + 12, 4, w - labelWidth - 5);
  if (sy > 32 && sy < h - 75 && sx > 0 && sx < w) {
    ctx.fillStyle = '#142938';
    ctx.fillRect(labelX, sy - 27, labelWidth, 24);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, labelX + 10, sy - 10);
  }
}

function drawMapLines(project, scale) {
  const styles = {
    water: ['#579bbd', 5], path: ['#9b7955', 2.8],
    street: ['#fcf9e9', 5], main: ['#eac081', 8],
  };
  ctx.save();
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.globalAlpha = night ? .50 : .95;
  for (const [type, points] of mapLines) {
    const [color, width] = styles[type];
    ctx.beginPath();
    for (const point of points) {
      const [x, y] = project(point);
      ctx.lineTo(x, y);
    }
    ctx.lineWidth = clamp(width * scale, .55, 5);
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  ctx.restore();
}

function drawBuildings(project, width, height) {
  const faces = [];
  const colors = night ? ['#46556b', '#657285', '#9dacc1'] :
    ['#78808a', '#b6a99b', mapGround ? '#a26550' : '#f1f3f5'];
  const push = (corners, color) => {
    const depth = corners.reduce((sum, point) => sum + point[2], 0) / corners.length;
    faces.push({corners, color, depth});
  };
  for (const building of buildingGeometry) {
    const roof = building.roof.map(project);
    if (roof.every(([x]) => x < 0) || roof.every(([x]) => x > width) ||
        roof.every(([, y]) => y < 0) || roof.every(([, y]) => y > height)) continue;
    const base = building.base.map(project);
    for (let i = 0; i < roof.length; i++) {
      const j = (i + 1) % roof.length;
      push([base[i], base[j], roof[j], roof[i]], colors[Number(roof[i][0] > roof[j][0])]);
    }
    push(roof, colors[2]);
  }
  faces.sort((a, b) => a.depth - b.depth);
  ctx.strokeStyle = night ? '#222d3a' : '#756e69';
  ctx.lineWidth = .4;
  for (const {corners, color} of faces) {
    ctx.beginPath();
    for (const [x, y] of corners) ctx.lineTo(x, y);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.stroke();
  }
}

function drawProfile(chart, context, fraction, trace) {
  const [w, h] = resize(chart, context);
  if (!w || !h) return;
  const x = distance => 3 + distance / length * (w - 6);
  const y = normalized => h - 9 - normalized * (h - 19);
  context.clearRect(0, 0, w, h);
  context.beginPath();
  trace((distance, normalized) => context.lineTo(x(distance), y(normalized)));
  context.strokeStyle = '#b7d3e2';
  context.lineWidth = 2;
  context.stroke();
  context.fillStyle = '#ffad6e';
  context.fillRect(x(fraction * length) - 1, 2, 2, h - 4);
}

let shownMoving;
function updatePaceModel(moving) {
  if (shownMoving === moving) return;
  shownMoving = moving;
  $('paceStats').textContent = formatPace(paceSeconds(kmh(maxFactor, moving))) + '–' +
    formatPace(paceSeconds(kmh(minFactor, moving))) + ' min/km · 1 loop';
  $('gradeBands').replaceChildren(...gradeBands.map(({grade, factor}) => {
    const row = document.createElement('tr');
    row.insertCell().textContent = grade;
    row.insertCell().textContent = formatPace(paceSeconds(kmh(factor, moving))) + ' min/km';
    return row;
  }));
}

function render() {
  const position = currentPosition();
  const {lap, fraction, moving, stopping, speed, grade, p} = position;
  $('lap').textContent = elapsed >= raceSeconds ? '10 loops complete' :
    stopping ? 'Basecamp · after loop ' + (lap + 1) : 'Loop ' + (lap + 1) + ' of 10';
  $('clock').textContent = new Date((9 * 3600 + Math.floor(elapsed)) * 1000).toISOString().slice(11, 19);
  $('distance').textContent = ((lap + fraction) * length / 1000).toFixed(1) + ' km GPX';
  $('elevation').textContent = Math.round(p[2]) + ' m';
  $('progress').value = Math.floor(elapsed);
  $('progress').setAttribute('aria-valuetext', $('lap').textContent + ' at ' + $('clock').textContent);
  $('restVal').textContent = $('rest').value + ' min';
  $('pace').textContent = formatPace(moving / 7.5) + ' min/km moving pace at official distance';
  $('runnerPace').textContent = speed ? formatPace(paceSeconds(speed)) + ' min/km' : '—';
  $('runnerPace').title = speed ? 'Grade ' + (grade > 0 ? '+' : '') + grade.toFixed(1) + '%' : '';
  updatePaceModel(moving);
  drawProfile(profile, profileCtx, fraction, plot => {
    route.forEach((point, i) => plot(cumulative[i], (point[2] - low) / (high - low || 1)));
  });
  drawProfile(paceProfile, paceCtx, fraction, plot => {
    const fastest = paceSeconds(kmh(maxFactor, moving));
    const slowest = paceSeconds(kmh(minFactor, moving));
    for (const {start, end, factor} of speedSegments) {
      const normalized = (paceSeconds(kmh(factor, moving)) - fastest) / (slowest - fastest || 1);
      plot(start, normalized);
      plot(end, normalized);
    }
  });
  drawTerrain(position);
}

function tick(timestamp) {
  if (playing) {
    elapsed = Math.min(raceSeconds, elapsed + Math.max(0, (timestamp - previousFrame) / 1000) * Number($('speed').value));
    if (elapsed === raceSeconds) {
      playing = false;
      $('play').textContent = 'Replay';
    }
    dirty = true;
  }
  previousFrame = timestamp;
  if (dirty) { render(); dirty = false; }
  requestAnimationFrame(tick);
}
$('play').onclick = () => {
  if (elapsed >= raceSeconds) elapsed = 0;
  playing = !playing;
  if (playing) previousFrame = performance.now();
  $('play').textContent = playing ? 'Pause' : 'Play';
  dirty = true;
};
$('progress').oninput = event => {
  elapsed = Number(event.target.value);
  $('play').textContent = playing ? 'Pause' : elapsed === raceSeconds ? 'Replay' : 'Play';
  dirty = true;
};
$('rest').oninput = () => { dirty = true; };
for (const name of ['orbit', 'follow']) {
  $(name).onclick = () => {
    mode = name;
    $('orbit').setAttribute('aria-pressed', mode === 'orbit');
    $('follow').setAttribute('aria-pressed', mode === 'follow');
    dirty = true;
  };
}
$('night').onclick = () => {
  night = !night;
  $('night').setAttribute('aria-pressed', night);
  dirty = true;
};
$('ground').onclick = () => {
  mapGround = !mapGround;
  $('ground').setAttribute('aria-pressed', mapGround);
  updateTerrainStatus();
  dirty = true;
};
$('buildings').onclick = () => {
  showBuildings = !showBuildings;
  $('buildings').setAttribute('aria-pressed', showBuildings);
  dirty = true;
};
$('reset').onclick = () => { yaw = -.37; pitch = .88; zoom = 1; $('orbit').click(); };
let pointer;
canvas.onpointerdown = event => {
  canvas.setPointerCapture(event.pointerId);
  pointer = event;
};
canvas.onpointermove = event => {
  if (pointer?.pointerId !== event.pointerId) return;
  yaw += (event.clientX - pointer.clientX) * .007;
  pitch = clamp(pitch + (event.clientY - pointer.clientY) * .005, .25, 1.54);
  pointer = event;
  dirty = true;
};
canvas.onlostpointercapture = () => { pointer = undefined; };
canvas.addEventListener('wheel', event => {
  event.preventDefault();
  zoom = clamp(zoom * Math.exp(-event.deltaY * .001), .55, 3.5);
  dirty = true;
}, {passive: false});
canvas.tabIndex = 0;
canvas.onkeydown = event => {
  const delta = {ArrowLeft: [-.12, 0], ArrowRight: [.12, 0], ArrowUp: [0, .1], ArrowDown: [0, -.1]}[event.key];
  if (!delta && !['+', '-', '='].includes(event.key)) return;
  event.preventDefault();
  if (delta) {
    yaw += delta[0];
    pitch = clamp(pitch + delta[1], .25, 1.54);
  } else zoom = clamp(zoom * (event.key === '-' ? .89 : 1.12), .55, 3.5);
  dirty = true;
};
new ResizeObserver(() => { dirty = true; }).observe(canvas);
buildTerrain();
loadTerrain().catch(updateTerrainStatus);
requestAnimationFrame(tick);
const contextPanel = document.querySelector('.context');
contextPanel.addEventListener('toggle', async () => {
  if (!contextPanel.open || contextPanel.dataset.loaded) return;
  contextPanel.dataset.loaded = 'true';
  const map = $('street'), mapCtx = map.getContext('2d');
  const level = 14;
  const [u, v] = mercator(...center, level);
  const x = t => t - u + map.width / 2;
  const y = t => t - v + map.height / 2;
  const tiles = [];
  for (let col = Math.floor((u - map.width / 2) / 256); col <= Math.floor((u + map.width / 2) / 256); col++) {
    for (let row = Math.floor((v - map.height / 2) / 256); row <= Math.floor((v + map.height / 2) / 256); row++) {
      const url = 'https://tile.openstreetmap.org/' + level + '/' + col + '/' + row + '.png';
      tiles.push(image(url).then(img => mapCtx.drawImage(img, x(col * 256), y(row * 256))));
    }
  }
  await Promise.allSettled(tiles);
  mapCtx.beginPath();
  track.forEach(([lat, lon]) => {
    const [px, py] = mercator(lat, lon, level);
    mapCtx.lineTo(x(px), y(py));
  });
  mapCtx.lineWidth = 3;
  mapCtx.strokeStyle = '#d74617';
  mapCtx.stroke();
  mapCtx.fillStyle = '#172630';
  mapCtx.fillRect(0, map.height - 16, 158, 16);
  mapCtx.fillStyle = 'white';
  mapCtx.font = '10px system-ui';
  mapCtx.fillText('© OpenStreetMap contributors', 5, map.height - 5);
});

