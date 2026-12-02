// Self-hosted ODbL 1.0 vector basemap renderer and campus landmark reverse-geocoder.
// Shared architecture with transit_live/frontend/basemap.mjs for seamless future merge.

const THEMES = {
  dark: {
    bg: '#0e1726',
    areas: {
      park: ['#132827', null],
      runway: ['#2d3744', null],
      water: ['#0c1c2e', null],
      building: ['#1a2638', '#2d3f57'],
    },
    lines: {
      river: ['#183047', null, 0, 1.05],
      path: ['#384a4c', null, 0, 0.85],
      rail: ['#58697a', '#1e2936', 2.0, 0.85],
      road: ['#324357', '#141f2d', 2.4, 1.0],
      major: ['#575c63', '#1d2734', 3.3, 1.55],
      express: ['#7e6854', '#262c36', 4.3, 1.7],
      runway: ['#5a6e7e', '#1a2834', 2.8, 1.3],
    },
    labelHalo: '#0a111c',
    labelFeatured: '#d7e3f0',
    labelSecondary: '#93a8bf',
  },
  light: {
    bg: '#edf2f7',
    areas: {
      park: ['#d9eddc', null],
      runway: ['#cfd8e3', null],
      water: ['#d9e6f0', null],
      building: ['#dde5ee', '#bcc9d8'],
    },
    lines: {
      river: ['#bfd2e2', null, 0, 1.05],
      path: ['#b8c5be', null, 0, 0.85],
      rail: ['#9aa8b8', '#dce4ed', 2.0, 0.85],
      road: ['#ffffff', '#cfd9e4', 2.6, 1.25],
      major: ['#fef6e4', '#d6c49e', 3.5, 1.75],
      express: ['#fde5b4', '#cfa96a', 4.5, 2.0],
      runway: ['#aebbc8', '#d8e0e8', 2.8, 1.3],
    },
    labelHalo: '#f5f8fc',
    labelFeatured: '#1e324a',
    labelSecondary: '#4e647d',
  },
};

const EAST_M = 95_300;
const NORTH_M = 111_200;
const COMPASS_8 = ['东', '东北', '北', '西北', '西', '西南', '南', '东南'];
const basemaps = new Map();

function limit(points) {
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    bounds[0] = Math.min(x, bounds[0]);
    bounds[1] = Math.min(y, bounds[1]);
    bounds[2] = Math.max(x, bounds[2]);
    bounds[3] = Math.max(y, bounds[3]);
  }
  return bounds;
}

function indexLayers({areas, lines, labels, bounds}) {
  return {
    bounds,
    areas: Object.fromEntries(Object.entries(areas || {}).map(([kind, polygons]) =>
      [kind, polygons.map(rings => ({rings, bounds: limit(rings[0])}))])),
    lines: Object.fromEntries(Object.entries(lines || {}).map(([kind, paths]) =>
      [kind, paths.map(points => ({points, bounds: limit(points)}))])),
    labels: labels || [],
  };
}

function loadBasemap(kind) {
  if (!basemaps.has(kind)) {
    const url = new URL(`assets/basemap/${kind}.json`, location.href);
    const request = fetch(url)
      .then(response => {
        if (!response.ok) throw new Error(`Basemap HTTP ${response.status}`);
        return response.json();
      })
      .then(indexLayers);
    basemaps.set(kind, request);
  }
  return basemaps.get(kind);
}

export function loadCampusLandmarks() {
  return loadBasemap('campus')
    .then(data => (data.labels ?? []).map(([lon, lat, name, type]) => ({lon, lat, name, type})))
    .catch(() => []);
}

export function describeCampusLocation(lon, lat, landmarks) {
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || !landmarks?.length) return null;
  let best = null;
  let bestDist = Infinity;
  for (const item of landmarks) {
    const de = (lon - item.lon) * EAST_M;
    const dn = (lat - item.lat) * NORTH_M;
    const dist = Math.hypot(de, dn);
    if (dist < bestDist) {
      bestDist = dist;
      best = {item, de, dn, dist};
    }
  }
  if (!best || bestDist > 1200) return null;
  const rounded = Math.round(best.dist / 5) * 5;
  if (rounded <= 25) return `${best.item.name}附近`;
  const angle = Math.atan2(best.dn, best.de);
  const sector = Math.round(((angle / Math.PI) * 4 + 8) % 8) % 8;
  return `${best.item.name}${COMPASS_8[sector]}约 ${rounded} m`;
}

