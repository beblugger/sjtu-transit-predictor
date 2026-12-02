import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySatellite,
  distanceMeters,
  eventsCSV,
  filterEvents,
  formatTime,
  inputInstant,
  inputTime,
  localTimeAt,
  number,
  regionContains,
  validateSnapshot,
  visibilityAt,
} from '../deploy/core.mjs';
import {asLines, geoPolygons, nearestEvent, SatelliteMap} from '../deploy/map.mjs';
import {
  amapNavUrl,
  approximateSkyPositions,
  compassDirection,
  horizonRotationDeg,
  REFERENCE_LAT,
  REFERENCE_LON,
  wgs84ToGcj02,
} from '../deploy/sky.mjs';
import {buildEventICS} from '../deploy/ics.mjs';
import {describeCampusLocation} from '../deploy/basemap.mjs';

const start = Date.parse('2026-11-04T00:00:00Z');
const event = (id, time, diameter = null, altitude = 30) => ({
  identifier: String(id),
  name: `Satellite ${id}`,
  target: 'moon',
  start_time: time,
  minimum_time: time,
  end_time: time,
  duration_ms: 300,
  altitude_deg: altitude,
  azimuth_deg: 120,
  range_km: 500,
  object_angular_diameter_arcsec: diameter,
  physical_size_m: null,
  observer: {latitude: 31.028, longitude: 121.428, elevation_m: 0},
  orbit_epoch: '2026-11-03T00:00:00Z',
  orbit_age_at_event_hours: 24,
  weather: {decision: 'unavailable', score: 0},
  reason_codes: [],
});
const filters = {
  from: start,
  to: start + 86400000,
  target: 'all',
  search: '',
  minAltitude: 15,
  minDiameter: 0,
  keepUnknown: true,
  weather: 'all',
  sort: 'time',
};
const filterNow = Date.parse('2026-11-03T00:00:00Z');
const applyFilters = (events, f, location = null, weather = null, now = filterNow) =>
  filterEvents(events, f, location, weather, now);

// ============================================================================
// core.mjs regression tests
// ============================================================================

test('UTC and Beijing conversion retains the same instant, including day rollover', () => {
  const time = '2026-11-04T20:12:33.123Z';
  assert.equal(formatTime(time, 'Asia/Shanghai', true), '2026-11-05 04:12:33.123');
  for (const zone of ['UTC', 'Asia/Shanghai']) {
    assert.equal(inputInstant(inputTime(time, zone), zone), Date.parse(time) - 123);
  }
  assert.ok(Number.isNaN(inputInstant('', 'UTC')));
});

test('time range is half open and old orbital epochs are retained', () => {
  const events = [event(1, '2026-11-04T00:00:00Z'), event(2, '2026-11-05T00:00:00Z')];
  assert.deepEqual(applyFilters(events, filters).map(e => e.identifier), ['1']);
});

test('future-only filtering excludes events whose minimum has already occurred', () => {
  const now = Date.parse('2026-11-04T00:30:00Z');
  const events = [
    event(1, '2026-11-04T00:29:59Z'),
    event(2, '2026-11-04T00:30:00Z'),
    event(3, '2026-11-04T00:30:01Z'),
  ];
  assert.deepEqual(applyFilters(events, filters, null, null, now).map(e => e.identifier), ['3']);
  assert.deepEqual(applyFilters(events, filters).map(e => e.identifier), ['1', '2', '3']);
});

test('unknown size is distinct from zero and does not disappear unless requested', () => {
  const events = [
    event(1, '2026-11-04T01:00:00Z'),
    event(2, '2026-11-04T02:00:00Z', 0),
    event(3, '2026-11-04T03:00:00Z', 5),
  ];
  assert.equal(number(null), '未知');
  assert.equal(number(0), '0.00');
  assert.deepEqual(applyFilters(events, {...filters, minDiameter: 1}).map(e => e.identifier), ['1', '3']);
  assert.deepEqual(applyFilters(events, {...filters, minDiameter: 1, keepUnknown: false}).map(e => e.identifier), ['3']);
});

test('altitude and weather filters are explicit', () => {
  const events = [
    event(1, '2026-11-04T00:00:00Z', 5, 10),
    event(2, '2026-11-04T01:00:00Z', 5, 20),
  ];
  assert.deepEqual(applyFilters(events, filters).map(e => e.identifier), ['2']);
  assert.equal(applyFilters(events, {...filters, weather: 'announced'}).length, 0);
});

test('WGS84 distance has physical metre units and no GCJ shift', () => {
  assert.equal(distanceMeters({latitude: 0, longitude: 0}, {latitude: 0, longitude: 0}), 0);
  assert.ok(Math.abs(distanceMeters({latitude: 0, longitude: 0}, {latitude: 0, longitude: 0.001}) - 111.31949) < 0.001);
  assert.equal(distanceMeters(null, {}), null);
});

