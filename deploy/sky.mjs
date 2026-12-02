// Local Sun/Moon position, compass labels, horizon-view rotation, and AMap navigation links.
// Compatible with transit_live/frontend/vector-fields.mjs for future merge.

export const REFERENCE_LON = 121.42839;
export const REFERENCE_LAT = 31.02807;

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;
const COMPASS_8 = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];

export function compassDirection(azimuthDeg) {
  if (!Number.isFinite(azimuthDeg)) return '';
  return COMPASS_8[Math.round((((azimuthDeg % 360) + 360) % 360) / 45) % 8];
}

// Low-precision local Sun and Moon altitude/azimuth (~0.2°-0.5°) for live status bar.
export function approximateSkyPositions(unixSec, lonDeg = REFERENCE_LON, latDeg = REFERENCE_LAT) {
  const jd = unixSec / 86400 + 2440587.5;
  const d = jd - 2451545.0;
  const lat = latDeg * DEG;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const eps = (23.4393 - 3.563e-7 * d) * DEG;
  const sinEps = Math.sin(eps);
  const cosEps = Math.cos(eps);
  const gmst = (280.46061837 + 360.98564736629 * d) % 360;
  const lst = (gmst + lonDeg) * DEG;

  function toHoriz(ra, dec) {
    const ha = lst - ra;
    const sinEl = sinLat * Math.sin(dec) + cosLat * Math.cos(dec) * Math.cos(ha);
    const el = Math.asin(Math.max(-1, Math.min(1, sinEl)));
    const az = Math.atan2(Math.sin(ha), Math.cos(ha) * sinLat - Math.tan(dec) * cosLat) + Math.PI;
    return {elevationDeg: el * RAD, azimuthDeg: ((az * RAD) % 360 + 360) % 360};
  }

  const gSun = (357.529 + 0.98560028 * d) * DEG;
  const qSun = (280.459 + 0.98564736 * d) * DEG;
  const lamSun = qSun + (1.915 * Math.sin(gSun) + 0.020 * Math.sin(2 * gSun)) * DEG;
  const raSun = Math.atan2(cosEps * Math.sin(lamSun), Math.cos(lamSun));
  const decSun = Math.asin(sinEps * Math.sin(lamSun));

  const L = (218.316 + 13.176396 * d) * DEG;
  const M = (134.963 + 13.064993 * d) * DEG;
  const F = (93.272 + 13.229350 * d) * DEG;
  const lamMoon = L + 6.289 * DEG * Math.sin(M);
  const betMoon = 5.128 * DEG * Math.sin(F);
  const sinLam = Math.sin(lamMoon);
  const cosLam = Math.cos(lamMoon);
  const sinBet = Math.sin(betMoon);
  const cosBet = Math.cos(betMoon);
  const raMoon = Math.atan2(sinLam * cosEps - Math.tan(betMoon) * sinEps, cosLam);
  const decMoon = Math.asin(sinBet * cosEps + cosBet * sinEps * sinLam);

  return {
    sun: toHoriz(raSun, decSun),
    moon: toHoriz(raMoon, decMoon),
  };
}

// Clockwise SVG rotation (deg) to turn a Celestial-North-Up diagram into Horizon-Zenith-Up.
// Derived by projecting Earth's spin axis p=(0, cosφ, sinφ) onto the tangent plane perpendicular
// to target unit vector u=(cosh·sinA, cosh·cosA, sinh).
export function horizonRotationDeg(azimuthDeg, altitudeDeg, latDeg = REFERENCE_LAT) {
  if (!Number.isFinite(azimuthDeg) || !Number.isFinite(altitudeDeg) || !Number.isFinite(latDeg)) return 0;
  const A = azimuthDeg * DEG;
  const h = altitudeDeg * DEG;
  const phi = latDeg * DEG;
  const pUp = -Math.cos(phi) * Math.sin(h) * Math.cos(A) + Math.sin(phi) * Math.cos(h);
  const pRight = -Math.cos(phi) * Math.sin(A);
  if (Math.hypot(pRight, pUp) < 1e-12) return 0;
  return Math.atan2(pRight, pUp) * RAD;
}

// Strictly for outbound AMap (高德地图) navigation links; never applied to scientific map layers.
export function wgs84ToGcj02(lon, lat) {
  const a = 6378245.0;
  const ee = 0.00669342162296594323;
  const x = lon - 105.0;
  const y = lat - 35.0;
  let dLat = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  dLat += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
  dLat += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0;
  dLat += (160.0 * Math.sin(y / 12.0 * Math.PI) + 320.0 * Math.sin(y * Math.PI / 30.0)) * 2.0 / 3.0;
  let dLon = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  dLon += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
  dLon += (20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin(x / 3.0 * Math.PI)) * 2.0 / 3.0;
  dLon += (150.0 * Math.sin(x / 12.0 * Math.PI) + 300.0 * Math.sin(x / 30.0 * Math.PI)) * 2.0 / 3.0;
  const radLat = lat * DEG;
  let magic = Math.sin(radLat);
  magic = 1 - ee * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * Math.PI);
  dLon = (dLon * 180.0) / (a / sqrtMagic * Math.cos(radLat) * Math.PI);
  return [lon + dLon, lat + dLat];
}

export function amapNavUrl(lon, lat, placeName = '') {
  const [gLon, gLat] = wgs84ToGcj02(lon, lat);
  const name = encodeURIComponent(placeName ? `交大凌掠·${placeName}` : '交大凌掠拍摄站位');
  return `https://uri.amap.com/marker?position=${gLon.toFixed(6)},${gLat.toFixed(6)}&name=${name}&coordinate=gaode`;
}
