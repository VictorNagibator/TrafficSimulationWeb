import { LANE_WIDTH } from '../engine/constants';
import { lanePoint } from '../engine/geometry';
import { type Vec2, add, rightNormal, scale } from '../engine/math';
import type { BusLine, BusStop } from '../engine/network';
import type { Target } from '../engine/routing';
import type { Simulation } from '../engine/simulation';

export interface StopMarker {
  stop: BusStop;
  /** Where the sign stands, on the pavement. */
  x: number;
  y: number;
  heading: number;
  place: Target | null;
  /** Kerb point where buses stop. */
  kerb: Vec2 | null;
}

/** Where every bus stop is drawn. */
export function stopMarkers(sim: Simulation): StopMarker[] {
  sim.refreshStops();
  const out: StopMarker[] = [];
  for (const stop of sim.net.stops.values()) {
    const place = sim.stopPlaces.get(stop.id) ?? null;
    const lane = place ? sim.laneAt(place) : undefined;
    if (!place || !lane) {
      out.push({ stop, x: stop.x, y: stop.y, heading: stop.heading, place: null, kerb: null });
      continue;
    }
    const p = lanePoint(lane, place.s);
    const n = rightNormal(lane.heading);
    const pole = add(p, scale(n, LANE_WIDTH / 2 + 1.4));
    out.push({ stop, x: pole.x, y: pole.y, heading: lane.heading, place, kerb: add(p, scale(n, LANE_WIDTH * 0.15)) });
  }
  return out;
}

const routeCache = new Map<number, { key: string; legs: Vec2[][] }>();

/** The streets a bus line follows, leg by leg (an empty leg cannot be driven). */
export function lineRoute(sim: Simulation, line: BusLine): Vec2[][] {
  const key = `${sim.net.revision}:${sim.geometry.revision}:${Math.floor(sim.time / 10)}:${line.stops.join(',')}`;
  const cached = routeCache.get(line.id);
  if (cached?.key === key) return cached.legs;
  sim.refreshStops();
  const legs: Vec2[][] = [];
  for (let i = 0; i < line.stops.length; i++) {
    const a = sim.stopPlaces.get(line.stops[i]);
    const b = sim.stopPlaces.get(line.stops[(i + 1) % line.stops.length]);
    const la = a && sim.laneAt(a);
    const lb = b && sim.laneAt(b);
    if (!a || !b || !la || !lb) {
      legs.push([]);
      continue;
    }
    const pa = lanePoint(la, a.s);
    const pb = lanePoint(lb, b.s);
    if (a.roadId === b.roadId && a.dir === b.dir && b.s > a.s) {
      legs.push([pa, pb]);
      continue;
    }
    const groups = sim.router.path({ roadId: a.roadId, dir: a.dir }, b, sim.conditions);
    if (!groups.length) {
      legs.push([]);
      continue;
    }
    const pts: Vec2[] = [pa, la.end];
    groups.forEach((g, k) => {
      const lane = g[0];
      pts.push(lane.start);
      pts.push(k === groups.length - 1 ? pb : lane.end);
    });
    legs.push(pts);
  }
  routeCache.set(line.id, { key, legs });
  return legs;
}