test('CSV carries units, six digit IDs and UTC instants, escapes text and leaves unknown values empty', () => {
  const e = event(100001, '2026-11-04T01:00:00Z');
  e.name = '=test,"quoted"';
  const csv = eventsCSV([e]);
  assert.ok(csv.includes('minimum_time_utc'));
  assert.ok(csv.includes('angular_diameter_arcsec'));
  assert.ok(csv.includes('"100001"'));
  assert.ok(csv.includes('"\'=test,""quoted"""'));
  assert.ok(csv.includes('"0.3"'));
  assert.ok(csv.includes('"500","",""'));
  assert.ok(csv.endsWith('\r\n'));
  const equivalent = {
    ...e,
    physical_size_m: null,
    angular_diameter_method: 'rcs_sphere',
    equivalent_diameter_m: 10,
    object_angular_radius_arcsec: 1,
    object_angular_diameter_arcsec: 2,
    satellite_rcs_m2: 78.54,
    angular_size_confidence: 'low',
  };
  const output = eventsCSV([equivalent]).split('\r\n');
  const columns = output[0].slice(1).split(',').map(x => x.slice(1, -1));
  // Parse the final columns only; the satellite name deliberately contains commas.
  const values = output[1].split(',').slice(-6).map(x => x.slice(1, -1));
  assert.deepEqual(values, ['1', 'rcs_sphere', '10', '78.54', '', 'low']);
  assert.ok(columns.includes('rcs_equivalent_diameter_m'));
});

test('mixed publications and malformed events cannot be silently presented', () => {
  const e = event(1, '2026-11-04T00:00:00Z');
  const m = {
    schema_version: 1,
    catalog_sha256: 'a',
    generated_at: '2026-11-04T00:00:00Z',
    from_time: '2026-11-04T00:00:00Z',
    to_time: '2026-11-05T00:00:00Z',
    event_count: 1,
  };
  const p = {...m, events: [e]};
  const campus = {type: 'FeatureCollection', features: [{}]};
  validateSnapshot(m, p, campus);
  assert.throws(() => validateSnapshot(m, {...p, generated_at: 'other'}, campus));
  assert.throws(() => validateSnapshot(m, {...p, events: [{...e, observer: null}]}, campus));
  assert.throws(() => validateSnapshot(m, {...p, events: [{...e, range_km: 0}]}, campus));
  assert.throws(() => validateSnapshot(m, {...p, events: [{...e, minimum_time: '2026-11-05T00:00:00Z'}]}, campus));
  assert.throws(() => validateSnapshot(m, {...p, events: [{...e, start_time: undefined, end_time: undefined}]}, campus));
});

test('inverse region membership, distance and local time use geometry instead of a radius around the preferred point', () => {
  const geometry = {type: 'MultiPolygon', coordinates: [[[[0, 0], [0.01, 0], [0.01, 0.002], [0, 0.002], [0, 0]]]]};
  assert.equal(regionContains(geometry, [0.009, 0.001]), true);
  assert.equal(regionContains(geometry, [0.005, 0.003]), false);
  const e = {
    ...event(1, '2026-11-04T00:00:00Z'),
    visibility: {
      geometry,
      chart: {longitude: 0, latitude: 0, east_m_per_degree: 100000, north_m_per_degree: 100000},
      reference_time: '2026-11-04T00:00:00Z',
      sampled_boundary_tolerance_m: 5,
      models: [{bounds_m: [0, 0, 1000, 200], origin_m: [0, 0], time_offset_s: 0, time_gradient_s_per_m: [0.01, 0]}],
    },
  };
  const inside = visibilityAt(e, {longitude: 0.009, latitude: 0.001});
  assert.equal(inside.inside, true);
  assert.equal(inside.distance_m, 0);
  assert.equal(inside.minimum_time, '2026-11-04T00:00:09.000Z');
  const outside = visibilityAt(e, {longitude: 0.005, latitude: 0.003});
  assert.equal(outside.inside, false);
  assert.ok(Math.abs(outside.distance_m - 100) < 0.001);
  assert.equal(outside.minimum_time, null);
  assert.equal(applyFilters([e], {...filters, insideOnly: true}, {longitude: 0.005, latitude: 0.003}).length, 0);
  const location = {longitude: 0.005, latitude: 0.003};
  assert.equal(applyFilters([e], {...filters, maxDistance: 99}, location).length, 0);
  assert.equal(applyFilters([e], {...filters, maxDistance: 101}, location).length, 1);
  assert.equal(applyFilters([e], {...filters, maxDistance: 0}, {longitude: 0.009, latitude: 0.001}).length, 1);
  assert.equal(applyFilters([e], {...filters, maxDistance: 0}).length, 1);
  assert.equal(applyFilters([e], {...filters, maxDistance: null}, location).length, 1);
  assert.equal(applyFilters([e], {...filters, maxDistance: 10000}, {longitude: 1, latitude: 1}).length, 0);
  assert.equal(applyFilters([event(2, '2026-11-04T00:00:00Z')], {...filters, maxDistance: 1000}, location).length, 0);
});

