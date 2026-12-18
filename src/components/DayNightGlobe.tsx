import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HubInstanceRuntimeView } from '../../contracts';
import coastlinesRaw from '../assets/world-coastlines.json';
import { fontFamily, globePalette, palette } from '../theme';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const CLUSTER_RADIUS_PX = 12;

export type SeasonPreview = 'live' | 'spring' | 'summer' | 'autumn' | 'winter';

interface MapGeoLabel {
  name: string;
  lat: number;
  lon: number;
  kind: 'continent' | 'ocean';
}

const CONTINENT_AND_OCEAN_LABELS: readonly MapGeoLabel[] = [
  { name: '亚洲', lat: 43, lon: 92, kind: 'continent' },
  { name: '欧洲', lat: 51, lon: 16, kind: 'continent' },
  { name: '非洲', lat: 8, lon: 21, kind: 'continent' },
  { name: '北美洲', lat: 46, lon: -102, kind: 'continent' },
  { name: '南美洲', lat: -15, lon: -58, kind: 'continent' },
  { name: '大洋洲', lat: -25, lon: 134, kind: 'continent' },
  { name: '南极洲', lat: -78, lon: 25, kind: 'continent' },
  { name: '太平洋', lat: 5, lon: -150, kind: 'ocean' },
  { name: '西太平洋', lat: 12, lon: 148, kind: 'ocean' },
  { name: '大西洋', lat: 16, lon: -38, kind: 'ocean' },
  { name: '印度洋', lat: -18, lon: 78, kind: 'ocean' },
  { name: '北冰洋', lat: 81, lon: 15, kind: 'ocean' },
  { name: '南冰洋', lat: -61, lon: -110, kind: 'ocean' },
];

export interface SolarPosition {
  declinationDeg: number;
  subsolarLonDeg: number;
  sunVec: [number, number, number];
}

/** Compute subsolar latitude (declination) and longitude from a UTC epoch timestamp (ms). */
export function computeSolarPosition(utcMs: number): SolarPosition {
  const daysSinceJ2000 = (utcMs - 946_728_000_000) / 86_400_000;
  const meanLon = (((280.46 + 0.9856474 * daysSinceJ2000) % 360) + 360) % 360;
  const meanAnomRad = ((((357.528 + 0.9856003 * daysSinceJ2000) % 360) + 360) % 360) * DEG2RAD;
  const eclipticLonRad = (meanLon + 1.915 * Math.sin(meanAnomRad) + 0.02 * Math.sin(2 * meanAnomRad)) * DEG2RAD;
  const obliquityRad = (23.439 - 0.0000004 * daysSinceJ2000) * DEG2RAD;

  const sinDec = Math.sin(obliquityRad) * Math.sin(eclipticLonRad);
  const decRad = Math.asin(Math.max(-1, Math.min(1, sinDec)));

  const b = (360 / 365.242) * (daysSinceJ2000 - 81) * DEG2RAD;
  const eotMinutes = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b);

  const utcDayFracHours = (((utcMs % 86_400_000) + 86_400_000) % 86_400_000) / 3_600_000;
  let subsolarLonDeg = (12 - (utcDayFracHours + eotMinutes / 60)) * 15;
  subsolarLonDeg = ((((subsolarLonDeg + 180) % 360) + 360) % 360) - 180;

  const lonRad = subsolarLonDeg * DEG2RAD;
  const cdec = Math.cos(decRad);
  return {
    declinationDeg: decRad * RAD2DEG,
    subsolarLonDeg,
    sunVec: [cdec * Math.cos(lonRad), cdec * Math.sin(lonRad), Math.sin(decRad)],
  };
}

