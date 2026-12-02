import {getBytes, checkedJSON, checkedEvents} from './data.mjs';
import {loadFirstScreen} from './first-screen.mjs';
import {weatherCondition, visibleDetailEntries, dataNotices, brightnessLabel} from './presentation.mjs';
import {SatelliteMap, geoPolygons, nearestEvent} from './map.mjs';
import {loadCampusLandmarks, describeCampusLocation} from './basemap.mjs';
import {REFERENCE_LON, REFERENCE_LAT, compassDirection, approximateSkyPositions, horizonRotationDeg, amapNavUrl} from './sky.mjs';
import {buildEventICS} from './ics.mjs';
import {TARGETS, WEATHER, REASONS, present, number, classifySatellite, formatTime, formatClock, formatDateShort, eventKey, filterEvents, validateSnapshot, visibilityAt} from './core.mjs';

const ZONE = 'Asia/Shanghai';
const THEME_KEY = 'sjtu-transit-theme';
const STATION_KEY = 'sjtu-transit-station-v1';
const CACHE_NAME = 'transit-snapshot-v2';
const PAGE_STEP = 50;
const EAST_M = 95_300;
const NORTH_M = 111_200;
const SVG_NS = 'http://www.w3.org/2000/svg';

const $ = id => document.getElementById(id);

const state = {
  theme: 'dark',
  manifest: null,
  events: [],
  filtered: [],
  campus: null,
  campusPolygons: [],
  buildingPolygons: [],
  landmarks: [],
  weather: null,
  selected: null,
  station: null,
  gpsLocation: null,
  hoverPoint: null,
  view: 'browse', // 'browse' | 'detail'
  diagramMode: 'horizon', // 'horizon' | 'celestial'
  visibleCount: PAGE_STEP,
  includePast: false,
  partial: false,
  offline: false,
  loading: false,
  fullLoading: false,
  hasFittedInitial: false,
  buildingsRequested: false,
  loadError: '',
  assetWarnings: [],
  sharedKey: null,
  lastLoadedAt: 0,
  filters: {
    target: 'all',
    window: 'all',
    search: '',
    clearOnly: true,
    hideStarlink: false,
    hideHighOrbit: true,
    insideOnly: false,
    sizedOnly: false,
    minAltitude: 15,
    sort: 'time',
  },
};

let mapNoticeTimer = null;
let actionToastTimer = null;

function el(tag, text, attrs = {}) {
  const element = document.createElement(tag);
  if (text !== undefined && text !== null) element.textContent = text;
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) element.setAttribute(k, String(v));
  }
  return element;
}

function svgEl(tag, attrs = {}, text) {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) element.setAttribute(k, String(v));
  }
  if (text !== undefined && text !== null) element.textContent = text;
  return element;
}

function renderDL(containerId, entries) {
  const container = $(containerId);
  if (!container) return;
  const rows = [];
  for (const [label, value] of entries) {
    const row = el('div');
    row.append(el('dt', label));
    const dd = el('dd');
    if (value instanceof Node) dd.append(value);
    else dd.textContent = value;
    row.append(dd);
    rows.push(row);
  }
  container.replaceChildren(...rows);
}

function stamp(value, detailed = false) {
  return value ? `${formatTime(value, ZONE, detailed)} CST` : '未知';
}

function quantity(value, unit, digits = 2) {
  return present(value) ? `${number(value, digits)} ${unit}` : '未知';
}

function formatDistance(meters) {
  if (!present(meters)) return '未知';
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

function formatCompactTime(iso, anchorMs) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const eventDay = formatDateShort(ms, ZONE);
  const anchorDay = formatDateShort(anchorMs, ZONE);
  if (eventDay === anchorDay) return formatClock(ms, ZONE);
  return `${eventDay.slice(5)} ${formatClock(ms, ZONE)}`;
}

function countdownInfo(targetMs, nowMs = Date.now()) {
  if (!Number.isFinite(targetMs)) return {text: '—', urgency: 'normal'};
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= -60) return {text: '已结束', urgency: 'past'};
  if (diffSec <= 0) return {text: '正在凌星', urgency: 'soon'};
  if (diffSec < 60) return {text: `${diffSec}s 后`, urgency: 'soon'};
  if (diffSec < 3600) {
    const m = Math.floor(diffSec / 60);
    const s = diffSec % 60;
    return {text: `${m}分${String(s).padStart(2, '0')}秒`, urgency: diffSec <= 900 ? 'soon' : 'normal'};
  }
  if (diffSec < 86400) {
    const h = Math.floor(diffSec / 3600);
    const m = Math.floor((diffSec % 3600) / 60);
    return {text: `${h}小时${m}分`, urgency: 'normal'};
  }
  const d = Math.floor(diffSec / 86400);
  const h = Math.floor((diffSec % 86400) / 3600);
  return {text: `${d}天${h}小时`, urgency: 'normal'};
}

function getHashEventKey() {
  try {
    return new URLSearchParams(location.hash.slice(1)).get('event');
  } catch {
    return null;
  }
}

function setHashEventKey(event) {
  try {
    const url = new URL(location.href);
    url.hash = event ? new URLSearchParams({event: eventKey(event)}).toString() : '';
    history.replaceState(null, '', url);
  } catch {
    // Ignore history API restrictions.
  }
}

function isSnapshotExpired(manifest = state.manifest, nowMs = Date.now()) {
  if (!manifest) return false;
  const toMs = Date.parse(manifest.to_time);
  return Number.isFinite(toMs) && nowMs >= toMs;
}

function showMapNotice(text, durationMs = 3600) {
  const notice = $('map-notice');
  if (!notice) return;
  if (mapNoticeTimer) clearTimeout(mapNoticeTimer);
  notice.textContent = text;
  notice.hidden = false;
  mapNoticeTimer = setTimeout(() => {
    notice.hidden = true;
    mapNoticeTimer = null;
  }, durationMs);
}

function showActionToast(text, durationMs = 3000) {
  const toast = $('action-toast');
  if (!toast) return;
  if (actionToastTimer) clearTimeout(actionToastTimer);
  toast.textContent = text;
  actionToastTimer = setTimeout(() => {
    toast.textContent = '';
    actionToastTimer = null;
  }, durationMs);
}

function stationPlaceName(loc = state.station) {
  if (!loc) return null;
  return describeCampusLocation(loc.longitude, loc.latitude, state.landmarks);
}

function readSavedTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function readSavedStation() {
  try {
    const raw = localStorage.getItem(STATION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && present(parsed.latitude) && present(parsed.longitude) &&
        Math.abs(parsed.latitude) <= 90 && Math.abs(parsed.longitude) <= 180) {
      return {latitude: parsed.latitude, longitude: parsed.longitude};
    }
  } catch {
    // Ignore storage errors.
  }
  return null;
}

function saveStation(loc) {
  try {
    if (loc) localStorage.setItem(STATION_KEY, JSON.stringify({latitude: loc.latitude, longitude: loc.longitude}));
    else localStorage.removeItem(STATION_KEY);
  } catch {
    // Ignore storage errors.
  }
}

/* ==================== MAP INSTANCE ==================== */

const map = new SatelliteMap(
  $('campus-map'),
  $('map-scale'),
  $('map-scale-value'),
  {
    onSelectPoint: ([lon, lat]) => {
      setStation({latitude: lat, longitude: lon}, {save: true, announce: true});
    },
    onHover: info => handleMapHover(info),
  },
);

function syncMap() {
  const stationData = state.station
    ? {
        latitude: state.station.latitude,
        longitude: state.station.longitude,
        label: stationPlaceName(state.station) || '拍摄站位',
      }
    : null;
  map.set({
    campus: state.campusPolygons,
    buildings: state.buildingPolygons,
    selectedEvent: state.selected,
    station: stationData,
    gpsLocation: state.gpsLocation,
    hoverPoint: state.hoverPoint,
  });
}

function handleMapHover(info) {
  const tooltip = $('map-tooltip');
  const canvas = $('campus-map');
  if (!info) {
    state.hoverPoint = null;
    if (tooltip) tooltip.hidden = true;
    if (canvas) delete canvas.dataset.hover;
    syncMap();
    return;
  }
  state.hoverPoint = {lon: info.lon, lat: info.lat};
  syncMap();

  const place = describeCampusLocation(info.lon, info.lat, state.landmarks);
  const local = state.selected ? visibilityAt(state.selected, {latitude: info.lat, longitude: info.lon}) : null;
  if (canvas) canvas.dataset.hover = local?.inside ? 'band' : '';

  if (!tooltip) return;
  if (!state.selected && !place) {
    tooltip.hidden = true;
    return;
  }

  const title = place || `${info.lat.toFixed(5)}°N, ${info.lon.toFixed(5)}°E`;
  let subtitle = '点击设为拍摄站位';
  if (state.selected && local) {
    if (local.outside_chart) {
      subtitle = '超出计算范围';
    } else if (local.inside) {
      subtitle = local.minimum_time
        ? `✓ 区域内 · 当地约 ${formatClock(local.minimum_time, ZONE, 2)} CST`
        : '✓ 区域内 · 点击设为站位';
    } else if (present(local.distance_m)) {
      subtitle = `距可见带 ${formatDistance(local.distance_m)}`;
    }
  }

  tooltip.replaceChildren(el('strong', title), el('span', subtitle));
  tooltip.hidden = false;

  const frame = canvas.parentElement;
  if (frame) {
    const fw = frame.clientWidth;
    const fh = frame.clientHeight;
    const tw = tooltip.offsetWidth;
    const th = tooltip.offsetHeight;
    let left = info.x + 14;
    if (left + tw > fw - 8) left = info.x - tw - 14;
    left = Math.max(8, Math.min(fw - tw - 8, left));
    let top = info.y - th - 12;
    if (top < 8) top = info.y + 16;
    top = Math.max(8, Math.min(fh - th - 8, top));
    tooltip.style.left = `${Math.round(left)}px`;
    tooltip.style.top = `${Math.round(top)}px`;
  }
}