test('visibility band seams do not become observation boundaries', () => {
  const rectangle = (left, bottom, right, top) => [[[left, bottom], [right, bottom], [right, top], [left, top], [left, bottom]]];
  const e = {
    ...event(1, '2026-11-04T00:00:00Z'),
    visibility: {
      chart: {longitude: 0, latitude: 0, east_m_per_degree: 1000, north_m_per_degree: 1000},
      geometry: {type: 'MultiPolygon', coordinates: [rectangle(-0.2, -0.1, 0, 0.1), rectangle(0, -0.1, 0.2, 0.1)]},
      calculation_domain: {type: 'Polygon', coordinates: rectangle(-1, -1, 1, 1)},
      reference_time: '2026-11-04T00:00:00Z',
      sampled_boundary_tolerance_m: 5,
      bands: [],
      models: [{bounds_m: [-200, -100, 200, 100], origin_m: [0, 0], time_offset_s: 0, time_gradient_s_per_m: [0.01, 0]}],
    },
  };
  for (const longitude of [-0.001, 0, 0.001]) {
    const local = visibilityAt(e, {longitude, latitude: 0});
    assert.equal(local.inside, true);
    assert.equal(local.distance_m, 0);
    assert.ok(Math.abs(local.boundary_distance_m - 100) < 1e-6);
    assert.equal(local.near_boundary, false);
  }
  const outside = visibilityAt(e, {longitude: 0, latitude: 0.15});
  assert.equal(outside.inside, false);
  assert.ok(Math.abs(outside.distance_m - 50) < 1e-6);
});

// ============================================================================
// core.mjs new features
// ============================================================================

test('classifySatellite distinguishes ISS, CSS, HST, Starlink, high-orbit, sized, and unknown satellites', () => {
  const iss = classifySatellite({...event(25544, '2026-11-04T01:00:00Z'), name: 'ISS (ZARYA)'});
  assert.deepEqual(iss, {featured: true, isStation: true, isStarlink: false, isHighOrbit: false, hasSize: false, tier: 'featured'});

  const css = classifySatellite({...event(48274, '2026-11-04T01:00:00Z', 12), name: 'CSS (TIANHE)'});
  assert.equal(css.featured, true);
  assert.equal(css.isStation, true);
  assert.equal(css.hasSize, true);
  assert.equal(css.tier, 'featured');

  const hst = classifySatellite({...event(20580, '2026-11-04T01:00:00Z'), name: 'HST'});
  assert.equal(hst.featured, true);
  assert.equal(hst.isStation, true);
  assert.equal(hst.tier, 'featured');

  const starlink = classifySatellite({...event(55001, '2026-11-04T01:00:00Z'), name: 'STARLINK-31245'});
  assert.deepEqual(starlink, {featured: false, isStation: false, isStarlink: true, isHighOrbit: false, hasSize: false, tier: 'starlink'});

  const geo = classifySatellite({...event(40001, '2026-11-04T01:00:00Z', 0.2), name: 'BEIDOU-3 G1', range_km: 36000});
  assert.equal(geo.isHighOrbit, true);
  assert.equal(geo.featured, false);
  assert.equal(geo.hasSize, true);
  assert.equal(geo.tier, 'high_orbit');

  const boundaryGeo = classifySatellite({...event(40002, '2026-11-04T01:00:00Z'), name: 'MEO SAT', range_km: 15000});
  assert.equal(boundaryGeo.isHighOrbit, true);
  assert.equal(boundaryGeo.tier, 'high_orbit');

  const sized = classifySatellite({...event(30001, '2026-11-04T01:00:00Z', 2.4), name: 'ENVISAT', range_km: 780});
  assert.deepEqual(sized, {featured: false, isStation: false, isStarlink: false, isHighOrbit: false, hasSize: true, tier: 'sized'});

  const largeFeatured = classifySatellite({...event(30002, '2026-11-04T01:00:00Z', 1.2), name: 'SL-16 R/B', physical_size_m: 12});
  assert.equal(largeFeatured.featured, true);
  assert.equal(largeFeatured.isStation, false);
  assert.equal(largeFeatured.tier, 'featured');

  const unknownLeo = classifySatellite({...event(30003, '2026-11-04T01:00:00Z', null), name: 'COSMOS 2500'});
  assert.deepEqual(unknownLeo, {featured: false, isStation: false, isStarlink: false, isHighOrbit: false, hasSize: false, tier: 'leo'});
});

test('filterEvents supports hideStarlink, hideHighOrbit, and featuredOrSizedOnly', () => {
  const rows = [
    {...event(25544, '2026-11-04T01:00:00Z', null), name: 'ISS (ZARYA)'},
    {...event(55001, '2026-11-04T02:00:00Z', null), name: 'STARLINK-1234'},
    {...event(40001, '2026-11-04T03:00:00Z', 0.3), name: 'FENGYUN 4A', range_km: 35800},
    {...event(30001, '2026-11-04T04:00:00Z', 3.1), name: 'AQUA', range_km: 700},
    {...event(30002, '2026-11-04T05:00:00Z', null), name: 'UNKNOWN LEO', range_km: 600},
  ];
  assert.deepEqual(
    applyFilters(rows, {...filters, hideStarlink: true}).map(e => e.identifier),
    ['25544', '40001', '30001', '30002'],
  );
  assert.deepEqual(
    applyFilters(rows, {...filters, hideHighOrbit: true}).map(e => e.identifier),
    ['25544', '55001', '30001', '30002'],
  );
  assert.deepEqual(
    applyFilters(rows, {...filters, featuredOrSizedOnly: true}).map(e => e.identifier),
    ['25544', '40001', '30001'],
  );
  assert.deepEqual(
    applyFilters(rows, {...filters, hideStarlink: true, hideHighOrbit: true, featuredOrSizedOnly: true}).map(e => e.identifier),
    ['25544', '30001'],
  );
  assert.deepEqual(
    applyFilters(rows, {...filters, sort: 'diameter'}).map(e => e.identifier),
    ['25544', '30001', '40001', '55001', '30002'],
  );
});

