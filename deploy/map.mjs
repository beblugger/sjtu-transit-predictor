// High-DPI HTML5 Canvas interactive map engine for SJTU Minhang Satellite Transit Observatory.
// Visually unified with transit_live/frontend/map.mjs.
import {GeographicBasemap} from './basemap.mjs';
import {REFERENCE_LON, REFERENCE_LAT} from './sky.mjs';
import {localTimeAt, formatClock} from './core.mjs';

const EAST_M = 95_300;
const NORTH_M = 111_200;
const CAMPUS_FALLBACK_BOUNDS = [-1600, -1350, 1800, 1350];
const SCALE_STEPS = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 20_000, 50_000];
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 24;

const BAND_STYLE = {
  dark: {
    sun: {
      fill: 'rgba(245, 166, 35, 0.25)',
      outline: '#fbbf24',
      center: '#fde68a',
      tick: '#fde68a',
    },
    moon: {
      fill: 'rgba(167, 139, 250, 0.27)',
      outline: '#c4b5fd',
      center: '#ede9fe',
      tick: '#ddd6fe',
    },
  },
  light: {
    sun: {
      fill: 'rgba(217, 119, 6, 0.21)',
      outline: '#b45309',
      center: '#92400e',
      tick: '#92400e',
    },
    moon: {
      fill: 'rgba(124, 58, 237, 0.20)',
      outline: '#6d28d9',
      center: '#4c1d95',
      tick: '#5b21b6',
    },
  },
};

const MAP_THEME = {
  dark: {
    bgTop: '#0e1b2d',
    bgBottom: '#09111d',
    grid: 'rgba(148, 184, 224, 0.12)',
    campusFill: 'rgba(52, 211, 153, 0.14)',
    campusStroke: '#34d399',
    buildingFill: 'rgba(148, 179, 210, 0.13)',
    buildingStroke: 'rgba(148, 179, 210, 0.32)',
    labelHalo: '#08101c',
    stationGlow: 'rgba(56, 189, 248, 0.24)',
    stationRing: '#38bdf8',
    stationCross: '#f8fafc',
    stationPillBg: 'rgba(15, 23, 42, 0.88)',
    stationPillStroke: 'rgba(56, 189, 248, 0.72)',
    stationPillText: '#e0f2fe',
    hoverCross: 'rgba(56, 189, 248, 0.75)',
  },
  light: {
    bgTop: '#e6eef6',
    bgBottom: '#dce6f1',
    grid: 'rgba(30, 58, 95, 0.10)',
    campusFill: 'rgba(16, 185, 129, 0.13)',
    campusStroke: '#059669',
    buildingFill: 'rgba(71, 85, 105, 0.11)',
    buildingStroke: 'rgba(71, 85, 105, 0.30)',
    labelHalo: '#f8fafc',
    stationGlow: 'rgba(2, 132, 199, 0.20)',
    stationRing: '#0284c7',
    stationCross: '#0f172a',
    stationPillBg: 'rgba(255, 255, 255, 0.92)',
    stationPillStroke: 'rgba(2, 132, 199, 0.75)',
    stationPillText: '#0c4a6e',
    hoverCross: 'rgba(2, 132, 199, 0.75)',
  },
};

function world([lon, lat]) {
  return [(lon - REFERENCE_LON) * EAST_M, (lat - REFERENCE_LAT) * NORTH_M];
}

function lonLat([east, north]) {
  return [REFERENCE_LON + east / EAST_M, REFERENCE_LAT + north / NORTH_M];
}

export function asLines(geometry) {
  if (!geometry) return [];
  if (geometry.type === 'FeatureCollection') return (geometry.features ?? []).flatMap(asLines);
  if (geometry.type === 'Feature') return asLines(geometry.geometry);
  if (!geometry.coordinates?.length) return [];
  if (geometry.type === 'LineString') return [geometry.coordinates];
  if (geometry.type === 'MultiLineString') return geometry.coordinates;
  return [];
}

export function geoPolygons(geojson) {
  if (!geojson) return [];
  if (geojson.type === 'FeatureCollection') return (geojson.features ?? []).flatMap(geoPolygons);
  if (geojson.type === 'Feature') return geoPolygons(geojson.geometry);
  if (geojson.type === 'MultiPolygon') return geojson.coordinates ?? [];
  if (geojson.type === 'Polygon') return geojson.coordinates ? [geojson.coordinates] : [];
  return [];
}