/* ==================== THEME, CLOCK, SKY STRIP & WEATHER PILL ==================== */

function applyTheme(theme, persist = true) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', state.theme === 'light' ? '#eef3f8' : '#0b1220');
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, state.theme);
    } catch {
      // Ignore storage errors.
    }
  }
  map.setTheme(state.theme);
  if (state.selected) drawTransitDiagram(state.selected);
}

function updateClockAndCountdowns() {
  const nowMs = Date.now();
  const clockEl = $('live-clock');
  if (clockEl) clockEl.textContent = formatClock(nowMs, ZONE);

  const chips = document.querySelectorAll('[data-countdown-at]');
  for (const chip of chips) {
    const targetMs = Number(chip.dataset.countdownAt);
    const info = countdownInfo(targetMs, nowMs);
    if (chip.textContent !== info.text) chip.textContent = info.text;
    if (chip.dataset.urgency !== info.urgency) chip.dataset.urgency = info.urgency;
    const status = info.urgency === 'past' ? 'ended' : '';
    if (chip.dataset.status !== status) {
      if (status) chip.dataset.status = status;
      else delete chip.dataset.status;
    }
  }
}

function updateSkyStrip() {
  const pos = approximateSkyPositions(Date.now() / 1000);
  for (const [body, info] of [['sun', pos.sun], ['moon', pos.moon]]) {
    const chip = $(`sky-${body}`);
    const val = $(`sky-${body}-val`);
    if (!chip || !val) continue;
    const elDeg = info.elevationDeg;
    if (elDeg <= 0) {
      val.textContent = '地平线下';
      chip.dataset.visible = 'false';
    } else if (elDeg <= 5) {
      val.textContent = `${elDeg.toFixed(1)}° 偏低`;
      chip.dataset.visible = 'true';
    } else {
      val.textContent = `${elDeg.toFixed(1)}° ${compassDirection(info.azimuthDeg)}`;
      chip.dataset.visible = 'true';
    }
  }
}

function updateWeatherPill() {
  const pill = $('weather-pill');
  const iconEl = $('weather-pill-icon');
  const textEl = $('weather-pill-text');
  if (!pill || !iconEl || !textEl) return;

  if (!state.weather) {
    iconEl.textContent = '☁';
    textEl.textContent = state.manifest ? '天气未载入' : '天气读取中';
    delete pill.dataset.kind;
    return;
  }

  const cond = weatherCondition(state.weather, Date.now());
  if (cond.kind === 'clear') {
    iconEl.textContent = '☀';
    textEl.textContent = present(cond.cloud) ? `晴 · ${Math.round(cond.cloud)}%` : '晴';
    pill.dataset.kind = 'clear';
  } else if (cond.kind === 'overcast') {
    iconEl.textContent = '☁';
    textEl.textContent = present(cond.cloud) ? `阴 · ${Math.round(cond.cloud)}%` : '阴';
    pill.dataset.kind = 'overcast';
  } else {
    iconEl.textContent = '☁';
    textEl.textContent = isSnapshotExpired() ? '历史天气' : '天气未载入';
    delete pill.dataset.kind;
  }
}

/* ==================== STATUS BADGE, BANNER & DIALOG ==================== */

function updateDataStateAndBanner() {
  const btn = $('data-state-btn');
  const text = $('data-state-text');
  const banner = $('snapshot-banner');
  const bannerText = $('snapshot-banner-text');
  const bannerAction = $('snapshot-banner-action');

  const expired = isSnapshotExpired();

  if (state.loading && !state.manifest) {
    btn.dataset.state = 'loading';
    text.textContent = '读取中';
    banner.hidden = true;
    return;
  }

  if (state.loadError && !state.manifest) {
    btn.dataset.state = 'error';
    text.textContent = '读取失败';
    banner.hidden = false;
    banner.dataset.kind = 'error';
    bannerText.textContent = state.loadError;
    bannerAction.textContent = '重试';
    return;
  }

  if (state.offline) {
    btn.dataset.state = 'stale';
    text.textContent = '离线缓存';
    banner.hidden = false;
    banner.dataset.kind = 'warn';
    bannerText.textContent = `当前为本机离线缓存快照（生成于 ${formatTime(state.manifest.generated_at, ZONE).slice(0, 16)} CST）。`;
    bannerAction.textContent = '重新检查数据';
    return;
  }

  if (expired) {
    btn.dataset.state = 'stale';
    text.textContent = '历史快照';
    banner.hidden = false;
    banner.dataset.kind = 'warn';
    bannerText.textContent = `当前预报快照覆盖至 ${formatTime(state.manifest.to_time, ZONE).slice(0, 16)} CST（已过时效），正在浏览历史快照事件。`;
    bannerAction.textContent = '重新检查数据';
    return;
  }

  if (state.loadError) {
    btn.dataset.state = 'error';
    text.textContent = '更新失败';
    banner.hidden = false;
    banner.dataset.kind = 'error';
    bannerText.textContent = state.loadError;
    bannerAction.textContent = '重新检查数据';
    return;
  }

  if (state.partial) {
    btn.dataset.state = 'loading';
    text.textContent = '载入完整库';
    banner.hidden = false;
    banner.dataset.kind = 'info';
    bannerText.textContent = '已显示首屏预览，正在后台载入完整事件库…';
    bannerAction.textContent = '刷新';
    return;
  }

  btn.dataset.state = 'ready';
  text.textContent = '预报有效';
  banner.hidden = true;
}

function renderStatusDialog() {
  const notices = dataNotices({
    manifest: state.manifest,
    selected: state.selected,
    backend: null,
    loadError: state.loadError,
  });
  for (const warn of [...new Set(state.assetWarnings)]) {
    notices.push({level: 'warning', text: warn});
  }
  const order = ['critical', 'warning', 'info'];
  notices.sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));

  const listEl = $('data-notices');
  if (listEl) {
    listEl.replaceChildren(...notices.map(item => {
      const levelAttr = item.level === 'critical' ? 'error' : item.level;
      const prefix = {critical: '提示', warning: '注意', info: '说明'}[item.level] || '信息';
      const body = item.text || REASONS[item.code] || item.code;
      return el('li', `${prefix}：${body}`, {'data-level': levelAttr});
    }));
  }

  const m = state.manifest;
  if (!m) {
    renderDL('metadata-fields', [['状态', state.loading ? '正在读取预报清单…' : '暂无已载入数据']]);
    return;
  }

  const entries = visibleDetailEntries([
    ['显示时区', 'CST（北京时间，UTC+08:00）'],
    ['数据模式', state.offline ? '本机离线缓存' : state.partial ? '首屏预览（后台加载完整库）' : `完整快照（${state.events.length} 条事件）`],
    ['预报生成时间', stamp(m.generated_at)],
    ['预报覆盖窗口', `${formatTime(m.from_time, ZONE).slice(0, 16)} → ${formatTime(m.to_time, ZONE).slice(0, 16)} CST`],
    ['轨道来源 / 数量', m.catalog_source ? `${m.catalog_source} / ${m.catalog_count ?? '—'}` : null],
    ['轨道下载时间', m.catalog_fetched_at ? stamp(m.catalog_fetched_at) : null],
    ['主站最后检查', m.catalog_checked_at ? stamp(m.catalog_checked_at) : null],
    ['上游发布时间', m.primary_upstream_updated_at ? stamp(m.primary_upstream_updated_at) : null],
    ['日月星历', m.ephemeris || null],
    ['天气模型更新', m.weather_status?.model_updated_at ? stamp(m.weather_status.model_updated_at) : null],
    ['天气预报模型', Array.isArray(m.weather_status?.models) ? m.weather_status.models.join(', ') : null],
    ['轨道目录 SHA256', m.catalog_sha256 ? `${m.catalog_sha256.slice(0, 16)}…` : null],
  ]);
  renderDL('metadata-fields', entries);
}

/* ==================== FILTERING & EVENT LIST ==================== */