test('localTimeAt interpolates within model bounds and returns null outside or without models', () => {
  const e = {
    ...event(1, '2026-11-04T00:00:00Z'),
    visibility: {
      chart: {longitude: 0, latitude: 0, east_m_per_degree: 100000, north_m_per_degree: 100000},
      reference_time: '2026-11-04T00:00:00.000Z',
      models: [{
        bounds_m: [0, 0, 1000, 500],
        origin_m: [100, 100],
        time_offset_s: 2.5,
        time_gradient_s_per_m: [0.01, -0.02],
      }],
    },
  };
  // Point (0.006, 0.002) -> p = (600, 200) -> dt = 2.5 + 0.01*500 - 0.02*100 = 5.5s
  const ms = localTimeAt(e, [0.006, 0.002]);
  assert.equal(ms, Date.parse('2026-11-04T00:00:05.500Z'));
  assert.equal(localTimeAt(e, [0.02, 0.002]), null);
  assert.equal(localTimeAt(event(2, '2026-11-04T00:00:00Z'), [0, 0]), null);
});

test('visibilityAt computes centerline_distance_m for LineString and MultiLineString centerlines', () => {
  const geometry = {type: 'Polygon', coordinates: [[[0, 0], [0.01, 0], [0.01, 0.004], [0, 0.004], [0, 0]]]};
  const baseVis = {
    geometry,
    chart: {longitude: 0, latitude: 0, east_m_per_degree: 100000, north_m_per_degree: 100000},
    reference_time: '2026-11-04T00:00:00Z',
    sampled_boundary_tolerance_m: 5,
    models: [{bounds_m: [0, 0, 1000, 400], origin_m: [0, 0], time_offset_s: 0, time_gradient_s_per_m: [0.01, 0]}],
  };

  const withLine = {
    ...event(1, '2026-11-04T00:00:00Z'),
    visibility: {
      ...baseVis,
      centerline: {type: 'LineString', coordinates: [[0, 0.002], [0.01, 0.002]]},
    },
  };
  const onCenter = visibilityAt(withLine, {longitude: 0.005, latitude: 0.002});
  assert.equal(onCenter.inside, true);
  assert.ok(Math.abs(onCenter.centerline_distance_m) < 1e-6);

  const offset = visibilityAt(withLine, {longitude: 0.005, latitude: 0.0025});
  assert.equal(offset.inside, true);
  assert.ok(Math.abs(offset.centerline_distance_m - 50) < 1e-6);

  const outside = visibilityAt(withLine, {longitude: 0.005, latitude: 0.005});
  assert.equal(outside.inside, false);
  assert.ok(Math.abs(outside.centerline_distance_m - 300) < 1e-6);

  const farAway = visibilityAt(withLine, {longitude: 1, latitude: 1});
  assert.equal(farAway.outside_chart, true);
  assert.equal(farAway.centerline_distance_m, null);

  const withMultiLine = {
    ...event(2, '2026-11-04T00:00:00Z'),
    visibility: {
      ...baseVis,
      centerline: {
        type: 'MultiLineString',
        coordinates: [
          [[0, 0.001], [0.004, 0.001]],
          [[0.006, 0.003], [0.01, 0.003]],
        ],
      },
    },
  };
  const nearSecond = visibilityAt(withMultiLine, {longitude: 0.008, latitude: 0.0032});
  assert.ok(Math.abs(nearSecond.centerline_distance_m - 20) < 1e-6);
});

// ============================================================================
// map.mjs unit & mocked-Canvas smoke tests
// ============================================================================