function visible([left, bottom, right, top], [west, south, east, north]) {
  return left <= east && west <= right && bottom <= north && south <= top;
}

function trace(ctx, points, project) {
  ctx.moveTo(...project(points[0]));
  for (let i = 1; i < points.length; ++i) ctx.lineTo(...project(points[i]));
}

function intersects(a, b) {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

function drawLabels(ctx, labels, view, palette) {
  const {width, height, px, project} = view;
  const occupied = [
    [0, 0, 290, 74],
    [width - 64, 0, width, 210],
    [0, height - 56, 150, height],
  ];
  let count = 0;
  ctx.lineJoin = 'round';
  for (const [lon, lat, name, type, priority, minPx] of labels) {
    if (px < minPx) continue;
    const [x, y] = project([lon, lat]);
    if (x < 6 || x > width - 6 || y < 14 || y > height - 8) continue;
    const featured = type === 'landmark' || type === 'airport' || priority < 2;
    ctx.font = featured ? '600 12px system-ui, sans-serif' : '500 11px system-ui, sans-serif';
    const half = ctx.measureText(name).width / 2;
    const rect = [x - half - 5, y - 14, x + half + 5, y + 5];
    if (rect[0] < 0 || rect[2] > width || occupied.some(box => intersects(rect, box))) continue;
    ctx.textAlign = 'center';
    ctx.strokeStyle = palette.labelHalo;
    ctx.lineWidth = 3.2;
    ctx.strokeText(name, x, y);
    ctx.fillStyle = featured ? palette.labelFeatured : palette.labelSecondary;
    ctx.fillText(name, x, y);
    occupied.push(rect);
    if (++count === 42) break;
  }
}

function paint(ctx, data, view, palette) {
  const {project, bounds, showBuildings} = view;
  for (const [layer, [fill, stroke]] of Object.entries(palette.areas)) {
    if (layer === 'building' && !showBuildings) continue;
    ctx.fillStyle = fill;
    ctx.strokeStyle = stroke ?? fill;
    ctx.lineWidth = 0.6;
    for (const row of data.areas[layer] ?? []) {
      if (!visible(row.bounds, bounds)) continue;
      ctx.beginPath();
      for (const ring of row.rings) {
        trace(ctx, ring, project);
        ctx.closePath();
      }
      ctx.fill('evenodd');
      if (stroke) ctx.stroke();
    }
  }

  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (const [layer, [color, outline, outer, inner]] of Object.entries(palette.lines)) {
    ctx.beginPath();
    for (const row of data.lines[layer] ?? []) {
      if (visible(row.bounds, bounds)) trace(ctx, row.points, project);
    }
    if (outline) {
      ctx.lineWidth = outer;
      ctx.strokeStyle = outline;
      ctx.stroke();
    }
    ctx.lineWidth = inner;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  drawLabels(ctx, data.labels, view, palette);
}

export class GeographicBasemap {
  constructor(canvas, kind, onUpdate) {
    this.canvas = canvas;
    this.kind = kind;
    this.onUpdate = onUpdate;
    this.started = false;
    this.data = null;
    this.cacheKey = '';
    this.layer = null;
  }

  draw(ctx, view) {
    if (!this.started) {
      this.started = true;
      this.canvas.dataset.basemap = 'loading';
      loadBasemap(this.kind).then(data => {
        this.data = data;
        this.canvas.dataset.basemap = 'ready';
        this.onUpdate();
      }).catch(() => {
        this.canvas.dataset.basemap = 'unavailable';
      });
    }
    if (!this.data) return false;
    const theme = view.theme === 'light' ? 'light' : 'dark';
    const palette = THEMES[theme];
    const {width, height, ratio, bounds, showBuildings} = view;
    const key = [theme, width, height, ratio, ...bounds, showBuildings].join(':');
    if (this.cacheKey !== key) {
      this.layer ??= document.createElement('canvas');
      this.layer.width = Math.round(width * ratio);
      this.layer.height = Math.round(height * ratio);
      const layer = this.layer.getContext('2d');
      layer.setTransform(ratio, 0, 0, ratio, 0, 0);
      layer.fillStyle = palette.bg;
      layer.fillRect(0, 0, width, height);
      paint(layer, this.data, view, palette);
      this.cacheKey = key;
    }
    ctx.drawImage(this.layer, 0, 0, width, height);
    return true;
  }
}