function computeWindowBounds() {
  const m = state.manifest;
  if (!m) return {from: 0, to: Infinity, anchorMs: Date.now()};
  const mFrom = Date.parse(m.from_time);
  const mTo = Date.parse(m.to_time);
  const anchorMs = state.includePast ? mFrom : Date.now();
  const win = state.filters.window;

  if (win === 'all') return {from: mFrom, to: mTo, anchorMs};
  if (win === '24h') {
    const start = Math.max(mFrom, anchorMs);
    return {from: start, to: Math.min(mTo, start + 86400_000), anchorMs};
  }
  const dayStr = formatDateShort(anchorMs, ZONE);
  const todayStart = Date.parse(`${dayStr}T00:00:00+08:00`);
  const tomorrowStart = todayStart + 86400_000;
  const dayAfterStart = tomorrowStart + 86400_000;
  if (win === 'today') {
    return {from: Math.max(mFrom, todayStart), to: Math.min(mTo, tomorrowStart), anchorMs};
  }
  if (win === 'tomorrow') {
    return {from: Math.max(mFrom, tomorrowStart), to: Math.min(mTo, dayAfterStart), anchorMs};
  }
  return {from: mFrom, to: mTo, anchorMs};
}

function buildFilterSpec({overrideClearOnly = null} = {}) {
  const {from, to, anchorMs} = computeWindowBounds();
  const useClear = overrideClearOnly !== null ? overrideClearOnly : state.filters.clearOnly;
  return {
    spec: {
      from,
      to,
      target: state.filters.target,
      search: state.filters.search,
      minAltitude: state.filters.minAltitude,
      minDiameter: 0,
      keepUnknown: true,
      maxDistance: null,
      weather: (useClear && state.weather) ? 'clear' : 'all',
      sort: state.filters.sort,
      insideOnly: state.filters.insideOnly && Boolean(state.station),
      hideStarlink: state.filters.hideStarlink,
      hideHighOrbit: state.filters.hideHighOrbit,
      featuredOrSizedOnly: state.filters.sizedOnly,
    },
    anchorMs,
  };
}

function syncFilterControlsUI() {
  for (const btn of document.querySelectorAll('.seg-btn[data-target]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.target === state.filters.target));
  }
  for (const btn of document.querySelectorAll('.window-chip[data-window]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.window === state.filters.window));
  }
  const searchInput = $('search');
  if (searchInput && searchInput.value !== state.filters.search) searchInput.value = state.filters.search;
  const clearBtn = $('search-clear');
  if (clearBtn) clearBtn.hidden = !state.filters.search;

  $('chip-clear')?.setAttribute('aria-pressed', String(state.filters.clearOnly));
  $('chip-hide-starlink')?.setAttribute('aria-pressed', String(state.filters.hideStarlink));
  $('chip-hide-geo')?.setAttribute('aria-pressed', String(state.filters.hideHighOrbit));

  const insideBtn = $('chip-inside-only');
  if (insideBtn) {
    insideBtn.disabled = !state.station;
    insideBtn.setAttribute('aria-pressed', String(state.filters.insideOnly && Boolean(state.station)));
  }

  const sortEl = $('sort');
  if (sortEl) sortEl.value = state.filters.sort;
  const altEl = $('min-altitude');
  if (altEl) altEl.value = String(state.filters.minAltitude);
  const sizedEl = $('sized-only');
  if (sizedEl) sizedEl.checked = state.filters.sizedOnly;
}

function buildTierBadge(event, cls) {
  if (cls.isStation) return el('span', '★ 空间站', {class: 'event-tier-badge', 'data-tier': 'station'});
  if (cls.featured) {
    const label = cls.hasSize ? `★ ${event.object_angular_diameter_arcsec.toFixed(1)}″` : '★ 重点';
    return el('span', label, {class: 'event-tier-badge', 'data-tier': 'featured'});
  }
  if (cls.hasSize) {
    return el('span', `${event.object_angular_diameter_arcsec.toFixed(1)}″`, {class: 'event-tier-badge', 'data-tier': 'sized'});
  }
  if (cls.isHighOrbit) {
    return el('span', 'GEO', {class: 'event-tier-badge', 'data-tier': 'high_orbit'});
  }
  if (event.satellite_sunlit === true && present(event.satellite_magnitude)) {
    return el('span', `约 ${event.satellite_magnitude.toFixed(1)} 等`, {class: 'event-tier-badge'});
  }
  return null;
}

function createEventCard(event, anchorMs, selectedKey, nowMs) {
  const key = eventKey(event);
  const isSelected = key === selectedKey;
  const cls = classifySatellite(event);
  const minMs = Date.parse(event.minimum_time);
  const cond = weatherCondition(state.weather, event.minimum_time);
  const alt = event.target_altitude_deg ?? event.altitude_deg;
  const az = event.target_azimuth_deg ?? event.azimuth_deg;

  const card = el('li', undefined, {
    class: 'event-card',
    'data-event-key': key,
    'data-target': event.target,
    'data-featured': String(cls.featured),
    'data-selected': String(isSelected),
    tabindex: '0',
  });

  const body = el('div', undefined, {class: 'event-card-body'});
  const top = el('div', undefined, {class: 'event-card-top'});
  top.append(
    el('span', event.target === 'sun' ? '☀ 凌日' : '☾ 凌月', {class: 'event-badge', 'data-target': event.target}),
    el('span', event.name, {class: 'event-name', title: `${event.name} (NORAD ${event.identifier})`}),
  );
  const tierBadge = buildTierBadge(event, cls);
  if (tierBadge) top.append(tierBadge);
  body.append(top);

  const meta = el('div', undefined, {class: 'event-card-meta'});
  meta.append(
    el('span', formatCompactTime(event.minimum_time, anchorMs), {class: 'event-time'}),
    el('span', '·', {class: 'event-sep', 'aria-hidden': 'true'}),
    el('span', `${Math.round(alt)}° ${compassDirection(az)}`, {class: 'event-metric'}),
    el('span', '·', {class: 'event-sep', 'aria-hidden': 'true'}),
    el('span', `${(event.duration_ms / 1000).toFixed(2)}s`, {class: 'event-metric'}),
  );

  if (cond.kind === 'clear' || cond.kind === 'overcast') {
    const wIcon = cond.kind === 'clear' ? '☀' : '☁';
    const wWord = cond.kind === 'clear' ? '晴' : '阴';
    const wText = present(cond.cloud) ? `${wIcon} ${wWord} ${Math.round(cond.cloud)}%` : `${wIcon} ${wWord}`;
    meta.append(el('span', wText, {class: 'event-weather-tag', 'data-kind': cond.kind}));
  }

  if (state.station) {
    const local = visibilityAt(event, state.station);
    if (local) {
      if (local.outside_chart) {
        meta.append(el('span', '超出范围', {class: 'event-station-tag', 'data-inside': 'false'}));
      } else if (local.inside) {
        meta.append(el('span', '✓ 区域内', {class: 'event-station-tag', 'data-inside': 'true'}));
      } else if (present(local.distance_m)) {
        meta.append(el('span', `距带 ${formatDistance(local.distance_m)}`, {class: 'event-station-tag', 'data-inside': 'false'}));
      }
    }
  }
  body.append(meta);

  const right = el('div', undefined, {class: 'event-card-right'});
  const cd = countdownInfo(minMs, nowMs);
  const cdChip = el('span', cd.text, {
    class: 'countdown-chip',
    'data-countdown-at': String(minMs),
    'data-urgency': cd.urgency,
    ...(cd.urgency === 'past' ? {'data-status': 'ended'} : {}),
  });
  const detailBtn = el('button', '详情 →', {
    type: 'button',
    class: 'event-detail-btn',
    'aria-label': `查看 ${event.name} 拍摄详情`,
  });
  detailBtn.addEventListener('click', e => {
    e.stopPropagation();
    selectEvent(event, {openDetail: true, fitMap: true});
  });

  right.append(cdChip, detailBtn);
  card.append(body, right);

  const onActivate = () => {
    const alreadySelected = state.selected && eventKey(state.selected) === key;
    selectEvent(event, {openDetail: Boolean(alreadySelected), fitMap: true});
  };
  card.addEventListener('click', onActivate);
  card.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onActivate();
    }
  });

  return card;
}

function updateSelectedCardHighlight() {
  const selKey = state.selected ? eventKey(state.selected) : null;
  for (const li of $('event-list').children) {
    li.dataset.selected = String(li.dataset.eventKey === selKey);
  }
}