test('asLines and geoPolygons normalize GeoJSON geometries, features, and collections', () => {
  const line = [[121.42, 31.02], [121.44, 31.03]];
  assert.deepEqual(asLines({type: 'LineString', coordinates: line}), [line]);
  assert.deepEqual(asLines({type: 'MultiLineString', coordinates: [line, line]}), [line, line]);
  assert.deepEqual(asLines({type: 'Feature', geometry: {type: 'LineString', coordinates: line}}), [line]);
  assert.deepEqual(
    asLines({
      type: 'FeatureCollection',
      features: [
        {type: 'Feature', geometry: {type: 'LineString', coordinates: line}},
        {type: 'Feature', geometry: {type: 'Point', coordinates: [121.42, 31.02]}},
      ],
    }),
    [line],
  );
  assert.deepEqual(asLines(null), []);
  assert.deepEqual(asLines({type: 'Polygon', coordinates: [[...line, [121.42, 31.02]]]}), []);

  const ring = [[121.42, 31.02], [121.44, 31.02], [121.44, 31.04], [121.42, 31.02]];
  assert.deepEqual(geoPolygons({type: 'Polygon', coordinates: [ring]}), [[ring]]);
  assert.deepEqual(geoPolygons({type: 'MultiPolygon', coordinates: [[ring], [ring]]}), [[ring], [ring]]);
  assert.deepEqual(geoPolygons({type: 'Feature', geometry: {type: 'Polygon', coordinates: [ring]}}), [[ring]]);
  assert.deepEqual(
    geoPolygons({
      type: 'FeatureCollection',
      features: [
        {type: 'Feature', geometry: {type: 'Polygon', coordinates: [ring]}},
        {type: 'Feature', geometry: {type: 'LineString', coordinates: line}},
      ],
    }),
    [[ring]],
  );
  assert.deepEqual(geoPolygons(null), []);
});

test('nearestEvent selects the chronologically closest event and handles edge cases', () => {
  const rows = [
    event(1, '2026-11-05T01:00:00Z'),
    event(2, '2026-11-05T03:00:00Z'),
    event(3, '2026-11-05T05:00:00Z'),
  ];
  assert.equal(nearestEvent(rows, Date.parse('2026-11-05T03:10:00Z')), rows[1]);
  assert.equal(nearestEvent(rows, Date.parse('2026-11-05T00:00:00Z')), rows[0]);
  assert.equal(nearestEvent([], 0), null);
  assert.equal(nearestEvent(null, 0), null);
  const bad = [{minimum_time: 'not-a-date'}];
  assert.equal(nearestEvent(bad, 0), bad[0]);
});

