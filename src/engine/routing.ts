import { kphToMps } from './constants';
import type { Connector, Dir, Geometry, Lane } from './geometry';

/** A place on the network a vehicle wants to reach: a road, a direction of travel and a distance along it. */
export interface Target {
  roadId: number;
  dir: Dir;
  /** Distance along the lane where the front of the vehicle should end up. */
  s: number;
  /** Lane index the vehicle must be in (bus stops and incidents); undefined for any lane. */
  lane?: number;
  /** Whether the vehicle has to come to a stop there (otherwise it just passes the spot). */
  stop: boolean;
  /** World position and heading, used to find the spot again after the network is edited. */
  x: number;
  y: number;
  heading: number;
}

export const dirKey = (roadId: number, dir: Dir): string => `${roadId}:${dir}`;

interface Edge {
  /** Index of the other road-direction. */
  node: number;
  /** Time spent crossing the junction, seconds. */
  time: number;
}

interface Tree {
  /** Expected time from the end of each road-direction to the destination. */
  cost: Float64Array;
  /** Road-direction to continue on, or -1. */
  next: Int32Array;
  at: number;
}

/** How busy a road-direction is (0..1) and other live conditions, supplied by the simulation. */
export interface RouteConditions {
  time: number;
  congestion(roadId: number, dir: Dir): number;
  speedFactor(roadId: number): number;
}

/** How long a computed tree stays valid before congestion is taken into account again, seconds. */
const REFRESH = 20;

/**
 * Shortest-time routing over road-directions.
 *
 * Every direction of every road is a graph node; the movements through junctions are its edges.
 * For a destination the router runs Dijkstra backwards once and keeps, for every road-direction,
 * the next one to take. Trees are cached per destination and refreshed every few seconds, so
 * drivers follow congestion without every vehicle running a search at every junction.
 */
export class Router {
  private revision = -1;
  private index = new Map<string, number>();
  private keys: { roadId: number; dir: Dir; lanes: Lane[] }[] = [];
  private succ: Edge[][] = [];
  private pred: Edge[][] = [];
  private trees = new Map<number, Tree>();

  sync(geometry: Geometry): void {
    if (geometry.revision === this.revision && this.keys.length) return;
    this.revision = geometry.revision;
    this.index.clear();
    this.keys = [];
    this.trees.clear();
    for (const g of geometry.roads.values()) {
      for (const [dir, lanes] of [
        [0, g.forward],
        [1, g.backward],
      ] as const) {
        if (!lanes.length) continue;
        this.index.set(dirKey(g.road.id, dir), this.keys.length);
        this.keys.push({ roadId: g.road.id, dir, lanes });
      }
    }
    this.succ = this.keys.map(() => []);
    this.pred = this.keys.map(() => []);
    for (let i = 0; i < this.keys.length; i++) {
      const best = new Map<number, number>();
      for (const lane of this.keys[i].lanes) {
        for (const c of lane.out) {
          const j = this.index.get(dirKey(c.to.road.id, c.to.dir));
          if (j === undefined) continue;
          const t = turnTime(c, geometry);
          if (!best.has(j) || t < best.get(j)!) best.set(j, t);
        }
      }
      for (const [j, time] of best) {
        this.succ[i].push({ node: j, time });
        this.pred[j].push({ node: i, time });
      }
    }
  }

  has(roadId: number, dir: Dir): boolean {
    return this.index.has(dirKey(roadId, dir));
  }

  /** Time to drive the length of a road-direction under the current conditions. */
  private laneTime(i: number, cond: RouteConditions): number {
    const { roadId, dir, lanes } = this.keys[i];
    const road = lanes[0].road;
    const free = Math.max(kphToMps(road.speedLimit) * cond.speedFactor(roadId), 1);
    const busy = cond.congestion(roadId, dir);
    // Occupancy close to 1 means a standing queue: travel time grows steeply.
    return lanes[0].length / free / Math.max(0.08, 1 - 0.9 * busy * busy);
  }