function renderListAndSelection({autoSelect = true} = {}) {
  syncFilterControlsUI();
  if (!state.manifest) return;

  const nowMs = Date.now();
  const filterNow = state.includePast ? NaN : nowMs;
  const {spec, anchorMs} = buildFilterSpec();
  state.filtered = filterEvents(state.events, spec, state.station, state.weather, filterNow);

  // Maintain or choose selected event
  const selKey = state.selected ? eventKey(state.selected) : null;
  const keepShared = selKey && state.sharedKey === selKey;
  const inFiltered = selKey && state.filtered.some(e => eventKey(e) === selKey);

  if (state.selected && !inFiltered && !keepShared && state.view !== 'detail') {
    state.selected = null;
  }
  if (!state.selected && autoSelect && state.filtered.length) {
    state.selected = state.includePast ? state.filtered[0] : nearestEvent(state.filtered, nowMs);
  }

  // Summary & featured count
  const totalInSnapshot = state.manifest.event_count ?? state.events.length;
  const shownTotal = state.filtered.length;
  const summaryEl = $('result-summary');
  if (summaryEl) {
    if (state.partial) {
      summaryEl.textContent = `预览 ${shownTotal} 条 · 完整库载入中（共 ${totalInSnapshot} 条）`;
    } else if (state.filters.sort === 'distance' && !state.station) {
      summaryEl.textContent = `${shownTotal} / ${totalInSnapshot} 条 · 未设站位按时间排序`;
    } else {
      summaryEl.textContent = `${shownTotal} / ${totalInSnapshot} 条符合条件`;
    }
  }

  const featuredNum = state.filtered.reduce((acc, ev) => acc + (classifySatellite(ev).featured ? 1 : 0), 0);
  const featEl = $('featured-count');
  if (featEl) {
    featEl.hidden = featuredNum === 0;
    if (featuredNum > 0) featEl.textContent = `★ ${featuredNum} 重点`;
  }

  // Render cards incrementally
  const listEl = $('event-list');
  const msgEl = $('list-message');
  const loadMoreBtn = $('load-more');
  const activeKey = state.selected ? eventKey(state.selected) : null;

  if (!state.filtered.length) {
    listEl.replaceChildren();
    loadMoreBtn.hidden = true;
    msgEl.hidden = false;

    if (state.filters.clearOnly && state.weather) {
      const {spec: allWeatherSpec} = buildFilterSpec({overrideClearOnly: false});
      const allWeatherMatches = filterEvents(state.events, allWeatherSpec, state.station, state.weather, filterNow);
      if (allWeatherMatches.length > 0) {
        const showAllBtn = el('button', `显示全部天气（含阴天，共 ${allWeatherMatches.length} 条）`, {
          type: 'button',
          class: 'btn-primary btn-xs',
          style: 'margin-top:8px;',
        });
        showAllBtn.addEventListener('click', () => {
          state.filters.clearOnly = false;
          state.visibleCount = PAGE_STEP;
          renderAll();
        });
        msgEl.replaceChildren(
          el('div', '当前筛选时段预报以多云/阴天为主，暂无晴朗事件。'),
          showAllBtn,
        );
      } else {
        renderEmptyWithReset(msgEl);
      }
    } else {
      renderEmptyWithReset(msgEl);
    }
  } else {
    msgEl.hidden = true;
    const slice = state.filtered.slice(0, state.visibleCount);
    listEl.replaceChildren(...slice.map(ev => createEventCard(ev, anchorMs, activeKey, nowMs)));

    const remaining = state.filtered.length - slice.length;
    if (remaining > 0) {
      loadMoreBtn.hidden = false;
      loadMoreBtn.textContent = `加载更多（剩余 ${remaining} 条）`;
    } else {
      loadMoreBtn.hidden = true;
    }
  }

  updateMapHUD();
  syncMap();
  if (state.view === 'detail' && state.selected) {
    renderDetail();
  }
}

function renderEmptyWithReset(msgEl) {
  const resetBtn = el('button', '恢复默认筛选', {
    type: 'button',
    class: 'btn-ghost btn-xs',
    style: 'margin-top:8px;',
  });
  resetBtn.addEventListener('click', () => resetFilters());
  msgEl.replaceChildren(
    el('div', '当前条件下没有符合的凌星事件。可放宽时间窗口、高度角或关闭快捷筛选。'),
    resetBtn,
  );
}

/* ==================== MAP HUD ==================== */

function updateMapHUD() {
  const titleEl = $('hud-title');
  const subEl = $('hud-subtitle');
  const detailBtn = $('hud-detail-btn');
  const e = state.selected;

  if (!e) {
    titleEl.textContent = '闵行校区凌星可见区域';
    subEl.textContent = state.manifest ? '选择左侧事件预览可见带 · 点击地图设拍摄站位' : '正在加载预报数据…';
    detailBtn.hidden = true;
    return;
  }

  const targetTag = e.target === 'sun' ? '☀ 凌日' : '☾ 凌月';
  const alt = e.target_altitude_deg ?? e.altitude_deg;
  const az = e.target_azimuth_deg ?? e.azimuth_deg;
  titleEl.textContent = `${targetTag} · ${e.name}`;

  const parts = [
    `${formatTime(e.minimum_time, ZONE).slice(5)} CST`,
    `${number(alt, 1)}° ${compassDirection(az)}`,
    `${(e.duration_ms / 1000).toFixed(2)}s`,
  ];
  if (state.station) {
    const local = visibilityAt(e, state.station);
    if (local?.inside) parts.push('站位区域内');
    else if (local && present(local.distance_m)) parts.push(`距站位 ${formatDistance(local.distance_m)}`);
  }
  subEl.textContent = parts.join(' · ');
  detailBtn.hidden = state.view === 'detail';
}

/* ==================== SELECTION & VIEW SWITCHING ==================== */

function selectEvent(event, {openDetail = false, fitMap = true, shared = false} = {}) {
  state.selected = event;
  state.sharedKey = shared && event ? eventKey(event) : null;
  if (openDetail && event) {
    setView('detail');
    setHashEventKey(event);
  }
  updateSelectedCardHighlight();
  updateMapHUD();
  syncMap();
  if (fitMap && event) map.fitEvent();
  if (state.view === 'detail' && event) {
    renderDetail();
    $('detail-title')?.focus({preventScroll: true});
  }
  renderStatusDialog();
}

function setView(view) {
  state.view = view === 'detail' ? 'detail' : 'browse';
  $('browse-view').hidden = state.view === 'detail';
  $('detail-view').hidden = state.view !== 'detail';
  updateMapHUD();
  if (state.view === 'detail' && state.selected) {
    renderDetail();
  }
}

/* ==================== DETAIL INSPECTOR ==================== */

function renderStationCard(event) {
  const badgeEl = $('station-badge');
  const placeEl = $('station-place');
  const coordEl = $('station-coord');
  const localWrap = $('station-local-time-wrap');
  const localTimeEl = $('station-local-time');
  const centerDistEl = $('station-centerline-dist');
  const copyCoordBtn = $('copy-coord-btn');
  const navLink = $('nav-amap-link');
  const clearBtn = $('clear-station-btn');

  if (!state.station) {
    badgeEl.textContent = '未设站位';
    delete badgeEl.dataset.state;
    placeEl.textContent = '未选定站位';
    coordEl.textContent = '点击右侧地图任意位置设定拍摄点';
    localWrap.hidden = true;
    copyCoordBtn.hidden = true;
    navLink.hidden = true;
    clearBtn.hidden = true;
    return;
  }

  const {latitude: lat, longitude: lon} = state.station;
  const place = stationPlaceName(state.station);
  placeEl.textContent = place || '已选拍摄站位';
  coordEl.textContent = `${lat.toFixed(5)}°N, ${lon.toFixed(5)}°E (WGS84)`;

  copyCoordBtn.hidden = false;
  navLink.hidden = false;
  navLink.href = amapNavUrl(lon, lat, place || '');
  clearBtn.hidden = false;

  const local = event ? visibilityAt(event, state.station) : null;
  if (!local) {
    badgeEl.textContent = '无法评估';
    delete badgeEl.dataset.state;
    localWrap.hidden = true;
    return;
  }

  if (local.outside_chart) {
    badgeEl.textContent = '超出范围';
    badgeEl.dataset.state = 'outside';
    localWrap.hidden = true;
  } else if (local.inside) {
    badgeEl.textContent = '✓ 区域内';
    badgeEl.dataset.state = 'inside';
    if (local.minimum_time) {
      localWrap.hidden = false;
      localTimeEl.textContent = `${formatClock(local.minimum_time, ZONE, 2)} CST`;
      const notes = [];
      if (present(local.centerline_distance_m)) notes.push(`距中心线约 ${Math.round(local.centerline_distance_m)} m`);
      if (local.near_boundary) notes.push('接近可见带边界（< 5 m）');
      centerDistEl.textContent = notes.join(' · ') || '位于本次凌星可见带内';
    } else {
      localWrap.hidden = true;
    }
  } else if (present(local.distance_m)) {
    badgeEl.textContent = `距可见带 ${formatDistance(local.distance_m)}`;
    badgeEl.dataset.state = local.distance_m <= 300 ? 'nearby' : 'outside';
    localWrap.hidden = true;
  } else {
    badgeEl.textContent = '区域外';
    badgeEl.dataset.state = 'outside';
    localWrap.hidden = true;
  }
}