test('SatelliteMap smoke test: draw, zoom clamping, click vs drag, fitCampus and fitEvent', () => {
  const origWindow = globalThis.window;
  const origLocation = globalThis.location;
  const origFetch = globalThis.fetch;
  const origRaf = globalThis.requestAnimationFrame;

  const calls = [];
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setTransform: (...a) => calls.push(['setTransform', a]),
    createLinearGradient: () => ({addColorStop: () => {}}),
    fillRect: (...a) => calls.push(['fillRect', a]),
    save: () => calls.push(['save']),
    restore: () => calls.push(['restore']),
    beginPath: () => calls.push(['beginPath']),
    closePath: () => calls.push(['closePath']),
    moveTo: (...a) => calls.push(['moveTo', a]),
    lineTo: (...a) => calls.push(['lineTo', a]),
    arc: (...a) => calls.push(['arc', a]),
    arcTo: (...a) => calls.push(['arcTo', a]),
    clip: (...a) => calls.push(['clip', a]),
    fill: (...a) => calls.push(['fill', a]),
    stroke: (...a) => calls.push(['stroke', a]),
    setLineDash: (...a) => calls.push(['setLineDash', a]),
    translate: (...a) => calls.push(['translate', a]),
    rotate: (...a) => calls.push(['rotate', a]),
    strokeText: (...a) => calls.push(['strokeText', a]),
    fillText: (...a) => calls.push(['fillText', a]),
    measureText: text => ({width: String(text).length * 7}),
    drawImage: (...a) => calls.push(['drawImage', a]),
  };

  const listeners = new Map();
  const canvas = {
    clientWidth: 800,
    clientHeight: 600,
    width: 800,
    height: 600,
    dataset: {},
    getContext: () => ctx,
    getBoundingClientRect: () => ({left: 100, top: 50, width: 800, height: 600}),
    setPointerCapture: () => {},
    addEventListener: (type, fn) => listeners.set(type, fn),
  };
  const scaleBarEl = {style: {width: ''}};
  const scaleValueEl = {textContent: ''};
  const selectedPoints = [];

  globalThis.window = {devicePixelRatio: 2};
  globalThis.location = {href: 'https://example.test/'};
  globalThis.fetch = () => Promise.reject(new Error('offline in unit test'));
  globalThis.requestAnimationFrame = cb => {
    // Do not auto-invoke to let tests control draw() explicitly.
    return 1;
  };

  try {
    const map = new SatelliteMap(canvas, scaleBarEl, scaleValueEl, {
      onSelectPoint: pt => selectedPoints.push(pt),
    });

    const campusPoly = [[[
      [REFERENCE_LON - 0.01, REFERENCE_LAT - 0.008],
      [REFERENCE_LON + 0.01, REFERENCE_LAT - 0.008],
      [REFERENCE_LON + 0.01, REFERENCE_LAT + 0.008],
      [REFERENCE_LON - 0.01, REFERENCE_LAT + 0.008],
      [REFERENCE_LON - 0.01, REFERENCE_LAT - 0.008],
    ]]];
    const selectedEvent = {
      ...event(25544, '2026-11-04T04:00:00Z', 40),
      target: 'sun',
      visibility: {
        chart: {longitude: REFERENCE_LON, latitude: REFERENCE_LAT, east_m_per_degree: 95300, north_m_per_degree: 111200},
        reference_time: '2026-11-04T04:00:00Z',
        sampled_boundary_tolerance_m: 5,
        calculation_domain: {
          type: 'Polygon',
          coordinates: [[
            [REFERENCE_LON - 0.05, REFERENCE_LAT - 0.05],
            [REFERENCE_LON + 0.05, REFERENCE_LAT - 0.05],
            [REFERENCE_LON + 0.05, REFERENCE_LAT + 0.05],
            [REFERENCE_LON - 0.05, REFERENCE_LAT + 0.05],
            [REFERENCE_LON - 0.05, REFERENCE_LAT - 0.05],
          ]],
        },
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [REFERENCE_LON - 0.02, REFERENCE_LAT - 0.002],
            [REFERENCE_LON + 0.02, REFERENCE_LAT - 0.002],
            [REFERENCE_LON + 0.02, REFERENCE_LAT + 0.002],
            [REFERENCE_LON - 0.02, REFERENCE_LAT + 0.002],
            [REFERENCE_LON - 0.02, REFERENCE_LAT - 0.002],
          ]],
        },
        boundaries: {
          type: 'MultiLineString',
          coordinates: [
            [[REFERENCE_LON - 0.02, REFERENCE_LAT - 0.002], [REFERENCE_LON + 0.02, REFERENCE_LAT - 0.002]],
            [[REFERENCE_LON - 0.02, REFERENCE_LAT + 0.002], [REFERENCE_LON + 0.02, REFERENCE_LAT + 0.002]],
          ],
        },
        centerline: {
          type: 'LineString',
          coordinates: [[REFERENCE_LON - 0.02, REFERENCE_LAT], [REFERENCE_LON + 0.02, REFERENCE_LAT]],
        },
        models: [{
          bounds_m: [-3000, -3000, 3000, 3000],
          origin_m: [0, 0],
          time_offset_s: 0,
          time_gradient_s_per_m: [0.005, 0],
        }],
      },
    };

    map.set({
      campus: campusPoly,
      buildings: [],
      selectedEvent,
      station: {longitude: REFERENCE_LON + 0.001, latitude: REFERENCE_LAT + 0.0005, label: '包玉刚图书馆'},
      gpsLocation: {longitude: REFERENCE_LON, latitude: REFERENCE_LAT, accuracy: 25},
      hoverPoint: {lon: REFERENCE_LON, lat: REFERENCE_LAT},
    });
    map.fitCampus();
    const campusBounds = [...map.fittedBounds];
    assert.equal(map.view, null);

    map.draw();
    assert.equal(canvas.width, 1600);
    assert.equal(canvas.height, 1200);
    assert.ok(calls.some(([name]) => name === 'setLineDash'), 'centerline should draw dashed stroke');
    assert.ok(calls.some(([name, args]) => name === 'fillText' && args[0] === '包玉刚图书馆'), 'station pill should render');
    assert.ok(scaleBarEl.style.width.endsWith('px'));
    assert.match(scaleValueEl.textContent, /^\d+ (?:m|km)$/);

    // fitEvent expands or preserves fitted bounds and clears custom pan/zoom view
    map.zoom(2);
    assert.equal(map.getView().zoom, 2);
    map.fitEvent();
    assert.equal(map.view, null);
    assert.ok(Array.isArray(map.fittedBounds) && map.fittedBounds.length === 4);
    assert.ok(map.fittedBounds[0] <= campusBounds[0] && map.fittedBounds[2] >= campusBounds[2]);

    // Zoom clamping: MAX_ZOOM = 24, MIN_ZOOM = 0.35
    map.zoom(1000);
    assert.equal(map.getView().zoom, 24);
    map.zoom(0.0001);
    assert.equal(map.getView().zoom, 0.35);

    // Click without drag triggers onSelectPoint
    listeners.get('pointerdown')({pointerType: 'mouse', button: 0, pointerId: 1, clientX: 500, clientY: 350});
    listeners.get('pointerup')({pointerType: 'mouse', button: 0, pointerId: 1, clientX: 501, clientY: 351});
    assert.equal(selectedPoints.length, 1);
    assert.ok(Math.abs(selectedPoints[0][0] - REFERENCE_LON) < 0.05);
    assert.ok(Math.abs(selectedPoints[0][1] - REFERENCE_LAT) < 0.05);

    // Drag (>= 5px movement) pans instead of calling onSelectPoint
    const viewBeforeDrag = {...map.getView()};
    listeners.get('pointerdown')({pointerType: 'mouse', button: 0, pointerId: 2, clientX: 500, clientY: 350});
    listeners.get('pointermove')({pointerType: 'mouse', pointerId: 2, clientX: 540, clientY: 380});
    assert.equal(canvas.dataset.dragging, 'true');
    listeners.get('pointerup')({pointerType: 'mouse', button: 0, pointerId: 2, clientX: 540, clientY: 380});
    assert.equal(canvas.dataset.dragging, 'false');
    assert.equal(selectedPoints.length, 1, 'drag must not trigger onSelectPoint');
    assert.notDeepEqual(map.getView(), viewBeforeDrag, 'drag must update view position');
  } finally {
    globalThis.window = origWindow;
    globalThis.location = origLocation;
    globalThis.fetch = origFetch;
    globalThis.requestAnimationFrame = origRaf;
  }
});

