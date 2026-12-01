import type { Dir, Geometry, Lane } from './geometry';
import { hash01 } from './random';

/** What the buildings along a road are mostly used for. */
export type Zone = 'homes' | 'work' | 'shops';

export interface ZoneMix {
  homes: number;
  work: number;
  shops: number;
}

/** Why a trip is made; decides where it starts and ends. */
export type Purpose = 'toWork' | 'toHome' | 'errand';

const gauss = (x: number, mu: number, sigma: number) => Math.exp(-((x - mu) * (x - mu)) / (2 * sigma * sigma));

/**
 * How much traffic there is at a given hour, relative to the busiest hour, split by purpose.
 * Morning: from homes to work; evening: back home; during the day: errands to the shops; at night
 * the streets are nearly empty.
 */
export function demandProfile(hour: number): Record<Purpose, number> & { total: number } {
  const h = ((hour % 24) + 24) % 24;
  const toWork = 0.85 * gauss(h, 8, 1.1) + 0.05;
  const toHome = 0.8 * gauss(h, 17.6, 1.4) + 0.05;
  const errand = 0.42 * gauss(h, 13.5, 3.2) + 0.03;
  const total = Math.min(1, toWork + toHome + errand);
  return { toWork, toHome, errand, total };
}

/**
 * Land use of every road, derived from the shape of the city: the centre holds offices, a ring of
 * shops surrounds it and homes fill the outskirts, with some noise so every district is mixed.
 */
export function zoneMix(geometry: Geometry): Map<number, ZoneMix> {
  const mids: { id: number; x: number; y: number; len: number }[] = [];
  let cx = 0;
  let cy = 0;
  let total = 0;
  for (const g of geometry.roads.values()) {
    const x = (g.pA.x + g.pB.x) / 2;
    const y = (g.pA.y + g.pB.y) / 2;
    mids.push({ id: g.road.id, x, y, len: g.length });
    cx += x * g.length;
    cy += y * g.length;
    total += g.length;
  }
  const out = new Map<number, ZoneMix>();
  if (!total) return out;
  cx /= total;
  cy /= total;
  const radii = mids.map((m) => Math.hypot(m.x - cx, m.y - cy)).sort((a, b) => a - b);
  const r85 = Math.max(radii[Math.floor(radii.length * 0.85)] ?? 1, 60);
  for (const m of mids) {
    const r = Math.min(1.3, Math.hypot(m.x - cx, m.y - cy) / r85);
    const noise = hash01(m.id * 977);
    const noise2 = hash01(m.id * 433 + 7);
    const work = Math.max(0.05, gauss(r, 0, 0.42) * (0.6 + 0.8 * noise));
    const shops = Math.max(0.05, gauss(r, 0.55, 0.3) * (0.6 + 0.8 * noise2));
    const homes = Math.max(0.05, (0.15 + r) * (0.7 + 0.6 * (1 - noise)));
    const sum = work + shops + homes;
    out.set(m.id, { homes: homes / sum, work: work / sum, shops: shops / sum });
  }
  return out;
}

/** The dominant zone, for drawing. */
export function dominantZone(mix: ZoneMix): Zone {
  if (mix.work >= mix.homes && mix.work >= mix.shops) return 'work';
  if (mix.shops >= mix.homes) return 'shops';
  return 'homes';
}

export interface TripEnd {
  lanes: Lane[];
  roadId: number;
  dir: Dir;
}

/** Weight of a road-direction as the start or end of a trip of the given kind. */
export function endWeight(mix: ZoneMix | undefined, length: number, role: 'origin' | 'destination', purpose: Purpose): number {
  if (!mix || length < 24) return 0;
  let k: number;
  if (purpose === 'toWork') k = role === 'origin' ? mix.homes : mix.work;
  else if (purpose === 'toHome') k = role === 'origin' ? mix.work + 0.4 * mix.shops : mix.homes;
  else k = role === 'origin' ? mix.homes + 0.5 * mix.work : mix.shops;
  return k * k * length;
}