function drawTransitDiagram(event) {
  const chart = $('transit-diagram');
  const captionEl = $('transit-caption');
  if (!chart || !event) return;

  const isLight = state.theme === 'light';
  const palette = isLight
    ? {
        axis: 'rgba(30, 58, 95, 0.18)',
        horizon: 'rgba(30, 58, 95, 0.34)',
        label: '#4b617a',
        labelStrong: '#0f1f33',
        sunCenter: '#fef08a',
        sunMid: '#f59e0b',
        sunEdge: '#d97706',
        sunStroke: '#b45309',
        moonDark: '#475569',
        moonLit: '#f8fafc',
        moonStroke: '#64748b',
        pathHalo: 'rgba(248, 251, 255, 0.92)',
        pathColor: '#0284c7',
        northColor: '#0369a1',
      }
    : {
        axis: 'rgba(148, 179, 214, 0.22)',
        horizon: 'rgba(148, 179, 214, 0.38)',
        label: '#9ab0c8',
        labelStrong: '#eef4fc',
        sunCenter: '#fef3c7',
        sunMid: '#fbbf24',
        sunEdge: '#d97706',
        sunStroke: '#fcd34d',
        moonDark: '#1e2b3e',
        moonLit: '#e2e8f0',
        moonStroke: '#64748b',
        pathHalo: 'rgba(8, 14, 24, 0.92)',
        pathColor: '#38bdf8',
        northColor: '#7dd3fc',
      };

  const d = event.transit_diagram;
  const az = event.target_azimuth_deg ?? event.azimuth_deg;
  const alt = event.target_altitude_deg ?? event.altitude_deg;
  const obsLat = event.observer?.latitude ?? REFERENCE_LAT;
  const isHorizon = state.diagramMode === 'horizon';
  const rot = isHorizon ? horizonRotationDeg(az, alt, obsLat) : 0;

  const cx = 170;
  const cy = 122;
  const r = 64;

  const modeTitle = isHorizon
    ? '地平视角凌星示意图：天顶朝上，底部平行地平线'
    : '赤道视角凌星示意图：天球北朝上，天球东朝左';
  chart.replaceChildren(
    svgEl('title', {id: 'transit-title'}, modeTitle),
    svgEl('desc', {id: 'transit-desc'}, '按事件参考点绘制，箭头表示卫星穿过日/月视圆盘的相对运动方向。'),
  );

  // Defs: sun gradient + arrow marker
  const defs = svgEl('defs');
  const sunGrad = svgEl('radialGradient', {id: 'sun-disk-grad', cx: '45%', cy: '42%', r: '62%'});
  sunGrad.append(
    svgEl('stop', {offset: '0%', 'stop-color': palette.sunCenter}),
    svgEl('stop', {offset: '72%', 'stop-color': palette.sunMid}),
    svgEl('stop', {offset: '100%', 'stop-color': palette.sunEdge}),
  );
  defs.append(sunGrad);

  const marker = svgEl('marker', {
    id: 'transit-arrow',
    viewBox: '0 0 10 10',
    refX: 8.5,
    refY: 5,
    markerWidth: 6.5,
    markerHeight: 6.5,
    orient: 'auto',
  });
  marker.append(svgEl('path', {d: 'M0 0.8L9.5 5L0 9.2L2.2 5Z', fill: palette.pathColor}));
  defs.append(marker);
  chart.append(defs);

  // Subtle background crosshair centered on disk
  chart.append(
    svgEl('line', {x1: cx - r - 28, y1: cy, x2: cx + r + 28, y2: cy, stroke: palette.axis, 'stroke-width': 1, 'stroke-dasharray': '3 4'}),
    svgEl('line', {x1: cx, y1: cy - r - 24, x2: cx, y2: cy + r + 24, stroke: palette.axis, 'stroke-width': 1, 'stroke-dasharray': '3 4'}),
  );

  // Rotated sky group (celestial-north-up rotated by rot around (cx, cy))
  const skyGroup = svgEl('g', {transform: `rotate(${rot.toFixed(2)} ${cx} ${cy})`});

  // Target disk
  if (event.target === 'sun') {
    skyGroup.append(svgEl('circle', {cx, cy, r, fill: 'url(#sun-disk-grad)', stroke: palette.sunStroke, 'stroke-width': 1.4}));
  } else {
    skyGroup.append(svgEl('circle', {cx, cy, r, fill: palette.moonDark, stroke: palette.moonStroke, 'stroke-width': 1.2}));
    if (present(d?.illuminated_fraction) && present(d?.bright_limb_angle_deg)) {
      const k = 2 * d.illuminated_fraction - 1;
      const pts = [];
      for (let i = 0; i <= 64; i++) {
        const a = -Math.PI / 2 + i * Math.PI / 64;
        pts.push([r * Math.cos(a), r * Math.sin(a)]);
      }
      for (let i = 64; i >= 0; i--) {
        const a = -Math.PI / 2 + i * Math.PI / 64;
        pts.push([-k * r * Math.cos(a), r * Math.sin(a)]);
      }
      const dPath = pts.map(([x, y], idx) => `${idx ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`).join(' ') + 'Z';
      skyGroup.append(svgEl('path', {
        d: dPath,
        fill: palette.moonLit,
        transform: `translate(${cx} ${cy}) rotate(${(-d.bright_limb_angle_deg - 90).toFixed(2)})`,
      }));
      skyGroup.append(svgEl('circle', {cx, cy, r, fill: 'none', stroke: palette.moonStroke, 'stroke-width': 1.1}));
    }
  }

  // Tilted celestial N pointer in horizon mode
  if (isHorizon) {
    const nStart = cy - r - 6;
    const nTip = cy - r - 18;
    const nTextY = cy - r - 26;
    skyGroup.append(
      svgEl('path', {
        d: `M${cx} ${nStart}V${nTip}m-3.2 4.5 3.2-4.5 3.2 4.5`,
        stroke: palette.northColor,
        'stroke-width': 1.4,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        fill: 'none',
      }),
      svgEl('text', {
        x: cx,
        y: nTextY,
        fill: palette.northColor,
        'font-size': 10,
        'font-weight': 700,
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        transform: `rotate(${(-rot).toFixed(2)} ${cx} ${nTextY})`,
      }, 'N'),
    );
  }

  // Satellite path & closest-approach dot
  if (d?.path_arcsec?.length >= 2 && present(d.radius_arcsec) && d.radius_arcsec > 0) {
    const scale = r / d.radius_arcsec;
    const p = d.path_arcsec;
    const mid = p[Math.floor(p.length / 2)];
    const delta = [p.at(-1)[0] - p[0][0], p.at(-1)[1] - p[0][1]];
    const length = Math.hypot(delta[0], delta[1]);
    if (length > 0) {
      const extent = (r + 24) / scale;
      const ends = [-1, 1].map(sign => [
        cx - (mid[0] + sign * (delta[0] / length) * extent) * scale,
        cy - (mid[1] + sign * (delta[1] / length) * extent) * scale,
      ]);
      const linePath = `M${ends[0][0].toFixed(2)} ${ends[0][1].toFixed(2)}L${ends[1][0].toFixed(2)} ${ends[1][1].toFixed(2)}`;
      skyGroup.append(
        svgEl('path', {d: linePath, stroke: palette.pathHalo, 'stroke-width': 4.8, 'stroke-linecap': 'round', fill: 'none'}),
        svgEl('path', {d: linePath, stroke: palette.pathColor, 'stroke-width': 2.4, 'stroke-linecap': 'round', fill: 'none', 'marker-end': 'url(#transit-arrow)'}),
      );
    }
    const mx = cx - mid[0] * scale;
    const my = cy - mid[1] * scale;
    skyGroup.append(
      svgEl('circle', {cx: mx, cy: my, r: 4.5, fill: palette.pathHalo}),
      svgEl('circle', {cx: mx, cy: my, r: 2.8, fill: palette.pathColor}),
    );
  }

  chart.append(skyGroup);

  // Viewport-fixed orientation labels
  const labelStyle = {fill: palette.label, 'font-size': 10.5, 'font-weight': 600};
  chart.append(
    svgEl('text', {x: 10, y: 16, ...labelStyle}, `方位 ${number(az, 1)}° ${compassDirection(az)}`),
    svgEl('text', {x: 330, y: 16, 'text-anchor': 'end', ...labelStyle}, `高度 ${number(alt, 1)}°`),
  );

  if (isHorizon) {
    chart.append(
      svgEl('text', {x: cx, y: 16, 'text-anchor': 'middle', fill: palette.labelStrong, 'font-size': 11, 'font-weight': 700}, '天顶 ↑'),
      svgEl('line', {x1: 108, y1: 222, x2: 232, y2: 222, stroke: palette.horizon, 'stroke-width': 1.2, 'stroke-dasharray': '4 3'}),
      svgEl('text', {x: cx, y: 236, 'text-anchor': 'middle', ...labelStyle}, '地平方向'),
    );
  } else {
    chart.append(
      svgEl('text', {x: cx, y: 16, 'text-anchor': 'middle', fill: palette.labelStrong, 'font-size': 11, 'font-weight': 700}, '天球北 N ↑'),
      svgEl('text', {x: 12, y: cy + 4, fill: palette.labelStrong, 'font-size': 11, 'font-weight': 700}, '东 E'),
    );
  }

  const phaseText = event.target === 'moon'
    ? (present(d?.illuminated_fraction) ? `月相 ${(d.illuminated_fraction * 100).toFixed(1)}%` : '月相待更新')
    : '太阳视圆盘';
  chart.append(
    svgEl('text', {x: 10, y: 236, ...labelStyle}, phaseText),
    svgEl('text', {x: 330, y: 236, 'text-anchor': 'end', fill: palette.pathColor, 'font-size': 10.5, 'font-weight': 600}, d ? '蓝线：卫星路径' : '路径待更新'),
  );

  if (captionEl) {
    captionEl.textContent = isHorizon
      ? `地平视角（相对赤道旋转 ${rot.toFixed(1)}°）：天顶朝上、底线平行地平线，与三脚架/望远镜直视方向一致；小箭头 N 标示天球北方向。`
      : '赤道视角：天球北 N 朝上、天球东 E 朝左，适用于赤道仪构图参考。路径为最小角距附近的直线近似。';
  }

  for (const btn of document.querySelectorAll('[data-diagram-mode]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.diagramMode === state.diagramMode));
  }
}

function renderKeyMetrics(event) {
  const grid = $('key-metrics');
  if (!grid) return;

  const alt = event.target_altitude_deg ?? event.altitude_deg;
  const az = event.target_azimuth_deg ?? event.azimuth_deg;
  const cond = weatherCondition(state.weather, event.minimum_time);
  const bright = brightnessLabel(event);
  const diamText = present(event.object_angular_diameter_arcsec)
    ? `${event.object_angular_diameter_arcsec.toFixed(2)}″`
    : '尺寸未知';
  const rangeSub = present(event.range_km) ? `斜距 ${number(event.range_km, 1)} km` : '';
  const weatherSub = present(cond.cloud)
    ? `云量 ${Math.round(cond.cloud)}%${present(cond.precipitation) && cond.precipitation > 0 ? ` · 降水 ${cond.precipitation.toFixed(1)} mm` : ''}`
    : (WEATHER[event.weather?.decision] || '');
  const moonPhaseSub = event.target === 'moon' && present(event.transit_diagram?.illuminated_fraction)
    ? `月面照明 ${(event.transit_diagram.illuminated_fraction * 100).toFixed(1)}%`
    : '';

  const items = [
    {label: '入凌 (参考点)', value: formatClock(event.start_time, ZONE, 2), sub: 'CST'},
    {label: '最近时刻 (参考点)', value: formatClock(event.minimum_time, ZONE, 2), sub: formatDateShort(event.minimum_time, ZONE)},
    {label: '出凌 (参考点)', value: formatClock(event.end_time, ZONE, 2), sub: 'CST'},
    {label: '持续时长', value: present(event.duration_ms) ? `${(event.duration_ms / 1000).toFixed(2)} s` : '未知', sub: present(event.min_separation_arcsec) ? `最小角距 ${event.min_separation_arcsec.toFixed(1)}″` : ''},
    {label: '目标高度 / 方位', value: `${number(alt, 1)}° · ${compassDirection(az)}`, sub: `方位角 ${number(az, 1)}°`},
    {label: '天气 / 云量', value: cond.label, sub: weatherSub},
    {label: '亮度 / 受光', value: bright, sub: moonPhaseSub},
    {label: '卫星角直径 / 距离', value: diamText, sub: rangeSub},
  ];

  grid.replaceChildren(...items.map(item => {
    const card = el('div', undefined, {class: 'metric-card'});
    card.append(
      el('span', item.label, {class: 'metric-label'}),
      el('strong', item.value, {class: 'metric-value'}),
    );
    if (item.sub) card.append(el('span', item.sub, {class: 'metric-sub'}));
    return card;
  }));
}

function renderTechAndWeatherFields(event) {
  const radius = present(event.object_angular_radius_arcsec)
    ? event.object_angular_radius_arcsec
    : (present(event.object_angular_diameter_arcsec) ? event.object_angular_diameter_arcsec / 2 : null);
  const sizeMethod = event.angular_diameter_method === 'rcs_sphere' ? 'RCS 等效估算' : '最大跨度估算';
  const magModelMap = {
    'stellarium-starlink': 'Stellarium · Starlink 经验模型',
    'stellarium-standard': 'Stellarium · 标准星等与相位修正',
    'stellarium-rcs': 'Stellarium · 雷达截面积近似',
  };
  const confMap = {high: '高', medium: '中', low: '低'};

  const techEntries = visibleDetailEntries([
    ['轨道历元', stamp(event.orbit_epoch, true)],
    ['外推时长', quantity(event.orbit_age_at_event_hours, 'h', 2)],
    ['最小中心角距', quantity(event.min_separation_arcsec, '″', 3)],
    ['日 / 月视半径', quantity(event.target_angular_radius_arcsec, '″', 3)],
    ['卫星角半径 / 直径', present(event.object_angular_diameter_arcsec) ? `${quantity(radius, '″', 2)} / ${quantity(event.object_angular_diameter_arcsec, '″', 2)}（${sizeMethod}）` : null],
    ['物理尺寸范围', present(event.physical_size_min_m) && present(event.physical_size_max_m) ? `${number(event.physical_size_min_m, 2)} — ${number(event.physical_size_max_m, 2)} m` : null],
    ['等效直径 (RCS)', quantity(event.equivalent_diameter_m, 'm', 2)],
    ['雷达截面积 (RCS)', quantity(event.satellite_rcs_m2, 'm²', 3)],
    ['尺寸可信度', confMap[event.angular_size_confidence || event.physical_size_confidence] || null],
    ['亮度模型', magModelMap[event.satellite_magnitude_model] || null],
    ['卫星相位角', quantity(event.satellite_phase_angle_deg, '°', 2)],
    ['卫星高度 / 方位', `${quantity(event.altitude_deg, '°', 2)} / ${quantity(event.azimuth_deg, '°', 2)}`],
    ['校内可见面积', present(event.visibility?.campus_area_m2 ?? event.visibility?.area_m2) ? `${number((event.visibility?.campus_area_m2 ?? event.visibility?.area_m2) / 1e6, 3)} km²` : null],
    ['边界最大采样误差', event.visibility?.contact_validation_count ? quantity(event.visibility.maximum_sampled_boundary_error_m, 'm', 3) : null],
    ['时刻最大采样误差', quantity(event.visibility?.maximum_sampled_time_error_s, 's', 3)],
    ['反解分片 / 验证点', event.visibility ? `${event.visibility.models?.length ?? 0} / ${event.visibility.contact_validation_count ?? 0}` : null],
    ['GNSS 椭球高', present(event.observer?.elevation_m) ? `${number(event.observer.elevation_m, 1)} m` : null],
  ]);

  const sizeSrc = event.angular_size_source || event.physical_size_source;
  if (sizeSrc) {
    try {
      const url = new URL(sizeSrc, location.href);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        const label = event.angular_diameter_method === 'rcs_sphere' ? 'Stellarium 卫星参数' : url.hostname;
        techEntries.push(['尺寸来源', el('a', label, {href: url.href, target: '_blank', rel: 'noopener noreferrer'})]);
      }
    } catch {
      // Ignore malformed source URL.
    }
  }
  renderDL('tech-fields', techEntries);

  const cond = weatherCondition(state.weather, event.minimum_time);
  const w = event.weather || {};
  const modelScoresText = w.model_scores && typeof w.model_scores === 'object'
    ? Object.entries(w.model_scores).map(([name, val]) => `${name}: ${number(val, 3)}`).join('；')
    : null;

  const weatherEntries = visibleDetailEntries([
    ['阴晴判断', cond.label],
    ['总云量', quantity(cond.cloud, '%', 0)],
    ['降水量', quantity(cond.precipitation, 'mm', 2)],
    ['天气采样时刻', cond.time ? stamp(cond.time) : null],
    ['评分结论', WEATHER[w.decision] || null],
    ['综合评分 / 阈值', w.decision !== 'unavailable' && present(w.score) ? `${number(w.score, 3)} / ${number(w.threshold, 3)}` : null],
    ['P0 / P3 / P12', w.decision !== 'unavailable' && present(w.p0_clear) ? `${number(w.p0_clear, 3)} / ${number(w.p3_clear, 3)} / ${number(w.p12_clear, 3)}` : null],
    ['各模型评分', w.decision !== 'unavailable' ? modelScoresText : null],
    ['模型分歧 / 运行变化', w.decision !== 'unavailable' && present(w.model_gap) ? `${number(w.model_gap, 3)} / ${number(w.run_change, 3)}` : null],
    ['确定性天气获取', state.weather?.deterministic?.fetched_at ? stamp(state.weather.deterministic.fetched_at) : null],
    ['集合预报获取', w.model_updated_at ? stamp(w.model_updated_at) : null],
  ]);

  if (!weatherEntries.length) {
    weatherEntries.push(['天气数据', '当前事件暂无详细天气模型证据']);
  }
  renderDL('weather-evidence-fields', weatherEntries);
}

