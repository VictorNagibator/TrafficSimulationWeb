import type { Dir, Lane } from '../src/engine/geometry';
import type { Vec2 } from '../src/engine/math';
import type { RoadProps } from '../src/engine/network';
import { drawLine } from '../src/engine/presets';
import { defaultSettings } from '../src/engine/settings';
import { Simulation } from '../src/engine/simulation';
import type { Vehicle } from '../src/engine/vehicle';

/** A simulation with incidents, rain and wear switched off, so tests are about driving only. */
export function quietSim(seed = 1): Simulation {
  const settings = {
    ...defaultSettings(),
    accidentPercentPerMinute: 0,
    breakdownPercentPerMinute: 0,
    weatherMode: 'clear' as const,
    roadWear: false,
    dayNightCycle: false,
    pedestrians: 0,
    emergencyServices: false,
  };
  return new Simulation(seed, settings);
}

export function line(sim: Simulation, a: Vec2, b: Vec2, props: Partial<RoadProps> = {}): void {
  if (!drawLine(sim.net, a, b, props)) throw new Error(`could not draw ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
}

/** A four-way crossing at the origin with arms of `arm` metres. */
export function crossing(sim: Simulation, arm = 120, props: Partial<RoadProps> = {}): number {
  line(sim, { x: -arm, y: 0 }, { x: arm, y: 0 }, props);
  line(sim, { x: 0, y: -arm }, { x: 0, y: arm }, props);
  sim.syncGeometry();
  return sim.net.findNodeNear({ x: 0, y: 0 }, 0.1)!.id;
}

export function laneOf(sim: Simulation, from: Vec2, to: Vec2, index = 0): Lane {
  sim.syncGeometry();
  const a = sim.net.findNodeNear(from, 0.5)!;
  const b = sim.net.findNodeNear(to, 0.5)!;
  const road = sim.net.roadBetween(a.id, b.id)!;
  const g = sim.geometry.roads.get(road.id)!;
  const dir: Dir = road.a === a.id ? 0 : 1;
  return (dir === 0 ? g.forward : g.backward)[index];
}

export function run(sim: Simulation, seconds: number, each?: () => void): void {
  const steps = Math.round(seconds * 20);
  for (let i = 0; i < steps; i++) {
    sim.step();
    each?.();
  }
}

/** Asserts that no two vehicles on the same lane or connector overlap. */
export function overlaps(sim: Simulation): number {
  let count = 0;
  // An ambulance on a call drives past vehicles that pulled over to the kerb: that is not a crash.
  const passing = (a: Vehicle, b: Vehicle) => (a.siren && b.yielding) || (b.siren && a.yielding);
  const check = (list: Vehicle[]) => {
    for (let i = 1; i < list.length; i++) {
      if (passing(list[i], list[i - 1])) continue;
      if (list[i].s - list[i - 1].s < (list[i].length + list[i - 1].length) / 2 - 0.2) count++;
    }
  };
  for (const l of sim.geometry.lanes) check(l.vehicles);
  for (const c of sim.geometry.connectors) check(c.vehicles);
  return count;
}