/** Return the UTC timestamp shifted to a reference solstice/equinox day while keeping live UTC time-of-day. */
export function effectiveSolarMs(utcMs: number, preview: SeasonPreview): number {
  if (preview === 'live') return utcMs;
  const d = new Date(utcMs);
  const year = d.getUTCFullYear();
  const [month, day] =
    preview === 'spring' ? [2, 20] : preview === 'summer' ? [5, 21] : preview === 'autumn' ? [8, 22] : [11, 21];
  return Date.UTC(year, month, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

/** Describe current hemisphere season from UTC timestamp & solar declination. */
export function describeSeason(utcMs: number, declinationDeg: number): { shortLabel: string; detail: string } {
  const month = new Date(utcMs).getUTCMonth();
  if (month >= 2 && month <= 4) {
    return { shortLabel: '北春 · 南秋', detail: '春分过渡 · 南北日照渐趋均衡' };
  }
  if (month >= 5 && month <= 7) {
    return {
      shortLabel: '北夏 · 南冬',
      detail: declinationDeg > 18 ? '北极极昼 · 南极极夜' : '北半球日照偏长',
    };
  }
  if (month >= 8 && month <= 10) {
    return { shortLabel: '北秋 · 南春', detail: '秋分过渡 · 太阳直射点南移' };
  }
  return {
    shortLabel: '北冬 · 南夏',
    detail: declinationDeg < -18 ? '南极极昼 · 北极极夜' : '南半球日照偏长',
  };
}

/** Format local apparent solar time (`HH:MM`) and day/night state at a station longitude. */
export function formatLocalSolarTime(
  utcMs: number,
  latDeg: number,
  lonDeg: number,
  solar: SolarPosition,
): { text: string; isDaylight: boolean; sunElevDeg: number } {
  const utcHours = (((utcMs % 86_400_000) + 86_400_000) % 86_400_000) / 3_600_000;
  const localHours = (((utcHours + lonDeg / 15) % 24) + 24) % 24;
  const hh = Math.floor(localHours);
  const mm = Math.floor((localHours - hh) * 60);

  const clat = Math.cos(latDeg * DEG2RAD);
  const lonRad = lonDeg * DEG2RAD;
  const sx = clat * Math.cos(lonRad);
  const sy = clat * Math.sin(lonRad);
  const sz = Math.sin(latDeg * DEG2RAD);
  const cosZenith = sx * solar.sunVec[0] + sy * solar.sunVec[1] + sz * solar.sunVec[2];
  const sunElevDeg = Math.asin(Math.max(-1, Math.min(1, cosZenith))) * RAD2DEG;
  const isDaylight = sunElevDeg >= -0.833;
  return {
    text: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} (${isDaylight ? '白昼日照' : '夜间背阳'})`,
    isDaylight,
    sunElevDeg,
  };
}

function buildCameraBasis(centerLatDeg: number, centerLonDeg: number) {
  const lat = centerLatDeg * DEG2RAD;
  const lon = centerLonDeg * DEG2RAD;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);

  return {
    ex: -sinLon,
    ey: cosLon,
    ez: 0,
    nx: -sinLat * cosLon,
    ny: -sinLat * sinLon,
    nz: cosLat,
    ux: cosLat * cosLon,
    uy: cosLat * sinLon,
    uz: sinLat,
  };
}

export function stationDotColor(inst: HubInstanceRuntimeView, highlightGroupId?: string | null): string {
  if (highlightGroupId && inst.groupId !== highlightGroupId) {
    return globePalette.dotIdle;
  }
  if (!inst.enabled || inst.state === 'idle') return globePalette.dotIdle;
  if (inst.state === 'error') return globePalette.dotError;
  if (inst.state === 'starting') return globePalette.dotConnecting;
  if (inst.solution === 'FIX' || inst.solution === 'HOLD') return globePalette.dotFix;
  if (inst.solution === 'FLOAT') return globePalette.dotFloat;
  // Running but NONE / SPP indicates product or solver degradation -> amber warning.
  return globePalette.dotConnecting;
}

export function stationPillMeta(inst: HubInstanceRuntimeView): { cls: string; text: string } {
  if (!inst.enabled || inst.state === 'idle') return { cls: 'none', text: '未开启' };
  if (inst.state === 'error') return { cls: 'error', text: '断流异常' };
  if (inst.state === 'starting') {
    return { cls: 'starting', text: inst.waitReason?.includes('STOPPED') ? '等待开启流' : '建连等待' };
  }
  if (inst.solution === 'NONE' || inst.solution === 'SPP') {
    return { cls: 'warn', text: inst.solution };
  }
  return { cls: inst.solution.toLowerCase(), text: inst.solution };
}

function instancePriority(inst: HubInstanceRuntimeView, selectedId?: string | null): number {
  if (inst.id === selectedId) return 100;
  if (inst.focused) return 90;
  if (!inst.enabled || inst.state === 'idle') return 10;
  if (inst.solution === 'FIX' || inst.solution === 'HOLD') return 80;
  if (inst.state === 'running') return 70;
  if (inst.state === 'starting') return 60;
  if (inst.state === 'error') return 50;
  return 20;
}

interface ProjectedCluster {
  key: string;
  primary: HubInstanceRuntimeView;
  members: HubInstanceRuntimeView[];
  sx: number;
  sy: number;
  vz: number;
  radius: number;
  color: string;
}

export interface GlobeFocusTarget {
  lat: number;
  lon: number;
  zoom?: number;
  token: number;
}

export interface DayNightGlobeProps {
  instances: HubInstanceRuntimeView[];
  selectedInstanceId?: string | null;
  highlightGroupId?: string | null;
  active?: boolean;
  hideBottomBadge?: boolean;
  focusTarget?: GlobeFocusTarget | null;
  onSelectInstance?: (inst: HubInstanceRuntimeView) => void;
  onOpenMonitor?: (inst: HubInstanceRuntimeView) => void;
  onConfigureInstance?: (inst: HubInstanceRuntimeView) => void;
  onToggleInstance?: (inst: HubInstanceRuntimeView, enabled: boolean) => void;
}

const VERT_SRC = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG_SRC = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 vUv;

uniform vec2 uViewport;
uniform vec2 uCenter;
uniform float uRadius;
uniform vec3 uBasisE;
uniform vec3 uBasisN;
uniform vec3 uBasisU;
uniform vec3 uSunView;
uniform float uDecNorm;
uniform sampler2D uMaskTex;

const float PI = 3.14159265359;

float hash21(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float starLayer(vec2 px, float cell, float threshold) {
  vec2 id = floor(px / cell);
  vec2 gv = fract(px / cell) - 0.5;
  float n = hash21(id);
  if (n < threshold) return 0.0;
  vec2 offs = vec2(hash21(id + 17.1), hash21(id + 43.7)) - 0.5;
  float d = length(gv - offs * 0.65);
  float size = mix(0.055, 0.125, fract(n * 37.0));
  return smoothstep(size, 0.0, d) * mix(0.32, 0.92, fract(n * 91.0));
}

float wash(vec3 w, vec3 anchor, float radius) {
  float d = distance(w, anchor) / radius;
  float k = clamp(1.0 - d * d, 0.0, 1.0);
  return k * k;
}

void main() {
  vec2 fragPx = vec2(vUv.x * uViewport.x, (1.0 - vUv.y) * uViewport.y);
  vec2 delta = (fragPx - uCenter) / uRadius;
  delta.y = -delta.y;
  float r2 = dot(delta, delta);
  float r = sqrt(r2);

  // Deep space radial backdrop with subtle cool-indigo nebula tint & static micro-starfield
  float bgT = clamp(length(fragPx - vec2(uViewport.x * 0.5, uViewport.y * 0.50)) / (max(uViewport.x, uViewport.y) * 0.78), 0.0, 1.0);
  vec3 spaceCol = mix(vec3(0.055, 0.094, 0.158), vec3(0.020, 0.032, 0.058), bgT);
  float neb = smoothstep(1.35, 0.25, length((vUv - vec2(0.36, 0.62)) * vec2(1.4, 1.0)));
  spaceCol += vec3(0.018, 0.036, 0.068) * neb;
  if (r > 1.008) {
    float s1 = starLayer(fragPx, 46.0, 0.968);
    float s2 = starLayer(fragPx + vec2(19.0, 27.0), 82.0, 0.945);
    float starMask = smoothstep(1.01, 1.12, r);
    spaceCol += (vec3(0.76, 0.87, 1.0) * s1 * 0.55 + vec3(1.0, 0.93, 0.80) * s2 * 0.45) * starMask;
  }

  // Two-layer directional outer atmosphere Rayleigh scatter halo
  vec2 haloDelta = delta - uSunView.xy * 0.07;
  float haloR = length(haloDelta);
  float innerHalo = (1.0 - smoothstep(0.98, 1.08, haloR)) * smoothstep(0.91, 1.005, r);
  float outerHalo = (1.0 - smoothstep(0.98, 1.24, haloR)) * smoothstep(0.92, 1.02, r);
  float daySideHalo = clamp(dot(normalize(vec2(delta.x + 1e-4, delta.y)), normalize(uSunView.xy + vec2(1e-4))) * 0.5 + 0.5, 0.0, 1.0);
  float sunVis = clamp(uSunView.z + 0.45, 0.0, 1.0);
  vec3 haloCol = mix(vec3(0.20, 0.36, 0.64), vec3(0.48, 0.78, 1.0), daySideHalo * sunVis);
  float twilightRim = smoothstep(0.30, 0.55, daySideHalo) * (1.0 - smoothstep(0.55, 0.82, daySideHalo));
  vec3 outCol = spaceCol
    + haloCol * (innerHalo * mix(0.18, 0.46, daySideHalo) + outerHalo * mix(0.06, 0.18, daySideHalo))
    + vec3(0.96, 0.56, 0.28) * (innerHalo * twilightRim * 0.14);

  if (r > 1.005) {
    gl_FragColor = vec4(outCol, 1.0);
    return;
  }

  float edgeAA = 1.0 - smoothstep(0.994, 1.004, r);
  float clampedR2 = min(r2, 1.0);
  float nz = sqrt(max(0.0, 1.0 - clampedR2));
  vec3 viewVec = vec3(delta.x, delta.y, nz);
  vec3 w = normalize(delta.x * uBasisE + delta.y * uBasisN + nz * uBasisU);

  float lon = atan(w.y, w.x);
  float lat = asin(clamp(w.z, -1.0, 1.0));
  vec2 texUv = vec2(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI);
  vec4 maskSample = texture2D(uMaskTex, texUv);
  float land = maskSample.r;
  float coast = maskSample.g;

  float nhSummer = max(0.0, uDecNorm);
  float nhWinter = max(0.0, -uDecNorm);
  float shWinter = nhSummer;
  float latDeg = lat * 57.2957795;

  // Smooth ocean depth + subsolar specular sheen
  float cosSun = dot(viewVec, uSunView);
  vec3 oceanDeep = vec3(0.055, 0.149, 0.267);
  vec3 oceanShallow = vec3(0.098, 0.247, 0.392);
  vec3 oceanCol = mix(oceanDeep, oceanShallow, 0.35 + 0.45 * nz + 0.2 * land);
  float spec = pow(max(0.0, cosSun), 7.0) * 0.22 * (1.0 - land);
  oceanCol += vec3(0.65, 0.84, 1.0) * spec;

  // Smooth 3D spherical seasonal biomes (zero grid artifacts)
  vec3 baseSummer = vec3(0.220, 0.384, 0.298);
  vec3 baseAutumn = vec3(0.337, 0.353, 0.267);
  vec3 baseWinter = vec3(0.259, 0.314, 0.345);
  vec3 desertCol = vec3(0.455, 0.400, 0.322);
  vec3 plateauCol = vec3(0.376, 0.400, 0.424);
  vec3 rainCol = vec3(0.157, 0.322, 0.267);
  vec3 snowCol = vec3(0.545, 0.616, 0.678);
  vec3 iceCol = vec3(0.620, 0.718, 0.796);

  vec3 landCol = mix(baseAutumn, baseSummer, 0.38 + 0.18 * uDecNorm);

  // Tropical rainforest belt (Amazon, Congo, Maritime SE Asia)
  float rainW = max(
    wash(w, vec3(0.468, -0.881, -0.070), 0.34),
    max(wash(w, vec3(0.927, 0.375, 0.0), 0.28), wash(w, vec3(-0.342, 0.939, 0.035), 0.28))
  );
  landCol = mix(landCol, rainCol, rainW * 0.78);

  // Deserts (Sahara, Arabia, Gobi, Australian Outback, SW North America)
  float desertW = max(
    max(wash(w, vec3(0.897, 0.207, 0.391), 0.38), wash(w, vec3(0.640, 0.662, 0.391), 0.28)),
    max(wash(w, vec3(-0.154, 0.727, 0.669), 0.28), max(wash(w, vec3(-0.618, 0.663, -0.423), 0.28), wash(w, vec3(-0.314, -0.777, 0.545), 0.22)))
  );
  landCol = mix(landCol, desertCol, desertW * 0.74);

  // High plateaus (Tibet, Andes)
  float platW = max(wash(w, vec3(0.029, 0.838, 0.545), 0.26), wash(w, vec3(0.372, -0.875, -0.309), 0.22));
  landCol = mix(landCol, plateauCol, platW * 0.66);

  // NH seasonal lushness & winter snowline
  float nhMid = smoothstep(22.0, 48.0, latDeg) * (1.0 - smoothstep(55.0, 70.0, latDeg));
  landCol = mix(landCol, baseSummer * 1.12, nhSummer * nhMid * 0.45);
  float snowLineLat = mix(64.0, 44.0, nhWinter);
  float nhSnow = smoothstep(snowLineLat - 8.0, snowLineLat + 10.0, latDeg) * (0.35 + 0.65 * nhWinter);
  landCol = mix(landCol, snowCol, nhSnow * 0.76);

  // Greenland & Arctic ice + Antarctic ice sheet
  float greenlandW = wash(w, vec3(0.192, -0.173, 0.966), 0.28);
  float arcticIce = max(greenlandW * 0.92, smoothstep(73.0, 84.0, latDeg) * (0.65 + 0.35 * nhWinter));
  float antMask = smoothstep(60.0 - shWinter * 3.0, 72.0, -latDeg);
  landCol = mix(landCol, iceCol, clamp(max(arcticIce, antMask * 0.95), 0.0, 1.0));

  vec3 surfCol = mix(oceanCol, landCol, land);

  // Day / Rayleigh Twilight / Night shading
  vec3 daySun = vec3(1.0, 0.957, 0.840);
  vec3 twWarm = vec3(0.933, 0.502, 0.243);
  vec3 twDeep = vec3(0.212, 0.165, 0.361);
  vec3 nightCol = vec3(0.016, 0.035, 0.075);

  vec3 litCol;
  if (cosSun > 0.14) {
    float lambert = 0.82 + 0.24 * cosSun;
    litCol = surfCol * lambert + (daySun - surfCol) * (0.10 * cosSun);
  } else if (cosSun >= -0.16) {
    float d = (cosSun - 0.01) / 0.14;
    float wSun = max(0.0, 1.0 - d * d);
    float sunset = wSun * wSun;
    float duskT = (0.14 - cosSun) / 0.30;
    float smoothDusk = duskT * duskT * (3.0 - 2.0 * duskT);
    float darkMul = mix(0.82, 0.22, smoothDusk);
    vec3 base = surfCol * darkMul;
    litCol = base * (1.0 - sunset * 0.34 - smoothDusk * 0.22)
           + twWarm * (sunset * 0.30)
           + twDeep * (smoothDusk * (1.0 - sunset) * 0.20)
           + nightCol * (smoothDusk * 0.56);
  } else {
    litCol = surfCol * 0.22 + nightCol * 0.78;
  }

  // Subtle spherical graticule (30° parallels & meridians + Equator + Tropics + Polar circles)
  float lonDeg = lon * 57.2957795;
  float pxDeg = 90.0 / max(uRadius, 80.0);
  float latMod = abs(mod(latDeg + 90.0 + 15.0, 30.0) - 15.0);
  float lonMod = abs(mod(lonDeg + 180.0 + 15.0, 30.0) - 15.0) * max(0.18, cos(lat));
  float gratLine = max(
    (1.0 - smoothstep(pxDeg * 0.2, pxDeg * 1.15, latMod)) * step(abs(latDeg), 75.0),
    (1.0 - smoothstep(pxDeg * 0.2, pxDeg * 1.15, lonMod)) * step(abs(latDeg), 84.0)
  );
  float eqLine = 1.0 - smoothstep(pxDeg * 0.25, pxDeg * 1.3, abs(latDeg));
  float tropLine = 1.0 - smoothstep(pxDeg * 0.2, pxDeg * 1.1, abs(abs(latDeg) - 23.44));
  float polarLine = 1.0 - smoothstep(pxDeg * 0.2, pxDeg * 1.1, abs(abs(latDeg) - 66.56));
  float termLine = 1.0 - smoothstep(0.002, 0.011, abs(cosSun));

  litCol = mix(litCol, vec3(0.51, 0.73, 1.0), gratLine * 0.11);
  litCol = mix(litCol, vec3(0.55, 0.76, 1.0), eqLine * 0.22);
  litCol = mix(litCol, vec3(1.0, 0.77, 0.47), tropLine * 0.13);
  litCol = mix(litCol, vec3(0.59, 0.82, 1.0), polarLine * 0.17);

  // Crisp antialiased coastline stroke from high-res texture
  litCol = mix(litCol, vec3(0.67, 0.85, 1.0), coast * 0.68);
  // Subtle golden terminator line
  litCol = mix(litCol, vec3(1.0, 0.75, 0.42), termLine * 0.38);

  // Crisp inner atmosphere Fresnel rim (sky-blue dayside + subtle warm terminator edge)
  float fresnel = pow(1.0 - nz, 3.2);
  float rimDay = smoothstep(-0.25, 0.45, cosSun);
  litCol += mix(vec3(0.25, 0.45, 0.78), vec3(0.50, 0.78, 1.0), rimDay) * fresnel * mix(0.16, 0.34, rimDay);

  vec3 finalCol = mix(outCol, clamp(litCol, 0.0, 1.0), edgeAA);
  gl_FragColor = vec4(finalCol, 1.0);
}
`;

interface WebGLGlobeState {
  gl: WebGLRenderingContext;
  program: WebGLProgram;
  uViewport: WebGLUniformLocation | null;
  uCenter: WebGLUniformLocation | null;
  uRadius: WebGLUniformLocation | null;
  uBasisE: WebGLUniformLocation | null;
  uBasisN: WebGLUniformLocation | null;
  uBasisU: WebGLUniformLocation | null;
  uSunView: WebGLUniformLocation | null;
  uDecNorm: WebGLUniformLocation | null;
}

/** Rasterize `world-coastlines.json` once into a high-res 2048×1024 RGBA texture (R=land, G=coastline). */
let cachedEquirectCanvas: HTMLCanvasElement | null = null;

function getEquirectMaskCanvas(): HTMLCanvasElement {
  if (cachedEquirectCanvas) return cachedEquirectCanvas;
  const W = 2048;
  const H = 1024;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;

  const landCanvas = document.createElement('canvas');
  landCanvas.width = W;
  landCanvas.height = H;
  const lctx = landCanvas.getContext('2d')!;
  lctx.fillStyle = '#000';
  lctx.fillRect(0, 0, W, H);
  lctx.fillStyle = '#fff';

  const coastCanvas = document.createElement('canvas');
  coastCanvas.width = W;
  coastCanvas.height = H;
  const cctx = coastCanvas.getContext('2d')!;
  cctx.fillStyle = '#000';
  cctx.fillRect(0, 0, W, H);
  cctx.strokeStyle = '#fff';
  cctx.lineWidth = 1.65;
  cctx.lineJoin = 'round';
  cctx.lineCap = 'round';

  const toX = (lon: number) => ((lon + 180) / 360) * W;
  const toY = (lat: number) => ((90 - lat) / 180) * H;

  for (const ring of coastlinesRaw as number[][][]) {
    if (ring.length < 3) continue;
    const unwrapped: Array<[number, number]> = [[ring[0][0], ring[0][1]]];
    for (let i = 1; i < ring.length; i++) {
      let lon = ring[i][0];
      const prevLon = unwrapped[i - 1][0];
      while (lon - prevLon > 180) lon -= 360;
      while (lon - prevLon < -180) lon += 360;
      unwrapped.push([lon, ring[i][1]]);
    }
    const span = unwrapped[unwrapped.length - 1][0] - unwrapped[0][0];
    const isPolarWrap = Math.abs(span) > 300;

    if (isPolarWrap) {
      const poleLat = unwrapped[0][1] < 0 ? -90 : 90;
      lctx.beginPath();
      lctx.moveTo(toX(unwrapped[0][0]), toY(unwrapped[0][1]));
      for (let i = 1; i < unwrapped.length; i++) {
        lctx.lineTo(toX(unwrapped[i][0]), toY(unwrapped[i][1]));
      }
      lctx.lineTo(toX(unwrapped[unwrapped.length - 1][0]), toY(poleLat));
      lctx.lineTo(toX(unwrapped[0][0]), toY(poleLat));
      lctx.closePath();
      lctx.fill();

      cctx.beginPath();
      cctx.moveTo(toX(unwrapped[0][0]), toY(unwrapped[0][1]));
      for (let i = 1; i < unwrapped.length; i++) {
        cctx.lineTo(toX(unwrapped[i][0]), toY(unwrapped[i][1]));
      }
      cctx.stroke();
    } else {
      for (const shift of [-360, 0, 360]) {
        let minLon = Infinity;
        let maxLon = -Infinity;
        for (let i = 0; i < unwrapped.length; i++) {
          const sl = unwrapped[i][0] + shift;
          if (sl < minLon) minLon = sl;
          if (sl > maxLon) maxLon = sl;
        }
        if (maxLon < -182 || minLon > 182) continue;

        lctx.beginPath();
        cctx.beginPath();
        for (let i = 0; i < unwrapped.length; i++) {
          const x = toX(unwrapped[i][0] + shift);
          const y = toY(unwrapped[i][1]);
          if (i === 0) {
            lctx.moveTo(x, y);
            cctx.moveTo(x, y);
          } else {
            lctx.lineTo(x, y);
            cctx.lineTo(x, y);
          }
        }
        lctx.closePath();
        lctx.fill();
        cctx.closePath();
        cctx.stroke();
      }
    }
  }

  const outCtx = c.getContext('2d')!;
  const landData = lctx.getImageData(0, 0, W, H).data;
  const coastData = cctx.getImageData(0, 0, W, H).data;
  const merged = outCtx.createImageData(W, H);
  const dst = merged.data;
  for (let i = 0; i < dst.length; i += 4) {
    dst[i] = landData[i];
    dst[i + 1] = coastData[i];
    dst[i + 2] = 0;
    dst[i + 3] = 255;
  }
  outCtx.putImageData(merged, 0, 0);
  cachedEquirectCanvas = c;
  return c;
}

function initWebGLGlobe(canvas: HTMLCanvasElement): WebGLGlobeState | null {
  const gl = canvas.getContext('webgl', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
  });
  if (!gl) return null;

  const compile = (type: number, src: string) => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };

  const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
  const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
  if (!vs || !fs) return null;

  const program = gl.createProgram();
  if (!program) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    return null;
  }
  gl.useProgram(program);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
  const aPos = gl.getAttribLocation(program, 'aPos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  const maskCanvas = getEquirectMaskCanvas();
  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, maskCanvas);
  if (gl.getError() !== gl.NO_ERROR) {
    return null;
  }
  gl.uniform1i(gl.getUniformLocation(program, 'uMaskTex'), 0);

  return {
    gl,
    program,
    uViewport: gl.getUniformLocation(program, 'uViewport'),
    uCenter: gl.getUniformLocation(program, 'uCenter'),
    uRadius: gl.getUniformLocation(program, 'uRadius'),
    uBasisE: gl.getUniformLocation(program, 'uBasisE'),
    uBasisN: gl.getUniformLocation(program, 'uBasisN'),
    uBasisU: gl.getUniformLocation(program, 'uBasisU'),
    uSunView: gl.getUniformLocation(program, 'uSunView'),
    uDecNorm: gl.getUniformLocation(program, 'uDecNorm'),
  };
}