// ============================================================================
// sky.mjs unit tests
// ============================================================================

test('compassDirection maps azimuths including wraparound and invalid values', () => {
  assert.equal(compassDirection(0), '北');
  assert.equal(compassDirection(360), '北');
  assert.equal(compassDirection(45), '东北');
  assert.equal(compassDirection(90), '东');
  assert.equal(compassDirection(135), '东南');
  assert.equal(compassDirection(180), '南');
  assert.equal(compassDirection(225), '西南');
  assert.equal(compassDirection(270), '西');
  assert.equal(compassDirection(315), '西北');
  assert.equal(compassDirection(-90), '西');
  assert.equal(compassDirection(NaN), '');
  assert.equal(compassDirection(null), '');
});

test('approximateSkyPositions produces physically plausible Sun and Moon coordinates at SJTU', () => {
  // Summer solstice local noon (~12:00 CST = 04:00 UTC)
  const noon = approximateSkyPositions(Date.parse('2026-06-21T04:00:00Z') / 1000, REFERENCE_LON, REFERENCE_LAT);
  assert.ok(noon.sun.elevationDeg > 75 && noon.sun.elevationDeg <= 90);
  assert.ok(noon.sun.azimuthDeg > 140 && noon.sun.azimuthDeg < 220);
  assert.ok(noon.moon.elevationDeg >= -90 && noon.moon.elevationDeg <= 90);
  assert.ok(noon.moon.azimuthDeg >= 0 && noon.moon.azimuthDeg < 360);

  // Summer solstice local midnight (~00:00 CST = 16:00 UTC)
  const midnight = approximateSkyPositions(Date.parse('2026-06-21T16:00:00Z') / 1000, REFERENCE_LON, REFERENCE_LAT);
  assert.ok(midnight.sun.elevationDeg < -20);
});

test('horizonRotationDeg rotates Celestial North properly for East, West, South, and North above/below pole', () => {
  // East: North tilts left -> negative rotation
  const east = horizonRotationDeg(90, 30, REFERENCE_LAT);
  assert.ok(east < -10 && east > -90, `expected East < 0, got ${east}`);

  // West: North tilts right -> positive rotation, symmetric with East
  const west = horizonRotationDeg(270, 30, REFERENCE_LAT);
  assert.ok(west > 10 && west < 90, `expected West > 0, got ${west}`);
  assert.ok(Math.abs(east + west) < 1e-9);

  // South: Celestial North is straight up -> 0°
  const south = horizonRotationDeg(180, 30, REFERENCE_LAT);
  assert.ok(Math.abs(south) < 1e-9, `expected South == 0, got ${south}`);

  // North above the celestial pole (alt > lat): Celestial North is straight down -> ±180°
  const northAbove = horizonRotationDeg(0, 60, REFERENCE_LAT);
  assert.ok(Math.abs(Math.abs(northAbove) - 180) < 1e-9, `expected North above pole == ±180°, got ${northAbove}`);

  // North below the celestial pole (alt < lat): Celestial North is straight up -> 0°
  const northBelow = horizonRotationDeg(0, 15, REFERENCE_LAT);
  assert.ok(Math.abs(northBelow) < 1e-9, `expected North below pole == 0, got ${northBelow}`);

  // Invalid inputs fall back to 0
  assert.equal(horizonRotationDeg(NaN, 30), 0);
});

test('wgs84ToGcj02 and amapNavUrl convert SJTU coordinates for AMap navigation links', () => {
  const [gLon, gLat] = wgs84ToGcj02(REFERENCE_LON, REFERENCE_LAT);
  assert.ok(Number.isFinite(gLon) && Number.isFinite(gLat));
  // Shanghai GCJ-02 offset is ~+0.004..+0.006° lon, ~-0.003..-0.001° lat
  const dLon = gLon - REFERENCE_LON;
  const dLat = gLat - REFERENCE_LAT;
  assert.ok(dLon > 0.002 && dLon < 0.008, `unexpected dLon=${dLon}`);
  assert.ok(dLat < -0.0005 && dLat > -0.005, `unexpected dLat=${dLat}`);

  const named = new URL(amapNavUrl(REFERENCE_LON, REFERENCE_LAT, '东大门'));
  assert.equal(named.origin + named.pathname, 'https://uri.amap.com/marker');
  assert.equal(named.searchParams.get('position'), `${gLon.toFixed(6)},${gLat.toFixed(6)}`);
  assert.equal(named.searchParams.get('name'), '交大凌掠·东大门');
  assert.equal(named.searchParams.get('coordinate'), 'gaode');

  const unnamed = new URL(amapNavUrl(REFERENCE_LON, REFERENCE_LAT));
  assert.equal(unnamed.searchParams.get('name'), '交大凌掠拍摄站位');
});

