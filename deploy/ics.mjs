// RFC 5545 .ics calendar export for scheduled satellite solar/lunar transits.
import {compassDirection, amapNavUrl} from './sky.mjs';

function escapeICS(text) {
  return String(text ?? '')
    .replaceAll('\\', '\\\\')
    .replaceAll(';', '\\;')
    .replaceAll(',', '\\,')
    .replaceAll('\r\n', '\\n')
    .replaceAll('\n', '\\n');
}

function icsUtcStamp(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

export function buildEventICS({event, localTime = null, location = null, placeName = '', shareUrl = ''}) {
  const targetLabel = event.target === 'sun' ? '凌日' : '凌月';
  const anchorIso = localTime || event.minimum_time;
  const anchorMs = Date.parse(anchorIso);
  // Create a practical 5-minute shooting window around transit, starting 2 min before.
  const startMs = anchorMs - 2 * 60_000;
  const endMs = anchorMs + 3 * 60_000;
  const lat = location?.latitude ?? event.observer?.latitude;
  const lon = location?.longitude ?? event.observer?.longitude;
  const az = event.target_azimuth_deg ?? event.azimuth_deg;
  const alt = event.target_altitude_deg ?? event.altitude_deg;
  const dir = compassDirection(az);

  const descLines = [
    `${event.name} (NORAD ${event.identifier}) ${targetLabel}`,
    `精确最近时刻 (UTC): ${anchorIso}${localTime ? ' (所选站位当地反解)' : ' (事件参考点)'}`,
    `持续时长: ${Number.isFinite(event.duration_ms) ? (event.duration_ms / 1000).toFixed(2) + ' s' : '未知'}`,
    Number.isFinite(alt) && Number.isFinite(az)
      ? `目标方向: 高度 ${alt.toFixed(1)}° · 方位 ${az.toFixed(1)}° (${dir})`
      : null,
    Number.isFinite(event.object_angular_diameter_arcsec)
      ? `卫星角直径: ${event.object_angular_diameter_arcsec.toFixed(2)}"`
      : null,
    placeName ? `拍摄站位: ${placeName}` : null,
    Number.isFinite(lon) && Number.isFinite(lat)
      ? `高德导航: ${amapNavUrl(lon, lat, placeName)}`
      : null,
    event.target === 'sun' ? '安全提示: 观测或拍摄太阳必须使用专用巴德膜/太阳滤镜，切勿直视太阳。' : null,
    shareUrl ? `预报链接: ${shareUrl}` : null,
  ].filter(Boolean);

  const locText = placeName
    ? `上海交通大学闵行校区 · ${placeName}`
    : '上海交通大学闵行校区';

  const uid = `${event.identifier}-${event.target}-${Math.round(anchorMs / 1000)}@sjtu-transit`;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SJTU Transit Observatory//Satellite Transit//ZH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${escapeICS(uid)}`,
    `DTSTAMP:${icsUtcStamp(Date.now())}`,
    `DTSTART:${icsUtcStamp(startMs)}`,
    `DTEND:${icsUtcStamp(endMs)}`,
    `SUMMARY:${escapeICS(`${event.target === 'sun' ? '☀' : '☾'} ${event.name} ${targetLabel}`)}`,
    `LOCATION:${escapeICS(locText)}`,
    ...(Number.isFinite(lat) && Number.isFinite(lon) ? [`GEO:${lat.toFixed(6)};${lon.toFixed(6)}`] : []),
    `DESCRIPTION:${escapeICS(descLines.join('\n'))}`,
    'BEGIN:VALARM',
    'TRIGGER:-PT15M',
    'ACTION:DISPLAY',
    `DESCRIPTION:${escapeICS(`${event.name} ${targetLabel} 将在 15 分钟后开始`)}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.join('\r\n') + '\r\n';
}
