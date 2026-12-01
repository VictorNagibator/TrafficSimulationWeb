import { type Junction, type RoadEnd, ZEBRA_SETBACK } from './geometry';
import { type Vec2, add, fromAngle, rightNormal, scale } from './math';
import { Random } from './random';
import type { Simulation } from './simulation';

export type PedestrianPhase = 'arrive' | 'wait' | 'cross' | 'leave';

export interface Pedestrian {
  id: number;
  node: number;
  /** Road whose zebra crossing the pedestrian uses. */
  road: number;
  /** Side of the road the pedestrian starts from: -1 left, 1 right (seen from the junction). */
  side: -1 | 1;
  phase: PedestrianPhase;
  /** Distance walked in the current phase, metres. */
  t: number;
  speed: number;
  waited: number;
  color: string;
  x: number;
  y: number;
  px: number;
  py: number;
  heading: number;
}

/** Walk along the pavement before and after crossing, metres. */
const PAVEMENT_WALK = 9;
/** A pedestrian who has waited this long gets priority over approaching vehicles, seconds. */
export const PRIORITY_WAIT = 6;
const MAX_PEDESTRIANS = 260;
const CLOTHES = ['#d64541', '#2f80c9', '#3a9d5d', '#e8a33d', '#6c4f9c', '#2b2f36', '#f5f5f2', '#b0705a', '#00a3bf', '#d6409f'];

interface Crossing {
  centre: Vec2;
  /** Unit vector from the junction along the road. */
  along: Vec2;
  /** Unit vector across the road (to the right seen from the junction). */
  across: Vec2;
  /** Half the length of the zebra, kerb to kerb plus a step onto the pavement. */
  half: number;
}

/** Where the zebra crossing of a road end lies. */
export function crossingOf(j: Junction, end: RoadEnd): Crossing {
  const along = fromAngle(end.angle);
  return {
    centre: add(j.position, scale(along, end.setback - ZEBRA_SETBACK)),
    along,
    across: rightNormal(end.angle),
    half: end.halfWidth + 1.1,
  };
}

/**
 * Pedestrians walking up to a junction, crossing one of its roads on the zebra and walking away.
 *
 * Vehicles must not enter or leave the junction through a zebra while someone is on it, nor when a
 * pedestrian has been waiting for a while (drivers let them go). Pedestrians step out when the way
 * is clear: at signals while their road has red, elsewhere in a gap in the traffic.
 */
export class Pedestrians {
  readonly list: Pedestrian[] = [];
  private nextId = 1;
  private readonly rng: Random;

  constructor(seed: number) {
    this.rng = new Random(seed);
  }

  clear(): void {
    this.list.length = 0;
  }

  /**
   * Roads at a junction whose zebra must be kept clear of vehicles right now. At signals only
   * pedestrians already on the crossing count: the others wait for their light.
   */
  blockedRoads(nodeId: number, signals = false): Set<number> | null {
    let out: Set<number> | null = null;
    for (const p of this.list) {
      if (p.node !== nodeId) continue;
      if (p.phase === 'cross' || (!signals && p.phase === 'wait' && p.waited >= PRIORITY_WAIT)) (out ??= new Set()).add(p.road);
    }
    return out;
  }

  /** Signalised junctions where pedestrians have been waiting a while (a push-button call). */
  calls(): Set<number> {
    const out = new Set<number>();
    for (const p of this.list) if (p.phase === 'wait' && p.waited >= PRIORITY_WAIT) out.add(p.node);
    return out;
  }

  step(sim: Simulation, dt: number): void {
    const density = sim.settings.pedestrians;
    if (density <= 0 && !this.list.length) return;
    const g = sim.geometry;
    // Fewer people around at night.
    const hour = sim.timeOfDay;
    const daytime = hour > 7 && hour < 21 ? 1 : hour > 5.5 && hour < 23 ? 0.5 : 0.12;
    if (density > 0 && this.list.length < MAX_PEDESTRIANS) {
      for (const j of g.junctions.values()) {
        if (!j.crossings || j.deadEnd) continue;
        if (!this.rng.chance(density * daytime * 0.022 * j.ends.length * dt)) continue;
        const end = this.rng.pick(j.ends);
        this.list.push({
          id: this.nextId++,
          node: j.node.id,
          road: end.road.id,
          side: this.rng.chance(0.5) ? 1 : -1,
          phase: 'arrive',
          t: 0,
          speed: 1.1 + this.rng.next() * 0.5,
          waited: 0,
          color: this.rng.pick(CLOTHES),
          x: 0,
          y: 0,
          px: 0,
          py: 0,
          heading: 0,
        });
      }
    }

    const keep: Pedestrian[] = [];
    for (const p of this.list) {
      const j = g.junctions.get(p.node);
      const end = j?.ends.find((e) => e.road.id === p.road);
      if (!j || !end || !j.crossings) continue;
      const c = crossingOf(j, end);
      p.px = p.x;
      p.py = p.y;
      if (p.phase === 'arrive') {
        p.t += p.speed * dt;
        if (p.t >= PAVEMENT_WALK) {
          p.phase = 'wait';
          p.t = 0;
        }
      } else if (p.phase === 'wait') {
        p.waited += dt;
        if (this.mayCross(sim, j, p, c)) {
          p.phase = 'cross';
          p.t = 0;
        }
      } else if (p.phase === 'cross') {
        p.t += p.speed * 1.15 * dt;
        if (p.t >= c.half * 2) {
          p.phase = 'leave';
          p.t = 0;
        }
      } else {
        p.t += p.speed * dt;
        if (p.t >= PAVEMENT_WALK) continue;
      }
      this.place(p, c);
      keep.push(p);
    }
    this.list.length = 0;
    this.list.push(...keep);
  }