// ============================================================================
// ics.mjs unit tests
// ============================================================================

test('buildEventICS emits RFC 5545 calendar with CRLF, escaping, GEO, solar safety note, and localTime override', () => {
  const sunEvent = {
    ...event(25544, '2026-11-04T04:00:00.000Z', 42.5, 48.2),
    name: 'ISS, ZARYA; Test',
    target: 'sun',
    azimuth_deg: 165,
    duration_ms: 680,
  };
  const ics = buildEventICS({
    event: sunEvent,
    localTime: '2026-11-04T04:01:00.000Z',
    location: {latitude: 31.0281, longitude: 121.4284},
    placeName: '包玉刚图书馆, 东侧; 广场',
    shareUrl: 'https://example.test/#event=25544',
  });

  // Strict CRLF endings and no bare LF
  assert.ok(ics.endsWith('\r\n'));
  assert.equal(ics.replaceAll('\r\n', '').includes('\n'), false);

  const lines = ics.split('\r\n').slice(0, -1);
  assert.equal(lines[0], 'BEGIN:VCALENDAR');
  assert.equal(lines.at(-1), 'END:VCALENDAR');
  assert.ok(lines.includes('VERSION:2.0'));
  assert.ok(lines.includes('BEGIN:VEVENT'));
  assert.ok(lines.includes('END:VEVENT'));
  assert.ok(lines.includes('BEGIN:VALARM'));
  assert.ok(lines.includes('TRIGGER:-PT15M'));
  assert.ok(lines.includes('ACTION:DISPLAY'));
  assert.ok(lines.includes('END:VALARM'));

  // localTime override: 04:01:00Z -> window [03:59:00Z, 04:04:00Z]
  assert.ok(lines.includes('DTSTART:20261104T035900Z'));
  assert.ok(lines.includes('DTEND:20261104T040400Z'));
  assert.ok(lines.includes('GEO:31.028100;121.428400'));

  // Comma and semicolon escaping
  const summaryLine = lines.find(l => l.startsWith('SUMMARY:'));
  assert.ok(summaryLine.includes('ISS\\, ZARYA\\; Test 凌日'));
  const locLine = lines.find(l => l.startsWith('LOCATION:'));
  assert.ok(locLine.includes('包玉刚图书馆\\, 东侧\\; 广场'));

  const descLine = lines.find(l => l.startsWith('DESCRIPTION:'));
  assert.ok(descLine.includes('所选站位当地反解'));
  assert.ok(descLine.includes('巴德膜'), 'solar transit ICS must include solar safety warning');
  assert.ok(descLine.includes('https://uri.amap.com/marker'));

  // Lunar transit without localTime override: no solar safety note, uses observer GEO & reference time
  const moonEvent = {
    ...event(48274, '2026-11-04T12:00:00.000Z', 18.0, 52.0),
    name: 'CSS (TIANHE)',
    target: 'moon',
  };
  const moonIcs = buildEventICS({event: moonEvent});
  assert.ok(moonIcs.includes('DTSTART:20261104T115800Z'));
  assert.ok(moonIcs.includes('DTEND:20261104T120300Z'));
  assert.ok(moonIcs.includes('GEO:31.028000;121.428000'));
  assert.ok(moonIcs.includes('事件参考点'));
  assert.equal(moonIcs.includes('巴德膜'), false, 'lunar transit ICS must not include solar filter warning');
});

// ============================================================================
// basemap.mjs unit tests
// ============================================================================

test('describeCampusLocation returns nearby, cardinal directions, and null beyond 1200 m', () => {
  const landmarks = [
    {lon: 121.4300, lat: 31.0280, name: '思源门', type: 'landmark'},
    {lon: 121.4400, lat: 31.0280, name: '包玉刚图书馆', type: 'landmark'},
  ];

  // <= 25 m -> 附近
  assert.equal(describeCampusLocation(121.4300, 31.0280, landmarks), '思源门附近');
  assert.equal(describeCampusLocation(121.4300 + 20 / 95300, 31.0280, landmarks), '思源门附近');

  // Cardinal directions (100 m east, north, west, south)
  assert.equal(describeCampusLocation(121.4300 + 100 / 95300, 31.0280, landmarks), '思源门东约 100 m');
  assert.equal(describeCampusLocation(121.4300, 31.0280 + 100 / 111200, landmarks), '思源门北约 100 m');
  assert.equal(describeCampusLocation(121.4300 - 100 / 95300, 31.0280, landmarks), '思源门西约 100 m');
  assert.equal(describeCampusLocation(121.4300, 31.0280 - 100 / 111200, landmarks), '思源门南约 100 m');
  assert.equal(
    describeCampusLocation(121.4300 + 100 / 95300, 31.0280 + 100 / 111200, landmarks),
    '思源门东北约 140 m',
  );

  // > 1200 m -> null
  assert.equal(describeCampusLocation(121.4300 - 1500 / 95300, 31.0280, landmarks), null);
  assert.equal(describeCampusLocation(121.4300, 31.0280, []), null);
  assert.equal(describeCampusLocation(NaN, 31.0280, landmarks), null);
});
