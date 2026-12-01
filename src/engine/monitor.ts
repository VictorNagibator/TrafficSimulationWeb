import type { Dir } from './geometry';
import type { Simulation } from './simulation';
import type { HoldReason } from './vehicle';

export type HoldKind = Exclude<HoldReason, null>;

export interface ApproachStat {
  node: number;
  road: number;
  dir: Dir;
  /** Smoothed number of vehicles queuing (slower than walking pace) within 80 m of the stop line. */
  queue: number;
  /** Smoothed waiting time of the vehicle at the stop line, seconds. */
  wait: number;
  /** Smoothed share of time the front vehicle is held for each reason. */
  holds: Record<HoldKind, number>;
}

export interface RoadStat {
  road: number;
  dir: Dir;
  /** Smoothed occupancy, 0..1. */
  occupancy: number;
}

/** Time constant of the smoothing, seconds: about the last couple of minutes count. */
const WINDOW = 90;
const emptyHolds = (): Record<HoldKind, number> => ({ signal: 0, yield: 0, conflict: 0, room: 0, pedestrian: 0, circulating: 0 });

/**
 * Keeps smoothed statistics of every approach and road, the raw material for finding bottlenecks.
 * Entries are keyed by junction, road and direction, so they survive unrelated edits.
 */
export class TrafficMonitor {
  readonly approaches = new Map<string, ApproachStat>();
  readonly roads = new Map<string, RoadStat>();
  /** Simulated seconds of data collected since the last reset. */
  observed = 0;

  clear(): void {
    this.approaches.clear();
    this.roads.clear();
    this.observed = 0;
  }

  sample(sim: Simulation, dt: number): void {
    const k = Math.min(1, dt / Math.min(WINDOW, Math.max(10, this.observed + dt)));
    this.observed += dt;
    const seenA = new Set<string>();
    for (const j of sim.geometry.junctions.values()) {
      for (const ap of j.approaches) {
        const key = `${j.node.id}:${ap.road.id}:${ap.dir}`;
        seenA.add(key);
        let st = this.approaches.get(key);
        if (!st) {
          st = { node: j.node.id, road: ap.road.id, dir: ap.dir, queue: 0, wait: 0, holds: emptyHolds() };
          this.approaches.set(key, st);
        }
        let queue = 0;
        let wait = 0;
        let hold: HoldReason = null;
        for (const lane of ap.lanes) {
          for (let i = lane.vehicles.length - 1; i >= 0; i--) {
            const v = lane.vehicles[i];
            if (lane.length - v.s > 80) break;
            if (v.v < 1.5 && !v.disabled) queue++;
          }
          const front = lane.vehicles[lane.vehicles.length - 1];
          if (front && lane.length - front.s < 12 && front.v < 1) {
            wait = Math.max(wait, front.waiting);
            if (front.hold && (!hold || front.waiting > 0)) hold = front.hold;
          }
        }
        st.queue += (queue - st.queue) * k;
        st.wait += (wait - st.wait) * k;
        for (const reason of Object.keys(st.holds) as HoldKind[]) st.holds[reason] += ((hold === reason ? 1 : 0) - st.holds[reason]) * k;
      }
    }
    for (const key of [...this.approaches.keys()]) if (!seenA.has(key)) this.approaches.delete(key);

    const seenR = new Set<string>();
    for (const g of sim.geometry.roads.values()) {
      for (const dir of (g.road.oneWay ? [0] : [0, 1]) as Dir[]) {
        const key = `${g.road.id}:${dir}`;
        seenR.add(key);
        let st = this.roads.get(key);
        if (!st) {
          st = { road: g.road.id, dir, occupancy: 0 };
          this.roads.set(key, st);
        }
        st.occupancy += (sim.congestion(g.road.id, dir) - st.occupancy) * k;
      }
    }
    for (const key of [...this.roads.keys()]) if (!seenR.has(key)) this.roads.delete(key);
  }
}