function renderDetail() {
  const e = state.selected;
  if (!e) return;

  const targetPill = $('detail-target-pill');
  targetPill.dataset.target = e.target;
  targetPill.textContent = e.target === 'sun' ? '☀ 凌日' : '☾ 凌月';

  const minMs = Date.parse(e.minimum_time);
  const cd = countdownInfo(minMs);
  const cdEl = $('detail-countdown');
  cdEl.dataset.countdownAt = String(minMs);
  cdEl.dataset.urgency = cd.urgency;
  if (cd.urgency === 'past') cdEl.dataset.status = 'ended';
  else delete cdEl.dataset.status;
  cdEl.textContent = cd.text;

  const cls = classifySatellite(e);
  $('detail-title').textContent = e.name;
  const subParts = [`NORAD ${e.identifier}`, `${formatTime(e.minimum_time, ZONE)} CST`];
  if (cls.isStation) subParts.push('★ 空间站');
  else if (cls.isHighOrbit) subParts.push('高轨 / GEO');
  $('detail-subtitle').textContent = subParts.join(' · ');

  $('solar-note').hidden = e.target !== 'sun';

  renderStationCard(e);
  drawTransitDiagram(e);
  renderKeyMetrics(e);
  renderTechAndWeatherFields(e);
}

/* ==================== STATION & GEOLOCATION ==================== */