/** Pre-projected 3D unit-sphere coastline rings for fast 2D Canvas orthographic fallback when WebGL is unavailable. */
let cached3DCoastlines: Float32Array[] | null = null;

function get3DCoastlines(): Float32Array[] {
  if (cached3DCoastlines) return cached3DCoastlines;
  const rings: Float32Array[] = [];
  for (const ring of coastlinesRaw as number[][][]) {
    if (ring.length < 3) continue;
    const arr = new Float32Array(ring.length * 3);
    for (let i = 0; i < ring.length; i++) {
      const lon = ring[i][0] * DEG2RAD;
      const lat = ring[i][1] * DEG2RAD;
      const clat = Math.cos(lat);
      arr[i * 3] = clat * Math.cos(lon);
      arr[i * 3 + 1] = clat * Math.sin(lon);
      arr[i * 3 + 2] = Math.sin(lat);
    }
    rings.push(arr);
  }
  cached3DCoastlines = rings;
  return rings;
}

/** Full 2D Canvas orthographic Day/Night 3D globe fallback for Linux WebKitGTK / VM / headless environments without WebGL. */
function drawFallback2DGlobe(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  cx: number,
  cy: number,
  R: number,
  basis: ReturnType<typeof buildCameraBasis>,
  sunVec: [number, number, number],
  sunVx: number,
  sunVy: number,
  sunVz: number,
) {
  // 1. Deep-space background
  const bg = ctx.createRadialGradient(cx, cy, R * 0.65, cx, cy, Math.max(width, height) * 0.8);
  bg.addColorStop(0, '#0c182b');
  bg.addColorStop(0.6, '#070f1c');
  bg.addColorStop(1, '#040811');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Deterministic subtle starfield outside the sphere
  ctx.fillStyle = 'rgba(205, 226, 255, 0.52)';
  for (let i = 0; i < 90; i++) {
    const sx = ((i * 2654435761) % 10007) / 10007;
    const sy = ((i * 2246822519 + 31337) % 10007) / 10007;
    const px = sx * width;
    const py = sy * height;
    const dx = px - cx;
    const dy = py - cy;
    if (dx * dx + dy * dy <= (R + 6) * (R + 6)) continue;
    const r = i % 5 === 0 ? 1.25 : 0.75;
    ctx.globalAlpha = 0.22 + ((i * 73) % 100) / 170;
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // 2. Outer atmospheric glow
  const halo = ctx.createRadialGradient(cx, cy, R * 0.94, cx, cy, R * 1.14);
  halo.addColorStop(0, 'rgba(78, 161, 255, 0.24)');
  halo.addColorStop(0.55, 'rgba(56, 134, 224, 0.08)');
  halo.addColorStop(1, 'rgba(56, 134, 224, 0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, R * 1.14, 0, Math.PI * 2);
  ctx.fill();

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.clip();

  // 3. 3D Ocean sphere shading shifted toward the sunlit hemisphere
  const lightX = cx + sunVx * R * 0.58;
  const lightY = cy - sunVy * R * 0.58;
  const ocean = ctx.createRadialGradient(lightX, lightY, R * 0.08, cx, cy, R * 1.15);
  ocean.addColorStop(0, sunVz > -0.25 ? '#1a426c' : '#122c4a');
  ocean.addColorStop(0.55, '#0e243d');
  ocean.addColorStop(1, '#071221');
  ctx.fillStyle = ocean;
  ctx.fillRect(cx - R, cy - R, R * 2, R * 2);

  // 4. Spherical graticule (30 deg parallels & meridians)
  ctx.strokeStyle = 'rgba(130, 176, 228, 0.12)';
  ctx.lineWidth = 0.8;
  for (let latDeg = -60; latDeg <= 60; latDeg += 30) {
    const lat = latDeg * DEG2RAD;
    const clat = Math.cos(lat);
    const slat = Math.sin(lat);
    let penDown = false;
    ctx.beginPath();
    for (let lonDeg = -180; lonDeg <= 180; lonDeg += 4) {
      const lon = lonDeg * DEG2RAD;
      const x = clat * Math.cos(lon);
      const y = clat * Math.sin(lon);
      const vz = x * basis.ux + y * basis.uy + slat * basis.uz;
      if (vz >= 0) {
        const px = cx + (x * basis.ex + y * basis.ey) * R;
        const py = cy - (x * basis.nx + y * basis.ny + slat * basis.nz) * R;
        if (!penDown) {
          ctx.moveTo(px, py);
          penDown = true;
        } else {
          ctx.lineTo(px, py);
        }
      } else {
        penDown = false;
      }
    }
    ctx.stroke();
  }
  for (let lonDeg = -180; lonDeg < 180; lonDeg += 30) {
    const lon = lonDeg * DEG2RAD;
    const clon = Math.cos(lon);
    const slon = Math.sin(lon);
    let penDown = false;
    ctx.beginPath();
    for (let latDeg = -88; latDeg <= 88; latDeg += 4) {
      const lat = latDeg * DEG2RAD;
      const clat = Math.cos(lat);
      const x = clat * clon;
      const y = clat * slon;
      const z = Math.sin(lat);
      const vz = x * basis.ux + y * basis.uy + z * basis.uz;
      if (vz >= 0) {
        const px = cx + (x * basis.ex + y * basis.ey) * R;
        const py = cy - (x * basis.nx + y * basis.ny + z * basis.nz) * R;
        if (!penDown) {
          ctx.moveTo(px, py);
          penDown = true;
        } else {
          ctx.lineTo(px, py);
        }
      } else {
        penDown = false;
      }
    }
    ctx.stroke();
  }

  // 5. Real 3D orthographic continents & coastlines
  const rings = get3DCoastlines();
  ctx.fillStyle = 'rgba(38, 82, 102, 0.86)';
  ctx.strokeStyle = 'rgba(126, 188, 235, 0.72)';
  ctx.lineWidth = 1.05;
  ctx.lineJoin = 'round';
  for (let r = 0; r < rings.length; r++) {
    const arr = rings[r];
    const n = arr.length / 3;
    let visibleCount = 0;
    for (let i = 0; i < n; i++) {
      const vz = arr[i * 3] * basis.ux + arr[i * 3 + 1] * basis.uy + arr[i * 3 + 2] * basis.uz;
      if (vz > -0.02) {
        visibleCount++;
        break;
      }
    }
    if (visibleCount === 0) continue;

    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = arr[i * 3];
      const y = arr[i * 3 + 1];
      const z = arr[i * 3 + 2];
      const vx = x * basis.ex + y * basis.ey;
      const vy = x * basis.nx + y * basis.ny + z * basis.nz;
      const vz = x * basis.ux + y * basis.uy + z * basis.uz;
      let px: number;
      let py: number;
      if (vz >= 0) {
        px = cx + vx * R;
        py = cy - vy * R;
      } else {
        const mag = Math.hypot(vx, vy) || 1;
        px = cx + (vx / mag) * R;
        py = cy - (vy / mag) * R;
      }
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  // 6. Night-side shading + golden day/night terminator arc
  const [sx, sy, sz] = sunVec;
  const nightX = cx - sunVx * R * 0.68;
  const nightY = cy + sunVy * R * 0.68;
  const nightGrad = ctx.createRadialGradient(nightX, nightY, R * 0.15, nightX, nightY, R * 1.45);
  nightGrad.addColorStop(0, 'rgba(3, 8, 18, 0.62)');
  nightGrad.addColorStop(0.55, 'rgba(5, 11, 24, 0.34)');
  nightGrad.addColorStop(1, 'rgba(5, 11, 24, 0)');
  ctx.fillStyle = nightGrad;
  ctx.fillRect(cx - R, cy - R, R * 2, R * 2);

  // Build an orthonormal pair (t1, t2) spanning the terminator plane perpendicular to sunVec
  let t1x = -sy;
  let t1y = sx;
  let t1z = 0;
  let t1Len = Math.hypot(t1x, t1y, t1z);
  if (t1Len < 1e-4) {
    t1x = 1;
    t1y = 0;
    t1z = 0;
    t1Len = 1;
  }
  t1x /= t1Len;
  t1y /= t1Len;
  t1z /= t1Len;
  const t2x = sy * t1z - sz * t1y;
  const t2y = sz * t1x - sx * t1z;
  const t2z = sx * t1y - sy * t1x;

  const drawTerminator = (stroke: string, widthPx: number) => {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = widthPx;
    let pen = false;
    ctx.beginPath();
    for (let deg = 0; deg <= 360; deg += 2) {
      const a = deg * DEG2RAD;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const px3 = t1x * ca + t2x * sa;
      const py3 = t1y * ca + t2y * sa;
      const pz3 = t1z * ca + t2z * sa;
      const vz = px3 * basis.ux + py3 * basis.uy + pz3 * basis.uz;
      if (vz >= -0.01) {
        const px = cx + (px3 * basis.ex + py3 * basis.ey) * R;
        const py = cy - (px3 * basis.nx + py3 * basis.ny + pz3 * basis.nz) * R;
        if (!pen) {
          ctx.moveTo(px, py);
          pen = true;
        } else {
          ctx.lineTo(px, py);
        }
      } else {
        pen = false;
      }
    }
    ctx.stroke();
  };
  drawTerminator('rgba(246, 166, 77, 0.24)', 7.5);
  drawTerminator('rgba(255, 198, 128, 0.72)', 1.6);

  ctx.restore();
}

export default function DayNightGlobe({
  instances,
  selectedInstanceId,
  highlightGroupId,
  active = true,
  hideBottomBadge = false,
  focusTarget,
  onSelectInstance,
  onOpenMonitor,
  onConfigureInstance,
  onToggleInstance,
}: DayNightGlobeProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const glCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const glStateRef = useRef<WebGLGlobeState | null>(null);
  const glInitAttemptedRef = useRef(false);

  const viewRef = useRef({ lat: 26, lon: 108, zoom: 1.12, vLat: 0, vLon: 0 });
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    lastX: number;
    lastY: number;
    startX: number;
    startY: number;
  }>({ active: false, moved: false, lastX: 0, lastY: 0, startX: 0, startY: 0 });
  const rafRef = useRef<number>(0);
  const dragRafRef = useRef<number>(0);
  const flyRafRef = useRef<number>(0);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popoverEnteredRef = useRef(false);
  const clustersRef = useRef<ProjectedCluster[]>([]);

  const [utcNow, setUtcNow] = useState(() => Date.now());
  const [hoveredClusterKey, setHoveredClusterKey] = useState<string | null>(null);
  const [hoverAnchor, setHoverAnchor] = useState<{ x: number; y: number } | null>(null);
  const hoveredKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const id = setInterval(() => setUtcNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const solar = useMemo(() => computeSolarPosition(utcNow), [utcNow]);
  const seasonInfo = useMemo(() => describeSeason(utcNow, solar.declinationDeg), [solar.declinationDeg, utcNow]);

  const geoInstances = useMemo(
    () =>
      instances
        .filter(
          (i): i is HubInstanceRuntimeView & { latitude: number; longitude: number } =>
            typeof i.latitude === 'number' &&
            Number.isFinite(i.latitude) &&
            typeof i.longitude === 'number' &&
            Number.isFinite(i.longitude),
        )
        .map((inst) => {
          const latRad = inst.latitude * DEG2RAD;
          const lonRad = inst.longitude * DEG2RAD;
          const clat = Math.cos(latRad);
          return {
            inst,
            x: clat * Math.cos(lonRad),
            y: clat * Math.sin(lonRad),
            z: Math.sin(latRad),
          };
        }),
    [instances],
  );

  const drawGlobe = useCallback(() => {
    if (!active) return;
    const glCanvas = glCanvasRef.current;
    const overlayCanvas = overlayCanvasRef.current;
    const container = containerRef.current;
    if (!glCanvas || !overlayCanvas || !container) return;

    const width = container.clientWidth;
    const height = container.clientHeight;
    if (width <= 10 || height <= 10) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);

    if (glCanvas.width !== targetW || glCanvas.height !== targetH) {
      glCanvas.width = targetW;
      glCanvas.height = targetH;
    }
    if (overlayCanvas.width !== targetW || overlayCanvas.height !== targetH) {
      overlayCanvas.width = targetW;
      overlayCanvas.height = targetH;
    }

    if (!glInitAttemptedRef.current) {
      glInitAttemptedRef.current = true;
      glStateRef.current = initWebGLGlobe(glCanvas);
    }

    const view = viewRef.current;
    const cx = width * 0.5;
    const cy = height * 0.53;
    const baseRadius = Math.min(width, height) * 0.39;
    const R = baseRadius * view.zoom;
    const basis = buildCameraBasis(view.lat, view.lon);

    const [sx, sy, sz] = solar.sunVec;
    const sunVx = sx * basis.ex + sy * basis.ey;
    const sunVy = sx * basis.nx + sy * basis.ny + sz * basis.nz;
    const sunVz = sx * basis.ux + sy * basis.uy + sz * basis.uz;
    const decNorm = Math.max(-1, Math.min(1, solar.declinationDeg / 23.44));

    // Layer 1: GPU WebGL Fragment Shader (< 0.08ms per frame) with full 2D Canvas 3D fallback
    let glState = glStateRef.current;
    if (glState && glState.gl.isContextLost()) {
      glStateRef.current = null;
      glState = null;
    }

    // Layer 2 (and full 2D globe fallback when WebGL is unavailable): 2D Overlay Canvas
    const ctx = overlayCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, targetW, targetH);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (glState) {
      glCanvas.style.opacity = '1';
      const { gl } = glState;
      gl.viewport(0, 0, targetW, targetH);
      gl.useProgram(glState.program);
      gl.uniform2f(glState.uViewport, targetW, targetH);
      gl.uniform2f(glState.uCenter, cx * dpr, cy * dpr);
      gl.uniform1f(glState.uRadius, R * dpr);
      gl.uniform3f(glState.uBasisE, basis.ex, basis.ey, basis.ez);
      gl.uniform3f(glState.uBasisN, basis.nx, basis.ny, basis.nz);
      gl.uniform3f(glState.uBasisU, basis.ux, basis.uy, basis.uz);
      gl.uniform3f(glState.uSunView, sunVx, sunVy, sunVz);
      gl.uniform1f(glState.uDecNorm, decNorm);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    } else {
      // Make glCanvas transparent so a broken/black WebGL surface on Linux WebKitGTK never obscures the 2D globe.
      glCanvas.style.opacity = '0';
      drawFallback2DGlobe(ctx, width, height, cx, cy, R, basis, solar.sunVec, sunVx, sunVy, sunVz);
    }

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.clip();

    if (sunVz > 0.02) {
      const subX = cx + sunVx * R;
      const subY = cy - sunVy * R;
      ctx.fillStyle = globePalette.subsolarHalo;
      ctx.beginPath();
      ctx.arc(subX, subY, 12, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = globePalette.subsolarCore;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(subX, subY, 4.2, 0, Math.PI * 2);
      ctx.stroke();
    }

    const labelAlpha = Math.max(0, Math.min(1, (2.25 - view.zoom) / 0.85));
    if (labelAlpha > 0.04) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const lbl of CONTINENT_AND_OCEAN_LABELS) {
        const latRad = lbl.lat * DEG2RAD;
        const lonRad = lbl.lon * DEG2RAD;
        const clat = Math.cos(latRad);
        const x = clat * Math.cos(lonRad);
        const y = clat * Math.sin(lonRad);
        const z = Math.sin(latRad);
        const vz = x * basis.ux + y * basis.uy + z * basis.uz;
        if (vz <= 0.3) continue;
        const px = cx + (x * basis.ex + y * basis.ey) * R;
        const py = cy - (x * basis.nx + y * basis.ny + z * basis.nz) * R;
        ctx.globalAlpha = labelAlpha * Math.min(1, (vz - 0.3) / 0.25);
        ctx.font = lbl.kind === 'continent' ? `600 12.5px ${fontFamily}` : `italic 500 11.5px ${fontFamily}`;
        ctx.fillStyle = lbl.kind === 'continent' ? globePalette.continentLabel : globePalette.oceanLabel;
        ctx.fillText(lbl.name, px, py);
      }
      ctx.restore();
    }
    ctx.restore();

    // Outer atmosphere border ring
    ctx.strokeStyle = globePalette.atmosphereRim;
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.stroke();

    // Project visible stations & greedily merge ONLY ultra-close / zero-baseline stations (<= 12px screen distance)
    const rawVisible: Array<{ inst: HubInstanceRuntimeView; sx: number; sy: number; vz: number; prio: number }> = [];
    for (let i = 0; i < geoInstances.length; i++) {
      const item = geoInstances[i];
      const vz = item.x * basis.ux + item.y * basis.uy + item.z * basis.uz;
      if (vz < 0) continue;
      rawVisible.push({
        inst: item.inst,
        sx: cx + (item.x * basis.ex + item.y * basis.ey) * R,
        sy: cy - (item.x * basis.nx + item.y * basis.ny + item.z * basis.nz) * R,
        vz,
        prio: instancePriority(item.inst, selectedInstanceId),
      });
    }
    rawVisible.sort((a, b) => b.prio - a.prio);

    const clusterDist2 = CLUSTER_RADIUS_PX * CLUSTER_RADIUS_PX;
    const clusters: ProjectedCluster[] = [];
    for (let i = 0; i < rawVisible.length; i++) {
      const cand = rawVisible[i];
      let mergedInto: ProjectedCluster | null = null;
      for (let j = 0; j < clusters.length; j++) {
        const cl = clusters[j];
        const dx = cl.sx - cand.sx;
        const dy = cl.sy - cand.sy;
        if (dx * dx + dy * dy <= clusterDist2) {
          mergedInto = cl;
          break;
        }
      }
      if (mergedInto) {
        mergedInto.members.push(cand.inst);
      } else {
        clusters.push({
          key: cand.inst.id,
          primary: cand.inst,
          members: [cand.inst],
          sx: cand.sx,
          sy: cand.sy,
          vz: cand.vz,
          radius: 4.5,
          color: stationDotColor(cand.inst, highlightGroupId),
        });
      }
    }

    for (let i = 0; i < clusters.length; i++) {
      const cl = clusters[i];
      const hasSelected = cl.members.some((m) => m.id === selectedInstanceId || m.focused);
      const isHover = cl.key === hoveredKeyRef.current;
      const isGroupHighlighted = Boolean(highlightGroupId && cl.members.some((m) => m.groupId === highlightGroupId));
      const baseR = isGroupHighlighted ? 5.3 : Math.min(5.3, 3.7 + view.zoom * 0.45);
      cl.radius = isHover ? 7.0 : hasSelected ? 6.2 : cl.members.length > 1 ? baseR + 0.8 : baseR;
    }
    clustersRef.current = clusters;

    const showLabels = view.zoom >= 2.1 || clusters.length <= 26;
    ctx.textBaseline = 'middle';

    for (let i = 0; i < clusters.length; i++) {
      const cl = clusters[i];
      const p = cl.primary;
      const count = cl.members.length;
      const isSelected = cl.members.some((m) => m.id === selectedInstanceId || m.focused);
      const isHover = cl.key === hoveredKeyRef.current;
      const isGroupHighlighted = Boolean(highlightGroupId && cl.members.some((m) => m.groupId === highlightGroupId));
      const isDimmed = Boolean(highlightGroupId && !isGroupHighlighted && !isSelected && !isHover);
      const anyActive = cl.members.some((m) => m.state === 'running' || m.state === 'starting' || m.state === 'error');

      ctx.save();
      if (isDimmed) ctx.globalAlpha = 0.24;

      if (!isDimmed && (isSelected || isHover || isGroupHighlighted || anyActive)) {
        ctx.save();
        ctx.globalAlpha = isHover || isSelected ? 0.45 : isGroupHighlighted ? 0.36 : 0.26;
        ctx.fillStyle = isGroupHighlighted ? p.groupColor : cl.color;
        ctx.beginPath();
        ctx.arc(cl.sx, cl.sy, cl.radius + (isHover || isSelected ? 6.2 : 4.0), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      ctx.fillStyle = globePalette.stationRim;
      ctx.beginPath();
      ctx.arc(cl.sx, cl.sy, cl.radius + 1.4, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = cl.color;
      ctx.beginPath();
      ctx.arc(cl.sx, cl.sy, cl.radius, 0, Math.PI * 2);
      ctx.fill();

      if (count > 1) {
        // Subtle outer ring indicating co-located / multi-station cluster
        ctx.strokeStyle = globePalette.clusterBadgeBorder;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.arc(cl.sx, cl.sy, cl.radius + 2.4, 0, Math.PI * 2);
        ctx.stroke();
      } else if (isGroupHighlighted && !isSelected && !isHover) {
        ctx.strokeStyle = p.groupColor;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(cl.sx, cl.sy, cl.radius + 2.3, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (isSelected || isHover) {
        ctx.strokeStyle = globePalette.dotFocusRing;
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(cl.sx, cl.sy, cl.radius + (count > 1 ? 3.6 : 2.4), 0, Math.PI * 2);
        ctx.stroke();
      }

      if (!isDimmed && ((showLabels && cl.vz > 0.22) || isSelected || isHover || count > 1)) {
        ctx.font = `600 11.5px ${fontFamily}`;
        const tx = cl.sx + cl.radius + 6;
        ctx.strokeStyle = globePalette.stationTextHalo;
        ctx.lineWidth = 3.2;
        ctx.lineJoin = 'round';
        ctx.strokeText(p.station, tx, cl.sy);
        ctx.fillStyle = palette.text;
        ctx.fillText(p.station, tx, cl.sy);

        if (count > 1) {
          const nameW = ctx.measureText(p.station).width;
          const badgeText = `+${count - 1}`;
          ctx.font = `700 10.5px ${fontFamily}`;
          const bw = ctx.measureText(badgeText).width + 9;
          const bh = 15;
          const bx = tx + nameW + 5;
          const by = cl.sy - bh * 0.5;
          ctx.fillStyle = globePalette.clusterBadgeBg;
          ctx.strokeStyle = globePalette.clusterBadgeBorder;
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.roundRect(bx, by, bw, bh, 7.5);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = palette.primary;
          ctx.fillText(badgeText, bx + 4.5, cl.sy + 0.5);
        }
      }
      ctx.restore();
    }
  }, [active, geoInstances, highlightGroupId, selectedInstanceId, solar]);

  const drawGlobeRef = useRef(drawGlobe);
  drawGlobeRef.current = drawGlobe;
  const lastFocusTokenRef = useRef<number | null>(null);

  const scheduleDragDraw = useCallback(() => {
    if (dragRafRef.current) return;
    dragRafRef.current = requestAnimationFrame(() => {
      dragRafRef.current = 0;
      drawGlobeRef.current();
    });
  }, []);

  const scheduleInertia = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    const step = () => {
      const v = viewRef.current;
      if (!active || dragRef.current.active) return;
      if (Math.abs(v.vLon) <= 0.02 && Math.abs(v.vLat) <= 0.02) {
        return;
      }
      v.lon = ((((v.lon + v.vLon + 180) % 360) + 360) % 360) - 180;
      v.lat = Math.max(-82, Math.min(82, v.lat + v.vLat));
      v.vLon *= 0.91;
      v.vLat *= 0.91;
      drawGlobeRef.current();
      rafRef.current = requestAnimationFrame(step);
    };
    rafRef.current = requestAnimationFrame(step);
  }, [active]);

  useEffect(() => {
    if (!active) {
      cancelAnimationFrame(rafRef.current);
      cancelAnimationFrame(dragRafRef.current);
      cancelAnimationFrame(flyRafRef.current);
      return;
    }
    drawGlobe();
    const el = containerRef.current;
    const glEl = glCanvasRef.current;
    if (!el) return;
    const onContextLost = (ev: Event) => {
      ev.preventDefault();
      glStateRef.current = null;
      drawGlobeRef.current();
    };
    glEl?.addEventListener('webglcontextlost', onContextLost);
    const ro = new ResizeObserver(() => drawGlobeRef.current());
    ro.observe(el);
    return () => {
      glEl?.removeEventListener('webglcontextlost', onContextLost);
      ro.disconnect();
      cancelAnimationFrame(rafRef.current);
      cancelAnimationFrame(dragRafRef.current);
      if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
    };
  }, [active, drawGlobe]);

  useEffect(() => {
    if (!active || !focusTarget) return;
    if (lastFocusTokenRef.current === focusTarget.token) return;
    lastFocusTokenRef.current = focusTarget.token;
    cancelAnimationFrame(flyRafRef.current);
    cancelAnimationFrame(rafRef.current);
    const startLat = viewRef.current.lat;
    const startLon = viewRef.current.lon;
    const startZoom = viewRef.current.zoom;
    const targetLat = Math.max(-82, Math.min(82, focusTarget.lat));
    const targetLon = ((((focusTarget.lon + 180) % 360) + 360) % 360) - 180;
    const targetZoom = focusTarget.zoom ?? startZoom;
    let dLon = targetLon - startLon;
    if (dLon > 180) dLon -= 360;
    if (dLon < -180) dLon += 360;
    const t0 = performance.now();
    const duration = 400;
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / duration);
      const ease = 1 - Math.pow(1 - t, 3);
      viewRef.current.lat = startLat + (targetLat - startLat) * ease;
      viewRef.current.lon = ((((startLon + dLon * ease + 180) % 360) + 360) % 360) - 180;
      viewRef.current.zoom = startZoom + (targetZoom - startZoom) * ease;
      viewRef.current.vLat = 0;
      viewRef.current.vLon = 0;
      drawGlobeRef.current();
      if (t < 1) {
        flyRafRef.current = requestAnimationFrame(step);
      }
    };
    flyRafRef.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(flyRafRef.current);
  }, [active, focusTarget]);

  const pickCluster = (clientX: number, clientY: number): { cl: ProjectedCluster; x: number; y: number } | null => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let best: ProjectedCluster | null = null;
    let bestD2 = 15 * 15;
    for (const cl of clustersRef.current) {
      const dx = cl.sx - x;
      const dy = cl.sy - y;
      const d2 = dx * dx + dy * dy;
      if (d2 <= bestD2) {
        bestD2 = d2;
        best = cl;
      }
      // Also allow hitting the `+N` badge next to multi-station clusters
      if (cl.members.length > 1 && y >= cl.sy - 12 && y <= cl.sy + 12 && x >= cl.sx && x <= cl.sx + 92) {
        best = cl;
        break;
      }
    }
    return best ? { cl: best, x: best.sx, y: best.sy } : null;
  };

  const clearHoverSoon = () => {
    if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = setTimeout(() => {
      if (popoverEnteredRef.current) return;
      if (hoveredKeyRef.current) {
        hoveredKeyRef.current = null;
        setHoveredClusterKey(null);
        setHoverAnchor(null);
        drawGlobeRef.current();
      }
    }, 200);
  };

  const activeCluster = useMemo(() => {
    if (!hoveredClusterKey) return null;
    const hit = clustersRef.current.find((c) => c.key === hoveredClusterKey);
    if (!hit) return null;
    // Refresh member runtime snapshots from latest `instances` prop so live buttons reflect real-time state
    const map = new Map(instances.map((i) => [i.id, i]));
    const freshMembers = hit.members.map((m) => map.get(m.id) ?? m);
    return { ...hit, primary: freshMembers[0] ?? hit.primary, members: freshMembers };
  }, [hoveredClusterKey, instances]);

  const solarHover = useMemo(() => {
    const primary = activeCluster?.primary;
    if (!primary || primary.latitude == null || primary.longitude == null) return null;
    return formatLocalSolarTime(utcNow, primary.latitude, primary.longitude, solar);
  }, [activeCluster, solar, utcNow]);

  return (
    <div
      ref={containerRef}
      className="day-night-globe"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        if ((e.target as HTMLElement)?.closest?.('.globe-tooltip')) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        cancelAnimationFrame(flyRafRef.current);
        cancelAnimationFrame(rafRef.current);
        viewRef.current.vLat = 0;
        viewRef.current.vLon = 0;
        dragRef.current = {
          active: true,
          moved: false,
          lastX: e.clientX,
          lastY: e.clientY,
          startX: e.clientX,
          startY: e.clientY,
        };
      }}
      onPointerMove={(e) => {
        const d = dragRef.current;
        if (d.active) {
          const dx = e.clientX - d.lastX;
          const dy = e.clientY - d.lastY;
          d.lastX = e.clientX;
          d.lastY = e.clientY;
          if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) > 4) {
            d.moved = true;
          }
          const scale = 0.26 / viewRef.current.zoom;
          viewRef.current.lon = ((((viewRef.current.lon - dx * scale + 180) % 360) + 360) % 360) - 180;
          viewRef.current.lat = Math.max(-82, Math.min(82, viewRef.current.lat + dy * scale));
          viewRef.current.vLon = -dx * scale * 0.42;
          viewRef.current.vLat = dy * scale * 0.42;
          if (hoveredKeyRef.current) {
            hoveredKeyRef.current = null;
            setHoveredClusterKey(null);
            setHoverAnchor(null);
          }
          scheduleDragDraw();
          return;
        }
        if (popoverEnteredRef.current) return;
        const hit = pickCluster(e.clientX, e.clientY);
        if (hit) {
          if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
          if (hit.cl.key !== hoveredKeyRef.current) {
            hoveredKeyRef.current = hit.cl.key;
            setHoveredClusterKey(hit.cl.key);
            setHoverAnchor({ x: hit.x, y: hit.y });
            drawGlobeRef.current();
          }
        } else if (hoveredKeyRef.current) {
          clearHoverSoon();
        }
      }}
      onPointerUp={(e) => {
        const d = dragRef.current;
        if (!d.active) return;
        d.active = false;
        if (!d.moved) {
          const hit = pickCluster(e.clientX, e.clientY);
          if (hit) {
            if (hit.cl.members.length === 1) {
              onSelectInstance?.(hit.cl.primary);
            } else {
              hoveredKeyRef.current = hit.cl.key;
              setHoveredClusterKey(hit.cl.key);
              setHoverAnchor({ x: hit.x, y: hit.y });
              drawGlobeRef.current();
            }
          }
        } else {
          scheduleInertia();
        }
      }}
      onPointerLeave={() => {
        if (!dragRef.current.active && hoveredKeyRef.current) {
          clearHoverSoon();
        }
      }}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement)?.closest?.('.globe-tooltip')) return;
        const hit = pickCluster(e.clientX, e.clientY);
        if (hit && onOpenMonitor) {
          onOpenMonitor(hit.cl.primary);
          return;
        }
        viewRef.current = { lat: 26, lon: 108, zoom: 1.12, vLat: 0, vLon: 0 };
        drawGlobeRef.current();
      }}
      onWheel={(e) => {
        if ((e.target as HTMLElement)?.closest?.('.globe-tooltip')) return;
        e.preventDefault();
        cancelAnimationFrame(flyRafRef.current);
        const factor = e.deltaY < 0 ? 1.13 : 1 / 1.13;
        viewRef.current.zoom = Math.max(0.85, Math.min(8.5, viewRef.current.zoom * factor));
        scheduleDragDraw();
      }}
    >
      <canvas ref={glCanvasRef} />
      <canvas ref={overlayCanvasRef} className="globe-overlay-canvas" />

      {!hideBottomBadge && (
        <div className="globe-solar-badge">
          <span className="sun-dot" />
          <span title={seasonInfo.detail}>
            <strong>{seasonInfo.shortLabel}</strong> · 直射 {Math.abs(solar.declinationDeg).toFixed(1)}°
            {solar.declinationDeg >= 0 ? 'N' : 'S'}, {Math.abs(solar.subsolarLonDeg).toFixed(1)}°
            {solar.subsolarLonDeg >= 0 ? 'E' : 'W'}
          </span>
          <span className="globe-status-legend">
            <span>
              <i style={{ background: globePalette.dotFix }} />
              固定解
            </span>
            <span title="含码解 (CODE)、FLOAT 与 FLOFIX">
              <i style={{ background: globePalette.dotFloat }} />
              浮点解
            </span>
            <span title="刚启动/建连等待、无解 (NONE) 或单点解 (SPP)">
              <i style={{ background: globePalette.dotConnecting }} />
              警告
            </span>
            <span title="数据断流或引擎报错，无法解算">
              <i style={{ background: globePalette.dotError }} />
              断流异常
            </span>
            <span>
              <i style={{ background: globePalette.dotIdle }} />
              未开启
            </span>
          </span>
          <small>双击测站进入监控</small>
        </div>
      )}

      {activeCluster && hoverAnchor && (
        <div
          className={`globe-tooltip ${activeCluster.members.length > 1 ? 'interactive-cluster' : 'interactive-single'}`}
          style={{
            left: Math.min(
              (containerRef.current?.clientWidth ?? 960) - (activeCluster.members.length > 1 ? 372 : 320),
              Math.max(16, hoverAnchor.x + 16),
            ),
            top: Math.min(
              (containerRef.current?.clientHeight ?? 640) - (activeCluster.members.length > 1 ? 260 : 225),
              Math.max(72, hoverAnchor.y - 24),
            ),
          }}
          onPointerEnter={() => {
            popoverEnteredRef.current = true;
            if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
          }}
          onPointerLeave={() => {
            popoverEnteredRef.current = false;
            clearHoverSoon();
          }}
        >
          {activeCluster.members.length > 1 ? (
            <>
              <div className="globe-tooltip-head">
                <strong>共址 / 邻近测站聚合 ({activeCluster.members.length} 站)</strong>
                <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>点击单站独立操作</span>
              </div>
              <div className="globe-cluster-list">
                {activeCluster.members.map((inst) => {
                  const pill = stationPillMeta(inst);
                  const dotCol = stationDotColor(inst);
                  const isEnabled = inst.state !== 'idle';
                  const peersInStation = activeCluster.members.filter((m) => m.station === inst.station).length;
                  const showLabel =
                    peersInStation > 1 &&
                    inst.label &&
                    inst.label !== inst.station &&
                    inst.label !== `${inst.station} · ${inst.effectiveMode}`;
                  return (
                    <div
                      key={inst.id}
                      className={`globe-cluster-item ${inst.id === selectedInstanceId ? 'selected' : ''}`}
                      onClick={() => onSelectInstance?.(inst)}
                    >
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: dotCol,
                          flexShrink: 0,
                        }}
                      />
                      <div className="globe-cluster-item-info">
                        <strong>{inst.station}</strong>
                        <small>
                          {inst.groupName} · {showLabel ? inst.label : inst.effectiveMode}
                        </small>
                      </div>
                      <span className={`sol-pill sol-${pill.cls}`}>{pill.text}</span>
                      <div className="globe-cluster-actions" onClick={(ev) => ev.stopPropagation()}>
                        {onToggleInstance && (
                          <button
                            type="button"
                            className="globe-mini-btn"
                            title={isEnabled ? '停用此测站实例' : '启用此测站实例'}
                            onClick={() => onToggleInstance(inst, !isEnabled)}
                          >
                            {isEnabled ? '停' : '启'}
                          </button>
                        )}
                        {onConfigureInstance && (
                          <button
                            type="button"
                            className="globe-mini-btn"
                            title="修改此测站解算与流配置"
                            onClick={() => onConfigureInstance(inst)}
                          >
                            配置
                          </button>
                        )}
                        {onOpenMonitor && (
                          <button
                            type="button"
                            className="globe-mini-btn"
                            title="进入实时监控"
                            onClick={() => onOpenMonitor(inst)}
                          >
                            监控
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            (() => {
              const inst = activeCluster.primary;
              const pill = stationPillMeta(inst);
              return (
                <>
                  <div className="globe-tooltip-head">
                    <strong>{inst.station}</strong>
                    <span className={`sol-pill sol-${pill.cls}`}>{pill.text}</span>
                  </div>
                  <div className="globe-tooltip-sub">{inst.label}</div>
                  <div className="globe-tooltip-grid">
                    <span>分组：{inst.groupName}</span>
                    <span>模式：{inst.effectiveMode}</span>
                    <span>
                      位置：{inst.latitude?.toFixed(2)}°, {inst.longitude?.toFixed(2)}°
                    </span>
                    <span>区域：{[inst.continent, inst.country].filter(Boolean).join(' · ') || '自建测站'}</span>
                    {solarHover && <span className="span-2">地方太阳时：{solarHover.text}</span>}
                    {inst.epochs > 0 && (
                      <span className="span-2">
                        卫星：{inst.usedSats}/{inst.obsSats} 颗 · 固定 {inst.fixedSats} 颗
                        {inst.ratio != null ? ` · Ratio ${inst.ratio.toFixed(1)}` : ''}
                      </span>
                    )}
                  </div>
                  <div className="globe-tooltip-actions" onClick={(ev) => ev.stopPropagation()}>
                    {onToggleInstance && (
                      <button
                        type="button"
                        className="globe-mini-btn"
                        title={inst.state !== 'idle' ? '停用此测站实例' : '启用此测站实例'}
                        onClick={() => onToggleInstance(inst, inst.state === 'idle')}
                      >
                        {inst.state !== 'idle' ? '停' : '启'}
                      </button>
                    )}
                    {onConfigureInstance && (
                      <button
                        type="button"
                        className="globe-mini-btn"
                        title="修改此测站解算与流配置"
                        onClick={() => onConfigureInstance(inst)}
                      >
                        配置
                      </button>
                    )}
                    {onOpenMonitor && (
                      <button
                        type="button"
                        className="globe-mini-btn"
                        title="进入实时监控"
                        onClick={() => onOpenMonitor(inst)}
                      >
                        监控
                      </button>
                    )}
                    <small>双击测站亦可进入监控</small>
                  </div>
                </>
              );
            })()
          )}
        </div>
      )}
    </div>
  );
}