export function nearestEvent(events, now = Date.now()) {
  if (!Array.isArray(events) || !events.length) return null;
  let best = null;
  let bestDiff = Infinity;
  for (const event of events) {
    const t = Date.parse(event?.minimum_time);
    if (!Number.isFinite(t)) continue;
    const diff = Math.abs(t - now);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = event;
    }
  }
  return best ?? events[0] ?? null;
}

function updateBounds(bounds, [x, y]) {
  if (Number.isFinite(x) && Number.isFinite(y)) {
    bounds[0] = Math.min(bounds[0], x);
    bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.max(bounds[2], x);
    bounds[3] = Math.max(bounds[3], y);
  }
}

function closestPointOnSegment(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 1e-12 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return [ax + t * dx, ay + t * dy];
}

function trace(ctx, points, close = false) {
  if (!points?.length) return;
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
  if (close) ctx.closePath();
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function rectsOverlap(a, b) {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

function scaleLabel(metres) {
  return metres >= 1000 ? `${metres / 1000} km` : `${metres} m`;
}

function pointsClose(a, b, tol = 1e-5) {
  return Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;
}

// Stitch adjacent centerline segments (e.g., from tiled band models) into continuous polylines.
function stitchPolylines(lines) {
  const chains = lines.filter(line => Array.isArray(line) && line.length >= 2).map(line => line.slice());
  let merged = true;
  while (merged && chains.length > 1) {
    merged = false;
    for (let i = 0; i < chains.length && !merged; i++) {
      for (let j = i + 1; j < chains.length && !merged; j++) {
        const a = chains[i];
        const b = chains[j];
        if (pointsClose(a.at(-1), b[0])) {
          chains[i] = [...a, ...b.slice(1)];
        } else if (pointsClose(a.at(-1), b.at(-1))) {
          chains[i] = [...a, ...b.slice(0, -1).reverse()];
        } else if (pointsClose(a[0], b.at(-1))) {
          chains[i] = [...b, ...a.slice(1)];
        } else if (pointsClose(a[0], b[0])) {
          chains[i] = [...b.slice(1).reverse(), ...a];
        } else {
          continue;
        }
        chains.splice(j, 1);
        merged = true;
      }
    }
  }
  return chains;
}

function lerpGeo(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

// Orient a polyline in the direction of increasing local timestamp.
function orientPolylineByTime(event, pts) {
  if (pts.length < 2) return {pts, timed: false};
  const samples = [];
  const totalSegs = pts.length - 1;
  const probes = [0.02, 0.25, 0.5, 0.75, 0.98];
  for (const frac of probes) {
    const pos = frac * totalSegs;
    const idx = Math.min(totalSegs - 1, Math.floor(pos));
    const localF = pos - idx;
    const geo = lerpGeo(pts[idx], pts[idx + 1], localF);
    const ms = localTimeAt(event, geo);
    if (ms !== null) samples.push({frac, ms});
  }
  if (samples.length < 2) return {pts, timed: false};
  const first = samples[0];
  const last = samples.at(-1);
  if (Math.abs(last.ms - first.ms) < 1e-3) return {pts, timed: true};
  return {pts: last.ms < first.ms ? pts.slice().reverse() : pts, timed: true};
}

function clipSegmentToRect(ax, ay, bx, by, xmin, ymin, xmax, ymax) {
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  const p = [-dx, dx, -dy, dy];
  const q = [ax - xmin, xmax - ax, ay - ymin, ymax - ay];
  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-12) {
      if (q[i] < 0) return null;
    } else {
      const r = q[i] / p[i];
      if (p[i] < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  if (t1 <= t0) return null;
  return [t0, t1];
}

function sampleVisibleDistance(segments, targetDist) {
  let accum = 0;
  for (const seg of segments) {
    if (accum + seg.len >= targetDist || seg === segments.at(-1)) {
      const f = seg.len > 1e-9 ? Math.max(0, Math.min(1, (targetDist - accum) / seg.len)) : 0;
      const sx = seg.sx0 + f * (seg.sx1 - seg.sx0);
      const sy = seg.sy0 + f * (seg.sy1 - seg.sy0);
      const lon = seg.lon0 + f * (seg.lon1 - seg.lon0);
      const lat = seg.lat0 + f * (seg.lat1 - seg.lat0);
      return {sx, sy, lon, lat, dx: seg.sx1 - seg.sx0, dy: seg.sy1 - seg.sy0, len: seg.len};
    }
    accum += seg.len;
  }
  return null;
}

export class SatelliteMap {
  constructor(canvas, scaleBarEl, scaleValueEl, {onSelectPoint, onHover} = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.scaleBarEl = scaleBarEl ?? null;
    this.scaleValueEl = scaleValueEl ?? null;
    this.onSelectPoint = onSelectPoint ?? null;
    this.onHover = onHover ?? null;
    this.theme = 'dark';
    this.data = {
      campus: [],
      buildings: [],
      selectedEvent: null,
      station: null,
      gpsLocation: null,
      hoverPoint: null,
    };
    this.view = null;
    this.fittedBounds = null;
    this.pointers = new Map();
    this.pointer = null;
    this.pinch = null;
    this.raf = null;

    this.basemap = new GeographicBasemap(canvas, 'campus', () => this.schedule());

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.schedule());
      this.resizeObserver.observe(canvas);
    }

    canvas.addEventListener('pointerdown', event => this.pointerDown(event));
    canvas.addEventListener('pointermove', event => this.pointerMove(event));
    canvas.addEventListener('pointerup', event => this.pointerEnd(event));
    canvas.addEventListener('pointercancel', event => this.pointerCancel(event));
    canvas.addEventListener('pointerleave', () => this.pointerLeave());
    canvas.addEventListener('wheel', event => this.wheel(event), {passive: false});
    canvas.addEventListener('dblclick', event => this.doubleClick(event));
    canvas.addEventListener('keydown', event => this.key(event));
  }

  setTheme(theme) {
    this.theme = theme === 'light' ? 'light' : 'dark';
    this.schedule();
  }

  set(data) {
    this.data = {
      campus: data?.campus ?? [],
      buildings: data?.buildings ?? [],
      selectedEvent: data?.selectedEvent ?? null,
      station: data?.station ?? null,
      gpsLocation: data?.gpsLocation ?? null,
      hoverPoint: data?.hoverPoint ?? null,
    };
    this.schedule();
  }

  schedule() {
    if (this.raf !== null) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = null;
      this.draw();
    });
  }

  campusBounds() {
    const extent = [Infinity, Infinity, -Infinity, -Infinity];
    for (const polygon of this.data.campus ?? []) {
      for (const point of polygon?.[0] ?? []) updateBounds(extent, world(point));
    }
    return Number.isFinite(extent[0]) ? extent : [...CAMPUS_FALLBACK_BOUNDS];
  }

  fitCampus() {
    this.view = null;
    this.fittedBounds = this.campusBounds();
    this.schedule();
  }

  fitEvent() {
    const cb = this.campusBounds();
    const v = this.data.selectedEvent?.visibility;
    if (!v) {
      this.fitCampus();
      return;
    }

    const lines = [...asLines(v.centerline), ...asLines(v.boundaries)];
    // If boundaries/centerline are explicitly present and both empty, the visibility band covers
    // the entire calculation domain (and therefore the whole campus) -> fit campus cleanly.
    if (!lines.length && v.boundaries != null) {
      this.fitCampus();
      return;
    }

    const cx = (cb[0] + cb[2]) / 2;
    const cy = (cb[1] + cb[3]) / 2;
    const span = Math.max(cb[2] - cb[0], cb[3] - cb[1]);
    const clampPad = Math.max(1400, span * 0.65);
    const maxExtent = [cb[0] - clampPad, cb[1] - clampPad, cb[2] + clampPad, cb[3] + clampPad];
    const extent = [...cb];

    if (lines.length) {
      for (const line of lines) {
        if (line.length < 2) continue;
        const pts = line.map(world);
        for (let i = 1; i < pts.length; i++) {
          updateBounds(extent, closestPointOnSegment(cx, cy, pts[i - 1], pts[i]));
        }
      }
    } else {
      // Fallback when only raw geometry polygons exist without boundaries/centerline.
      const polys = geoPolygons(v.geometry);
      for (const poly of polys) {
        const ring = (poly?.[0] ?? []).map(world);
        for (let i = 1; i < ring.length; i++) {
          updateBounds(extent, closestPointOnSegment(cx, cy, ring[i - 1], ring[i]));
        }
      }
    }

    extent[0] = Math.max(maxExtent[0], extent[0]);
    extent[1] = Math.max(maxExtent[1], extent[1]);
    extent[2] = Math.min(maxExtent[2], extent[2]);
    extent[3] = Math.min(maxExtent[3], extent[3]);

    this.view = null;
    this.fittedBounds = extent;
    this.schedule();
  }

  transform(width, height) {
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    const extent = this.fittedBounds ?? this.campusBounds();
    const padX = Math.min(64, safeW * 0.09);
    const padY = Math.min(64, safeH * 0.09);
    const availW = Math.max(40, safeW - padX * 2);
    const availH = Math.max(40, safeH - padY * 2);
    const fitScale = Math.min(
      availW / Math.max(400, extent[2] - extent[0]),
      availH / Math.max(400, extent[3] - extent[1]),
    );
    const initial = {
      x: (extent[0] + extent[2]) / 2,
      y: (extent[1] + extent[3]) / 2,
      zoom: 1,
    };
    const {x, y, zoom} = this.view ?? initial;
    const px = Math.max(1e-5, fitScale * zoom);
    return {
      px,
      fitScale,
      initial,
      screen: ([east, north]) => [safeW / 2 + (east - x) * px, safeH / 2 - (north - y) * px],
      inverse: (left, top) => [x + (left - safeW / 2) / px, y - (top - safeH / 2) / px],
    };
  }

  getView() {
    return this.view ?? this.transform(this.canvas.clientWidth, this.canvas.clientHeight).initial;
  }

  zoom(factor, anchor = null) {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height || !Number.isFinite(factor) || factor <= 0) return;
    const view = this.getView();
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, view.zoom * factor));
    if (anchor && nextZoom !== view.zoom) {
      const {fitScale, inverse} = this.transform(width, height);
      const [worldX, worldY] = inverse(anchor[0], anchor[1]);
      const nextPx = Math.max(1e-5, fitScale * nextZoom);
      this.view = {
        x: worldX - (anchor[0] - width / 2) / nextPx,
        y: worldY + (anchor[1] - height / 2) / nextPx,
        zoom: nextZoom,
      };
    } else {
      this.view = {...view, zoom: nextZoom};
    }
    this.schedule();
  }

  pan(dx, dy) {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height) return;
    const view = this.getView();
    const {px} = this.transform(width, height);
    this.view = {...view, x: view.x - dx / px, y: view.y + dy / px};
    this.schedule();
  }

  wheel(event) {
    event.preventDefault();
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height) return;
    const box = this.canvas.getBoundingClientRect();
    const anchor = [event.clientX - box.left, event.clientY - box.top];
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
    const delta = Math.max(-240, Math.min(240, event.deltaY * unit));
    this.zoom(Math.exp(-delta * 0.0022), anchor);
  }

  doubleClick(event) {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height) return;
    const box = this.canvas.getBoundingClientRect();
    this.zoom(event.shiftKey ? 1 / 1.7 : 1.7, [event.clientX - box.left, event.clientY - box.top]);
  }

  key(event) {
    const panKeys = {ArrowLeft: [48, 0], ArrowRight: [-48, 0], ArrowUp: [0, 48], ArrowDown: [0, -48]};
    if (panKeys[event.key]) this.pan(...panKeys[event.key]);
    else if (event.key === '+' || event.key === '=') this.zoom(1.35);
    else if (event.key === '-') this.zoom(1 / 1.35);
    else if (event.key === '0') this.fitCampus();
    else return;
    event.preventDefault();
  }

  pointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer ID.
    }
    this.pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
    if (this.pointers.size === 1) {
      this.pointer = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        clientX: event.clientX,
        clientY: event.clientY,
        moved: false,
      };
      this.pinch = null;
    } else if (this.pointers.size === 2) {
      const [a, b] = Array.from(this.pointers.values());
      this.pointer = null;
      this.pinch = {
        dist: Math.max(10, Math.hypot(b.x - a.x, b.y - a.y)),
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
      };
      this.canvas.dataset.dragging = 'true';
      this.onHover?.(null);
    }
  }

  pointerMove(event) {
    if (this.pointers.has(event.pointerId)) {
      this.pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
    }
    if (this.pointers.size === 2 && this.pinch) {
      const [a, b] = Array.from(this.pointers.values());
      const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const box = this.canvas.getBoundingClientRect();
      this.pan(midX - this.pinch.midX, midY - this.pinch.midY);
      this.zoom(dist / this.pinch.dist, [midX - box.left, midY - box.top]);
      this.pinch = {dist, midX, midY};
      return;
    }
    if (!this.pointer) {
      if (event.pointerType === 'touch') return;
      const width = this.canvas.clientWidth;
      const height = this.canvas.clientHeight;
      if (!width || !height) return;
      const box = this.canvas.getBoundingClientRect();
      const x = event.clientX - box.left;
      const y = event.clientY - box.top;
      const {inverse} = this.transform(width, height);
      const [lon, lat] = lonLat(inverse(x, y));
      this.onHover?.({lon, lat, x, y});
      return;
    }
    if (this.pointer.id !== event.pointerId) return;
    if (!this.pointer.moved && Math.hypot(event.clientX - this.pointer.startX, event.clientY - this.pointer.startY) < 5) {
      return;
    }
    this.pointer.moved = true;
    this.canvas.dataset.dragging = 'true';
    this.onHover?.(null);
    this.pan(event.clientX - this.pointer.clientX, event.clientY - this.pointer.clientY);
    this.pointer.clientX = event.clientX;
    this.pointer.clientY = event.clientY;
  }

  pointerEnd(event) {
    const wasSingle = this.pointer && this.pointer.id === event.pointerId;
    const moved = this.pointer?.moved ?? true;
    this.pointers.delete(event.pointerId);
    if (wasSingle && !moved && !this.pinch) {
      const width = this.canvas.clientWidth;
      const height = this.canvas.clientHeight;
      if (width && height) {
        const box = this.canvas.getBoundingClientRect();
        const x = event.clientX - box.left;
        const y = event.clientY - box.top;
        const {inverse} = this.transform(width, height);
        this.onSelectPoint?.(lonLat(inverse(x, y)));
      }
    }
    if (this.pointers.size === 0) {
      this.pointer = null;
      this.pinch = null;
      this.canvas.dataset.dragging = 'false';
    } else if (this.pointers.size === 1) {
      const [id, pt] = this.pointers.entries().next().value;
      this.pointer = {id, startX: pt.x, startY: pt.y, clientX: pt.x, clientY: pt.y, moved: true};
      this.pinch = null;
    }
  }

  pointerCancel(event) {
    this.pointers.delete(event.pointerId);
    if (!this.pointers.size) {
      this.pointer = null;
      this.pinch = null;
      this.canvas.dataset.dragging = 'false';
    }
  }

  pointerLeave() {
    this.onHover?.(null);
  }

  draw() {
    const ctx = this.ctx;
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!ctx || !width || !height) return;

    const palette = MAP_THEME[this.theme] ?? MAP_THEME.dark;
    const bandPalette = BAND_STYLE[this.theme] ?? BAND_STYLE.dark;
    const ratio = Math.min(window.devicePixelRatio || 1, 3);
    const pxWidth = Math.round(width * ratio);
    const pxHeight = Math.round(height * ratio);
    if (pxWidth !== this.canvas.width || pxHeight !== this.canvas.height) {
      this.canvas.width = pxWidth;
      this.canvas.height = pxHeight;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    const {screen, inverse, px} = this.transform(width, height);
    const project = point => screen(world(point));
    const southWest = lonLat(inverse(0, height));
    const northEast = lonLat(inverse(width, 0));
    const bounds = [...southWest, ...northEast];

    const background = ctx.createLinearGradient(0, 0, width, height);
    background.addColorStop(0, palette.bgTop);
    background.addColorStop(1, palette.bgBottom);
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);

    const step = SCALE_STEPS.find(n => n * px >= 44) ?? 50_000;
    const mapView = {
      project,
      px,
      bounds,
      width,
      height,
      ratio,
      showBuildings: !this.data.buildings?.length,
      theme: this.theme,
    };
    if (!this.basemap.draw(ctx, mapView)) {
      this.drawGrid(width, height, screen([0, 0]), step * px, palette);
    }

    const labelBoxes = [
      [0, height - 54, 156, height],
    ];
    if (this.data.station && Number.isFinite(this.data.station.longitude) && Number.isFinite(this.data.station.latitude)) {
      const [sx, sy] = project([this.data.station.longitude, this.data.station.latitude]);
      labelBoxes.push([sx - 20, sy - 20, sx + 20, sy + 20]);
    }

    this.drawPolygons(this.data.campus, project, palette.campusFill, palette.campusStroke, 1.6);
    this.drawPolygons(this.data.buildings, project, palette.buildingFill, palette.buildingStroke, 0.8);
    this.drawSelectedEvent(project, bandPalette, palette, labelBoxes, width, height);
    this.drawHoverPoint(project, palette);
    this.drawGpsLocation(project, px);
    this.drawStation(project, palette, width, height);

    if (this.scaleBarEl) this.scaleBarEl.style.width = `${Math.round(step * px)}px`;
    if (this.scaleValueEl) this.scaleValueEl.textContent = scaleLabel(step);
  }

  drawGrid(width, height, [x0, y0], stepPx, palette) {
    if (!Number.isFinite(stepPx) || stepPx < 8) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.beginPath();
    for (let x = ((x0 % stepPx) + stepPx) % stepPx; x < width; x += stepPx) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    for (let y = ((y0 % stepPx) + stepPx) % stepPx; y < height; y += stepPx) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.lineWidth = 1;
    ctx.strokeStyle = palette.grid;
    ctx.stroke();
    ctx.restore();
  }

  drawPolygons(polygons, project, fill, stroke, thickness) {
    if (!polygons?.length) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.fillStyle = fill;
    ctx.strokeStyle = stroke;
    ctx.lineWidth = thickness;
    ctx.lineJoin = 'round';
    for (const polygon of polygons) {
      ctx.beginPath();
      for (const ring of polygon) trace(ctx, ring.map(project), true);
      ctx.fill('evenodd');
      if (stroke && thickness > 0) ctx.stroke();
    }
    ctx.restore();
  }

  drawHaloText(text, x, y, color, palette, font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace', align = 'center') {
    const ctx = this.ctx;
    ctx.save();
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.font = font;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = palette.labelHalo;
    ctx.lineWidth = 3.6;
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  drawSelectedEvent(project, bandPalette, palette, labelBoxes, width, height) {
    const event = this.data.selectedEvent;
    const v = event?.visibility;
    if (!v) return;

    const style = bandPalette[event.target === 'moon' ? 'moon' : 'sun'];
    const ctx = this.ctx;
    const stitchedCenterlines = stitchPolylines(asLines(v.centerline)).map(pts => orientPolylineByTime(event, pts));
    const plannedLabels = [];

    // Plan centerline time labels and arrowheads along visible screen segments.
    const pad = 20;
    const arrowAnchors = [];
    for (const {pts, timed} of stitchedCenterlines) {
      if (!timed) continue;
      const screenPts = pts.map(project);
      const visSegs = [];
      let totalVisPx = 0;
      for (let i = 1; i < pts.length; i++) {
        const a = screenPts[i - 1];
        const b = screenPts[i];
        const clipped = clipSegmentToRect(a[0], a[1], b[0], b[1], pad, pad, width - pad, height - pad);
        if (!clipped) continue;
        const [t0, t1] = clipped;
        const sx0 = a[0] + t0 * (b[0] - a[0]);
        const sy0 = a[1] + t0 * (b[1] - a[1]);
        const sx1 = a[0] + t1 * (b[0] - a[0]);
        const sy1 = a[1] + t1 * (b[1] - a[1]);
        const len = Math.hypot(sx1 - sx0, sy1 - sy0);
        if (len < 1) continue;
        const g0 = lerpGeo(pts[i - 1], pts[i], t0);
        const g1 = lerpGeo(pts[i - 1], pts[i], t1);
        visSegs.push({sx0, sy0, sx1, sy1, lon0: g0[0], lat0: g0[1], lon1: g1[0], lat1: g1[1], len});
        totalVisPx += len;
      }
      if (totalVisPx < 36) continue;

      const labelTicks = [];
      if (plannedLabels.length < 2 && totalVisPx >= 85) {
        let fractions = totalVisPx >= 240 && plannedLabels.length === 0 ? [0.30, 0.70] : [0.50];
        // If two spaced samples format to the exact same second (fast LEO pass), place one clean centered label.
        if (fractions.length === 2) {
          const sA = sampleVisibleDistance(visSegs, totalVisPx * fractions[0]);
          const sB = sampleVisibleDistance(visSegs, totalVisPx * fractions[1]);
          const tA = sA ? localTimeAt(event, [sA.lon, sA.lat]) : null;
          const tB = sB ? localTimeAt(event, [sB.lon, sB.lat]) : null;
          if (tA !== null && tB !== null && formatClock(tA) === formatClock(tB)) {
            fractions = [0.50];
          }
        }
        for (const frac of fractions) {
          if (plannedLabels.length >= 2) break;
          const sample = sampleVisibleDistance(visSegs, totalVisPx * frac);
          if (!sample || sample.len < 0.5) continue;
          const ms = localTimeAt(event, [sample.lon, sample.lat]);
          if (ms === null) continue;
          const text = formatClock(ms);
          if (!text || text === '—') continue;
          if (plannedLabels.some(item => item.text === text)) continue;
          const ux = sample.dx / sample.len;
          const uy = sample.dy / sample.len;
          const halfW = 31;
          const halfH = 8;
          for (const side of [1, -1]) {
            const nx = -uy * side;
            const ny = ux * side;
            const lx = sample.sx + nx * 17;
            const ly = sample.sy + ny * 15;
            const box = [lx - halfW, ly - halfH, lx + halfW, ly + halfH];
            if (box[0] < 8 || box[2] > width - 8 || box[1] < 8 || box[3] > height - 8) continue;
            if (labelBoxes.some(other => rectsOverlap(box, other))) continue;
            labelBoxes.push(box);
            labelTicks.push([sample.sx, sample.sy]);
            plannedLabels.push({
              sx: sample.sx,
              sy: sample.sy,
              nx,
              ny,
              lx,
              ly,
              text,
            });
            break;
          }
        }
      }

      const arrowStep = 145;
      const firstArrow = totalVisPx < arrowStep ? totalVisPx * 0.5 : 68;
      for (let d = firstArrow; d <= totalVisPx - 24; d += arrowStep) {
        const sample = sampleVisibleDistance(visSegs, d);
        if (!sample || sample.len < 0.5) continue;
        if (labelTicks.some(([tx, ty]) => Math.hypot(sample.sx - tx, sample.sy - ty) < 22)) continue;
        arrowAnchors.push({
          x: sample.sx,
          y: sample.sy,
          angle: Math.atan2(sample.dy, sample.dx),
        });
      }
    }

    // Clip band fill, contact boundaries, dashed centerline, and directional arrowheads to calculation_domain.
    ctx.save();
    const domainPolys = geoPolygons(v.calculation_domain);
    if (domainPolys.length) {
      ctx.beginPath();
      for (const poly of domainPolys) {
        for (const ring of poly) trace(ctx, ring.map(project), true);
      }
      ctx.clip('evenodd');
    }

    // 1. Visibility band fill
    const bandPolys = geoPolygons(v.geometry);
    if (bandPolys.length) {
      ctx.fillStyle = style.fill;
      for (const poly of bandPolys) {
        ctx.beginPath();
        for (const ring of poly) trace(ctx, ring.map(project), true);
        ctx.fill('evenodd');
      }
    }

    // 2. Crisp solid contact boundaries (never outline the computation box)
    const boundaries = asLines(v.boundaries);
    if (boundaries.length) {
      ctx.beginPath();
      for (const line of boundaries) trace(ctx, line.map(project));
      ctx.strokeStyle = style.outline;
      ctx.lineWidth = 1.85;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
    } else if (v.boundaries === undefined && bandPolys.length) {
      ctx.strokeStyle = style.outline;
      ctx.lineWidth = 1.6;
      ctx.lineJoin = 'round';
      for (const poly of bandPolys) {
        ctx.beginPath();
        for (const ring of poly) trace(ctx, ring.map(project), true);
        ctx.stroke();
      }
    }

    // 3. Bright dashed centerline
    if (stitchedCenterlines.length) {
      ctx.beginPath();
      for (const {pts} of stitchedCenterlines) trace(ctx, pts.map(project));
      ctx.strokeStyle = style.center;
      ctx.lineWidth = 2.0;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.setLineDash([7, 5]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 4. Subtle direction arrowheads pointing along increasing time
    for (const arrow of arrowAnchors) {
      ctx.save();
      ctx.translate(arrow.x, arrow.y);
      ctx.rotate(arrow.angle);
      ctx.beginPath();
      ctx.moveTo(5.5, 0);
      ctx.lineTo(-4, -3.5);
      ctx.lineTo(-1.8, 0);
      ctx.lineTo(-4, 3.5);
      ctx.closePath();
      ctx.strokeStyle = palette.labelHalo;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.fillStyle = style.center;
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();

    // 5. Crisp haloed time labels & tick marks (drawn unclipped so text is never truncated at domain edge)
    if (plannedLabels.length) {
      ctx.save();
      for (const item of plannedLabels) {
        ctx.beginPath();
        ctx.moveTo(item.sx - item.nx * 3.5, item.sy - item.ny * 3.5);
        ctx.lineTo(item.sx + item.nx * 6, item.sy + item.ny * 6);
        ctx.strokeStyle = palette.labelHalo;
        ctx.lineWidth = 3.2;
        ctx.lineCap = 'round';
        ctx.stroke();
        ctx.strokeStyle = style.tick;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        this.drawHaloText(
          item.text,
          item.lx,
          item.ly,
          style.tick,
          palette,
          '600 11px ui-monospace, SFMono-Regular, Menlo, monospace',
          'center',
        );
      }
      ctx.restore();
    }
  }

  drawHoverPoint(project, palette) {
    const hp = this.data.hoverPoint;
    const lon = hp?.lon ?? hp?.longitude;
    const lat = hp?.lat ?? hp?.latitude;
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    const [x, y] = project([lon, lat]);
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = palette.hoverCross;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - 10, y);
    ctx.lineTo(x - 6, y);
    ctx.moveTo(x + 6, y);
    ctx.lineTo(x + 10, y);
    ctx.moveTo(x, y - 10);
    ctx.lineTo(x, y - 6);
    ctx.moveTo(x, y + 6);
    ctx.lineTo(x, y + 10);
    ctx.stroke();
    ctx.restore();
  }

  drawGpsLocation(project, px) {
    const loc = this.data.gpsLocation;
    if (!loc || !Number.isFinite(loc.longitude) || !Number.isFinite(loc.latitude)) return;
    const [x, y] = project([loc.longitude, loc.latitude]);
    const ctx = this.ctx;
    ctx.save();
    if (Number.isFinite(loc.accuracy) && loc.accuracy > 0 && loc.accuracy <= 500) {
      const radius = Math.min(200, Math.max(9, loc.accuracy * px));
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(59, 130, 246, 0.16)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.48)';
      ctx.lineWidth = 1.1;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(x, y, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = '#3b82f6';
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  drawStation(project, palette, width, height) {
    const station = this.data.station;
    if (!station || !Number.isFinite(station.longitude) || !Number.isFinite(station.latitude)) return;
    const [x, y] = project([station.longitude, station.latitude]);
    const ctx = this.ctx;
    ctx.save();

    // Glowing cyan aura
    ctx.beginPath();
    ctx.arc(x, y, 14, 0, Math.PI * 2);
    ctx.fillStyle = palette.stationGlow;
    ctx.fill();

    // Crisp cyan ring
    ctx.beginPath();
    ctx.arc(x, y, 8.5, 0, Math.PI * 2);
    ctx.strokeStyle = palette.stationRing;
    ctx.lineWidth = 2.2;
    ctx.stroke();

    // Crisp crosshair with halo
    const drawCross = () => {
      ctx.beginPath();
      ctx.moveTo(x - 14, y);
      ctx.lineTo(x - 5, y);
      ctx.moveTo(x + 5, y);
      ctx.lineTo(x + 14, y);
      ctx.moveTo(x, y - 14);
      ctx.lineTo(x, y - 5);
      ctx.moveTo(x, y + 5);
      ctx.lineTo(x, y + 14);
      ctx.stroke();
    };
    ctx.lineCap = 'round';
    ctx.strokeStyle = palette.labelHalo;
    ctx.lineWidth = 3.2;
    drawCross();
    ctx.strokeStyle = palette.stationCross;
    ctx.lineWidth = 1.6;
    drawCross();

    // Center pinpoint
    ctx.beginPath();
    ctx.arc(x, y, 2, 0, Math.PI * 2);
    ctx.fillStyle = palette.stationRing;
    ctx.fill();

    // Subtle label pill if station.label is provided
    const label = typeof station.label === 'string' ? station.label.trim() : '';
    if (label) {
      ctx.font = '600 11.5px system-ui, -apple-system, sans-serif';
      const textW = ctx.measureText(label).width;
      const padX = 8;
      const pillW = textW + padX * 2;
      const pillH = 22;
      let px = x + 16;
      if (px + pillW > width - 8) px = x - 16 - pillW;
      px = Math.max(8, Math.min(width - pillW - 8, px));
      const py = Math.max(8, Math.min(height - pillH - 8, y - pillH / 2));

      roundRectPath(ctx, px, py, pillW, pillH, 6);
      ctx.fillStyle = palette.stationPillBg;
      ctx.fill();
      ctx.strokeStyle = palette.stationPillStroke;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = palette.stationPillText;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, px + padX, py + pillH / 2 + 0.5);
    }

    ctx.restore();
  }
}