function setStation(loc, {save = true, announce = true} = {}) {
  state.station = loc;
  if (save) saveStation(loc);

  if (!loc) {
    state.filters.insideOnly = false;
  }

  renderListAndSelection({autoSelect: false});
  if (state.view === 'detail' && state.selected) {
    renderStationCard(state.selected);
  }

  if (announce) {
    if (loc) {
      const place = stationPlaceName(loc);
      showMapNotice(place ? `已设站位：${place}` : `已设站位：${loc.latitude.toFixed(5)}°N, ${loc.longitude.toFixed(5)}°E`);
    } else {
      showMapNotice('已清除拍摄站位');
    }
  }
}

function locateMe() {
  if (!navigator.geolocation) {
    showMapNotice('当前浏览器不支持 GPS 定位，可直接点击地图设站位');
    return;
  }
  const btn = $('locate-me-btn');
  if (btn) btn.dataset.active = 'true';
  showMapNotice('正在获取 GPS 位置…', 8000);

  navigator.geolocation.getCurrentPosition(
    pos => {
      if (btn) delete btn.dataset.active;
      const {latitude, longitude, accuracy} = pos.coords;
      state.gpsLocation = {latitude, longitude, accuracy};
      setStation({latitude, longitude}, {save: true, announce: false});

      const east = (longitude - REFERENCE_LON) * EAST_M;
      const north = (latitude - REFERENCE_LAT) * NORTH_M;
      const distCampus = Math.hypot(east, north);
      if (distCampus <= 15_000) {
        const cur = map.getView();
        map.view = {x: east, y: north, zoom: Math.max(cur.zoom, 1.8)};
        map.schedule();
      }

      const place = stationPlaceName({latitude, longitude});
      const accText = present(accuracy) ? `（精度约 ${Math.round(accuracy)} m）` : '';
      showMapNotice(place ? `已定位并设站位：${place}${accText}` : `已定位并设站位${accText}`);
    },
    err => {
      if (btn) delete btn.dataset.active;
      showMapNotice(`定位失败：${err.message || '请检查定位权限'}`);
    },
    {enableHighAccuracy: true, timeout: 15_000, maximumAge: 30_000},
  );
}

/* ==================== DATA LOADING (ZERO-HACK) ==================== */

async function saveOfflineSnapshot(snapshot) {
  if (typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(CACHE_NAME);
    const key = new URL('data/verified-snapshot-v2', location.href);
    await cache.put(key, new Response(JSON.stringify(snapshot), {headers: {'Content-Type': 'application/json'}}));
  } catch {
    // Ignore Cache API quota or security restrictions.
  }
}

async function readOfflineSnapshot() {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(CACHE_NAME);
    const res = await cache.match(new URL('data/verified-snapshot-v2', location.href));
    if (!res) return null;
    const snap = await res.json();
    validateSnapshot(snap.manifest, snap.payload, snap.campus);
    return snap;
  } catch {
    return null;
  }
}

function loadBuildingsAsync() {
  if (state.buildingsRequested) return;
  state.buildingsRequested = true;
  fetch(new URL('assets/buildings.geojson', location.href))
    .then(r => {
      if (!r.ok) throw new Error();
      return r.json();
    })
    .then(data => {
      if (data?.type === 'FeatureCollection' && Array.isArray(data.features) && data.features.length) {
        state.buildingPolygons = geoPolygons(data);
        syncMap();
      }
    })
    .catch(() => {
      // Silent fallback: campus.json vector basemap already renders OSM buildings.
    });
}

function applyPermalinkIfPresent() {
  const hashKey = getHashEventKey();
  if (!hashKey || !state.events.length) return false;
  const target = state.events.find(e => eventKey(e) === hashKey);
  if (target) {
    selectEvent(target, {openDetail: true, fitMap: true, shared: true});
    return true;
  }
  showMapNotice('链接所指事件已不在当前预报快照中', 4500);
  return false;
}

function renderAll({autoSelect = true, fitInitial = false} = {}) {
  updateWeatherPill();
  updateDataStateAndBanner();
  renderListAndSelection({autoSelect});
  renderStatusDialog();
  if (fitInitial && !state.hasFittedInitial) {
    state.hasFittedInitial = true;
    if (state.selected) map.fitEvent();
    else map.fitCampus();
  }
}

async function loadFullSnapshot({background = false} = {}) {
  if (state.fullLoading) return;
  state.fullLoading = true;
  if (!background) {
    state.loading = true;
    updateDataStateAndBanner();
  }
  const reloadBtn = $('reload-data');
  if (reloadBtn) reloadBtn.disabled = true;

  try {
    let snapshot = null;
    let lastError = null;
    let offline = false;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const manifestUrl = new URL('data/manifest.json', location.href);
        manifestUrl.searchParams.set('read', String(Date.now()));
        const manifestBytes = await getBytes(manifestUrl);
        const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));

        const [weather, campus, payload] = await Promise.all([
          checkedJSON('weather.json', manifest).catch(() => null),
          checkedJSON('campus.geojson', manifest),
          checkedEvents(manifest),
        ]);
        validateSnapshot(manifest, payload, campus);
        snapshot = {manifest, payload, campus, weather};
        break;
      } catch (err) {
        lastError = err;
      }
    }

    if (!snapshot) {
      if (!state.manifest) {
        const cached = await readOfflineSnapshot();
        if (cached) {
          snapshot = cached;
          offline = true;
        }
      }
      if (!snapshot) throw lastError || new Error('无法读取预报数据');
    }

    const oldSelectedKey = state.selected ? eventKey(state.selected) : null;
    state.manifest = snapshot.manifest;
    state.events = snapshot.payload.events;
    state.campus = snapshot.campus;
    state.campusPolygons = geoPolygons(snapshot.campus);
    state.weather = snapshot.weather;
    state.partial = false;
    state.offline = offline;
    state.loadError = offline ? '无法连接网络，正在显示本机保存的离线快照。' : '';
    state.assetWarnings = (!offline && !snapshot.weather) ? ['天气文件读取或校验失败，阴晴预报暂不可用。'] : [];
    state.lastLoadedAt = Date.now();
    state.includePast = isSnapshotExpired(state.manifest);

    if (oldSelectedKey) {
      state.selected = state.events.find(e => eventKey(e) === oldSelectedKey) || null;
    }

    if (!offline) {
      saveOfflineSnapshot(snapshot);
    }

    const hadPermalink = applyPermalinkIfPresent();
    renderAll({autoSelect: !hadPermalink, fitInitial: !hadPermalink});
    loadBuildingsAsync();
  } catch (err) {
    state.loadError = `数据读取失败：${err.message}`;
    updateDataStateAndBanner();
    renderStatusDialog();
    if (!state.manifest) {
      const msgEl = $('list-message');
      if (msgEl) {
        msgEl.hidden = false;
        const retryBtn = el('button', '重新读取', {type: 'button', class: 'btn-primary btn-xs', style: 'margin-top:8px;'});
        retryBtn.addEventListener('click', () => loadFullSnapshot());
        msgEl.replaceChildren(el('div', state.loadError), retryBtn);
      }
      $('result-summary').textContent = '读取失败';
    }
  } finally {
    state.loading = false;
    state.fullLoading = false;
    if (reloadBtn) reloadBtn.disabled = false;
    updateDataStateAndBanner();
  }
}