  private tree(dest: number, cond: RouteConditions): Tree {
    const cached = this.trees.get(dest);
    if (cached && cond.time - cached.at < REFRESH) return cached;
    const n = this.keys.length;
    const cost = new Float64Array(n).fill(Infinity);
    const next = new Int32Array(n).fill(-1);
    const laneTimes = new Float64Array(n).fill(-1);
    const lt = (i: number) => (laneTimes[i] >= 0 ? laneTimes[i] : (laneTimes[i] = this.laneTime(i, cond)));
    cost[dest] = 0;
    const heap = new MinHeap();
    heap.push(dest, 0);
    while (heap.size) {
      const [y, d] = heap.pop();
      if (d > cost[y]) continue;
      const through = y === dest ? 0 : lt(y);
      for (const e of this.pred[y]) {
        const c = d + through + e.time;
        if (c < cost[e.node]) {
          cost[e.node] = c;
          next[e.node] = y;
          heap.push(e.node, c);
        }
      }
    }
    const tree = { cost, next, at: cond.time };
    this.trees.set(dest, tree);
    return tree;
  }

  /**
   * The road-direction to take at the end of `from` on the way to `target`, or null when the
   * target cannot be reached. `passed` means the vehicle is already on the target road-direction
   * but beyond the spot, so it has to drive a loop and come back.
   */
  nextExit(from: { roadId: number; dir: Dir }, target: { roadId: number; dir: Dir }, cond: RouteConditions, passed = false): { roadId: number; dir: Dir } | null {
    const i = this.index.get(dirKey(from.roadId, from.dir));
    const dest = this.index.get(dirKey(target.roadId, target.dir));
    if (i === undefined || dest === undefined) return null;
    const tree = this.tree(dest, cond);
    let j = tree.next[i];
    if (i === dest && !passed) return null;
    if (i === dest) {
      // Drive around the block: the successor with the cheapest way back.
      let best = Infinity;
      j = -1;
      for (const e of this.succ[i]) {
        const c = e.time + (e.node === dest ? 0 : this.laneTime(e.node, cond)) + tree.cost[e.node];
        if (c < best) {
          best = c;
          j = e.node;
        }
      }
    }
    if (j < 0) return null;
    return { roadId: this.keys[j].roadId, dir: this.keys[j].dir };
  }

  /** Expected travel time from the end of `from` to the target, or Infinity. */
  timeTo(from: { roadId: number; dir: Dir }, target: { roadId: number; dir: Dir }, cond: RouteConditions): number {
    const i = this.index.get(dirKey(from.roadId, from.dir));
    const dest = this.index.get(dirKey(target.roadId, target.dir));
    if (i === undefined || dest === undefined) return Infinity;
    return this.tree(dest, cond).cost[i];
  }

  /** The road-directions on the way from `from` to the target (for drawing routes). */
  path(from: { roadId: number; dir: Dir }, target: { roadId: number; dir: Dir }, cond: RouteConditions, limit = 60): Lane[][] {
    const out: Lane[][] = [];
    let i = this.index.get(dirKey(from.roadId, from.dir));
    const dest = this.index.get(dirKey(target.roadId, target.dir));
    if (i === undefined || dest === undefined) return out;
    const tree = this.tree(dest, cond);
    for (let k = 0; k < limit && i !== dest; k++) {
      const j: number = tree.next[i];
      if (j < 0) break;
      out.push(this.keys[j].lanes);
      i = j;
    }
    return out;
  }

  /** Every road-direction with its lanes (for picking trip ends). */
  get directions(): readonly { roadId: number; dir: Dir; lanes: Lane[] }[] {
    return this.keys;
  }
}

function turnTime(c: Connector, geometry: Geometry): number {
  const j = geometry.junctions.get(c.node);
  let t = c.length / Math.max(c.speed, 2);
  if (c.turn === 'U') t += 12;
  else if (c.turn === 'L') t += 2.5;
  if (j?.node.control === 'signals') t += 7;
  else if (j?.node.control === 'roundabout') t += 2;
  else if (j && j.degree >= 3) t += 2;
  return t;
}

class MinHeap {
  private items: number[] = [];
  private keys: number[] = [];

  get size(): number {
    return this.items.length;
  }

  push(item: number, key: number): void {
    const a = this.items;
    const k = this.keys;
    a.push(item);
    k.push(key);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= k[i]) break;
      [a[p], a[i]] = [a[i], a[p]];
      [k[p], k[i]] = [k[i], k[p]];
      i = p;
    }
  }

  pop(): [number, number] {
    const a = this.items;
    const k = this.keys;
    const top: [number, number] = [a[0], k[0]];
    const lastA = a.pop()!;
    const lastK = k.pop()!;
    if (a.length) {
      a[0] = lastA;
      k[0] = lastK;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && k[l] < k[m]) m = l;
        if (r < a.length && k[r] < k[m]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        [k[m], k[i]] = [k[i], k[m]];
        i = m;
      }
    }
    return top;
  }
}