  private place(p: Pedestrian, c: Crossing): void {
    const kerb = (side: number) => add(c.centre, scale(c.across, side * c.half));
    let pos: Vec2;
    let dir: Vec2;
    if (p.phase === 'arrive') {
      pos = add(kerb(p.side), scale(c.along, PAVEMENT_WALK - p.t));
      dir = scale(c.along, -1);
    } else if (p.phase === 'wait') {
      pos = kerb(p.side);
      dir = scale(c.across, -p.side);
    } else if (p.phase === 'cross') {
      pos = add(kerb(p.side), scale(c.across, -p.side * p.t));
      dir = scale(c.across, -p.side);
    } else {
      pos = add(kerb(-p.side), scale(c.along, p.t));
      dir = c.along;
    }
    const first = p.x === 0 && p.y === 0;
    p.x = pos.x;
    p.y = pos.y;
    if (first) {
      p.px = p.x;
      p.py = p.y;
    }
    p.heading = Math.atan2(dir.y, dir.x);
  }

  private mayCross(sim: Simulation, j: Junction, p: Pedestrian, c: Crossing): boolean {
    const road = p.road;
    // Never step out in front of a vehicle using this zebra.
    for (const con of j.connectors) {
      if ((con.from.road.id === road || con.to.road.id === road) && con.vehicles.length) return false;
    }
    const geom = sim.geometry.roads.get(road);
    if (!geom) return false;
    const arriving = [...geom.forward, ...geom.backward].filter((l) => l.to === j.node.id);
    const leaving = [...geom.forward, ...geom.backward].filter((l) => l.from === j.node.id);
    for (const l of leaving) {
      const v = l.vehicles[0];
      if (v && v.s - v.length / 2 < 1) return false;
    }
    // Vehicles from other roads already allowed through and too close to stop, heading this way.
    for (const ap of j.approaches) {
      for (const l of ap.lanes) {
        const v = l.vehicles[l.vehicles.length - 1];
        if (!v?.permit || !v.next || (v.next.to.road.id !== road && v.next.from.road.id !== road)) continue;
        const toLine = l.length - v.s - v.length / 2;
        if (toLine < (v.v * v.v) / (2 * 4.5) + 3) return false;
      }
    }
    const crossTime = (c.half * 2) / (p.speed * 1.15);
    if (j.node.control === 'signals') {
      const ap = j.approaches.find((a) => a.road.id === road);
      const st = sim.signals.state(j.node.id);
      if (ap && st) {
        if (sim.signals.colorFor(ap) !== 'red') return false;
        // Do not start when this road is about to get green.
        if (st.stage !== 'green' && j.phases.length > 1 && (st.phase + 1) % j.phases.length === ap.phase) return false;
        if (st.stage === 'green' && j.node.signalMode !== 'adaptive' && sim.signals.remaining(sim.net, j.node.id, sim.settings.defaultGreenSeconds) < crossTime * 0.6) return false;
      }
    }
    const patient = p.waited >= PRIORITY_WAIT;
    for (const l of arriving) {
      for (let i = l.vehicles.length - 1; i >= 0; i--) {
        const v = l.vehicles[i];
        const toLine = l.length - v.s - v.length / 2;
        if (toLine > 45) break;
        // Vehicles that are allowed through and too close to stop keep going.
        const stopping = (v.v * v.v) / (2 * 4.5);
        if (v.permit && toLine < stopping + 2) return false;
        if (!patient && v.v > 1 && toLine / v.v < 3.5) return false;
      }
    }
    return true;
  }
}