async function bootData() {
  loadCampusLandmarks().then(landmarks => {
    state.landmarks = landmarks;
    if (state.station) {
      syncMap();
      if (state.view === 'detail' && state.selected) renderStationCard(state.selected);
    }
  });

  const hasHashEvent = Boolean(getHashEventKey());
  if (!hasHashEvent) {
    try {
      const packet = await loadFirstScreen();
      if (packet) {
        state.manifest = packet.manifest;
        state.events = packet.payload.events;
        state.campus = packet.campus;
        state.campusPolygons = geoPolygons(packet.campus);
        state.weather = packet.weather;
        state.partial = true;
        state.offline = false;
        state.loadError = '';
        state.includePast = isSnapshotExpired(state.manifest);
        renderAll({autoSelect: true, fitInitial: true});
        // Immediately upgrade to full snapshot in background with zero blocking!
        loadFullSnapshot({background: true});
        return;
      }
    } catch {
      // Fall through cleanly to full snapshot load.
    }
  }

  await loadFullSnapshot({background: false});
}

/* ==================== RESET & EXPORT ACTIONS ==================== */

function resetFilters() {
  state.filters = {
    target: 'all',
    window: 'all',
    search: '',
    clearOnly: true,
    hideStarlink: false,
    hideHighOrbit: true,
    insideOnly: false,
    sizedOnly: false,
    minAltitude: 15,
    sort: 'time',
  };
  state.visibleCount = PAGE_STEP;
  renderAll();
}

function downloadICS(event) {
  if (!event) return;
  const local = state.station ? visibilityAt(event, state.station) : null;
  const localTime = local?.inside ? local.minimum_time : null;
  const placeName = state.station ? (stationPlaceName(state.station) || '') : '';
  setHashEventKey(event);
  const content = buildEventICS({
    event,
    localTime,
    location: state.station,
    placeName,
    shareUrl: location.href,
  });
  const blob = new Blob([content], {type: 'text/calendar;charset=utf-8'});
  const url = URL.createObjectURL(blob);
  const safeName = String(event.name || event.identifier).replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'transit';
  const a = el('a', undefined, {href: url, download: `${safeName}-${event.target}.ics`});
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showActionToast('已导出日历 (.ics)');
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showActionToast(successMsg);
  } catch {
    showActionToast('复制失败，请手动复制');
  }
}

/* ==================== EVENT WIRING ==================== */

function wireUI() {
  // Theme toggle
  $('theme-toggle')?.addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });

  // Status dialog open/close
  const dialog = $('status-dialog');
  const openStatusDialog = () => {
    renderStatusDialog();
    if (dialog && !dialog.open) dialog.showModal();
  };
  $('data-state-btn')?.addEventListener('click', openStatusDialog);
  $('weather-pill')?.addEventListener('click', openStatusDialog);
  $('close-status-dialog')?.addEventListener('click', () => dialog?.close());
  dialog?.addEventListener('click', e => {
    if (e.target === dialog) dialog.close();
  });
  $('reload-data')?.addEventListener('click', () => {
    loadFullSnapshot({background: false});
  });
  $('snapshot-banner-action')?.addEventListener('click', () => {
    loadFullSnapshot({background: false});
  });

  // Target segmented control
  for (const btn of document.querySelectorAll('.seg-btn[data-target]')) {
    btn.addEventListener('click', () => {
      state.filters.target = btn.dataset.target;
      state.visibleCount = PAGE_STEP;
      renderAll();
    });
  }

  // Time window chips
  for (const btn of document.querySelectorAll('.window-chip[data-window]')) {
    btn.addEventListener('click', () => {
      state.filters.window = btn.dataset.window;
      state.visibleCount = PAGE_STEP;
      renderAll();
    });
  }

  // Search box
  const searchEl = $('search');
  searchEl?.addEventListener('input', () => {
    state.filters.search = searchEl.value;
    state.visibleCount = PAGE_STEP;
    renderListAndSelection();
  });
  $('search-clear')?.addEventListener('click', () => {
    state.filters.search = '';
    if (searchEl) {
      searchEl.value = '';
      searchEl.focus();
    }
    state.visibleCount = PAGE_STEP;
    renderListAndSelection();
  });

  // Quick toggle chips
  $('chip-clear')?.addEventListener('click', () => {
    state.filters.clearOnly = !state.filters.clearOnly;
    state.visibleCount = PAGE_STEP;
    renderAll();
  });
  $('chip-hide-starlink')?.addEventListener('click', () => {
    state.filters.hideStarlink = !state.filters.hideStarlink;
    state.visibleCount = PAGE_STEP;
    renderAll();
  });
  $('chip-hide-geo')?.addEventListener('click', () => {
    state.filters.hideHighOrbit = !state.filters.hideHighOrbit;
    state.visibleCount = PAGE_STEP;
    renderAll();
  });
  $('chip-inside-only')?.addEventListener('click', () => {
    if (!state.station) return;
    state.filters.insideOnly = !state.filters.insideOnly;
    state.visibleCount = PAGE_STEP;
    renderAll();
  });

  // More filters accordion
  const moreBtn = $('chip-more');
  const morePanel = $('more-filters');
  moreBtn?.addEventListener('click', () => {
    const expanded = moreBtn.getAttribute('aria-expanded') === 'true';
    moreBtn.setAttribute('aria-expanded', String(!expanded));
    if (morePanel) morePanel.hidden = expanded;
  });

  $('sort')?.addEventListener('change', e => {
    state.filters.sort = e.target.value;
    state.visibleCount = PAGE_STEP;
    renderListAndSelection();
  });
  $('min-altitude')?.addEventListener('change', e => {
    state.filters.minAltitude = Number(e.target.value) || 0;
    state.visibleCount = PAGE_STEP;
    renderListAndSelection();
  });
  $('sized-only')?.addEventListener('change', e => {
    state.filters.sizedOnly = Boolean(e.target.checked);
    state.visibleCount = PAGE_STEP;
    renderListAndSelection();
  });
  $('reset-filters')?.addEventListener('click', () => resetFilters());

  // Load more cards
  $('load-more')?.addEventListener('click', () => {
    state.visibleCount += PAGE_STEP;
    renderListAndSelection({autoSelect: false});
  });

  // Detail inspector actions
  $('back-to-list')?.addEventListener('click', () => {
    setView('browse');
  });
  $('hud-detail-btn')?.addEventListener('click', () => {
    if (state.selected) selectEvent(state.selected, {openDetail: true, fitMap: false});
  });
  $('export-ics')?.addEventListener('click', () => downloadICS(state.selected));
  $('copy-link')?.addEventListener('click', () => {
    if (!state.selected) return;
    setHashEventKey(state.selected);
    copyText(location.href, '事件链接已复制');
  });

  // Station actions in detail panel
  $('detail-locate-btn')?.addEventListener('click', () => locateMe());
  $('copy-coord-btn')?.addEventListener('click', () => {
    if (!state.station) return;
    copyText(`${state.station.latitude.toFixed(6)}, ${state.station.longitude.toFixed(6)}`, 'WGS84 坐标已复制');
  });
  $('clear-station-btn')?.addEventListener('click', () => setStation(null, {save: true, announce: true}));

  // Diagram perspective toggle
  for (const btn of document.querySelectorAll('[data-diagram-mode]')) {
    btn.addEventListener('click', () => {
      state.diagramMode = btn.dataset.diagramMode === 'celestial' ? 'celestial' : 'horizon';
      if (state.selected) drawTransitDiagram(state.selected);
    });
  }

  // Map toolbar
  for (const btn of document.querySelectorAll('[data-map-action]')) {
    btn.addEventListener('click', () => {
      const action = btn.dataset.mapAction;
      if (action === 'in') map.zoom(1.6);
      else if (action === 'out') map.zoom(1 / 1.6);
      else if (action === 'fit-event') map.fitEvent();
      else if (action === 'fit-campus') map.fitCampus();
    });
  }
  $('locate-me-btn')?.addEventListener('click', () => locateMe());

  // Permalink hashchange
  window.addEventListener('hashchange', () => {
    applyPermalinkIfPresent();
  });
}

/* ==================== BOOTSTRAP ==================== */

applyTheme(readSavedTheme(), false);
state.station = readSavedStation();
wireUI();
syncFilterControlsUI();
updateClockAndCountdowns();
updateSkyStrip();
updateWeatherPill();
bootData();

setInterval(updateClockAndCountdowns, 1000);
setInterval(updateSkyStrip, 15_000);
setInterval(() => {
  updateWeatherPill();
  if (!state.manifest) return;
  const expiredNow = isSnapshotExpired();
  if (expiredNow !== state.includePast) {
    state.includePast = expiredNow;
    renderAll({autoSelect: false});
    return;
  }
  if (!state.includePast) {
    const nowMs = Date.now();
    const hasDropped = state.filtered.some(e => Date.parse(e.minimum_time) <= nowMs);
    if (hasDropped) renderListAndSelection({autoSelect: true});
  }
}, 30_000);
