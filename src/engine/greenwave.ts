import { MAX_PHASE_SECONDS, kphToMps } from './constants';
import type { Geometry, Junction } from './geometry';
import { angleDiff } from './math';
import type { Network } from './network';
import { planOf } from './signals';

export interface GreenWaveResult {
  /** Signals given an offset. */
  coordinated: number;
  /** Common cycle length, seconds. */
  cycle: number;
}

/** Share of the speed limit platoons are assumed to drive at between signals. */
const PROGRESSION = 0.85;

/**
 * Coordinates fixed-time signals into green waves.
 *
 * Every fixed-time signal gets the same cycle length (greens are stretched proportionally), then
 * offsets are propagated outwards from the busiest signal along the streets that connect signals:
 * a signal opens the phase serving traffic from its neighbour when that neighbour's platoon,
 * released at the start of its own green, arrives.
 */
export function applyGreenWave(net: Network, geometry: Geometry, defaultGreen: number): GreenWaveResult {
  const signals = [...geometry.junctions.values()].filter((j) => j.node.control === 'signals' && j.node.signalMode !== 'adaptive' && j.phases.length > 0);
  if (signals.length < 2) return { coordinated: 0, cycle: 0 };

  // Common cycle.
  const cycle = Math.max(...signals.map((j) => planOf(j.node, j.phases.length, defaultGreen).cycle));
  for (const j of signals) {
    const plan = planOf(j.node, j.phases.length, defaultGreen);
    const extra = cycle - plan.cycle;
    const totalGreen = plan.greens.reduce((a, b) => a + b, 0);
    plan.greens.forEach((g, k) => {
      const stretched = Math.min(MAX_PHASE_SECONDS, g + (extra * g) / totalGreen);
      net.setPhaseGreen(j.node.id, k, Math.round(stretched * 10) / 10);
    });
    // Rounding may leave the cycle a fraction short: give it to the last phase.
    const after = planOf(j.node, j.phases.length, defaultGreen);
    const diff = cycle - after.cycle;
    if (Math.abs(diff) > 1e-6) net.setPhaseGreen(j.node.id, j.phases.length - 1, after.greens[j.phases.length - 1] + diff);
  }

  const byId = new Map(signals.map((j) => [j.node.id, j]));
  const links = new Map<number, { to: number; time: number; departPhase: number; arrivePhase: number }[]>();
  for (const j of signals) links.set(j.node.id, neighbours(net, j, byId));

  // Visit components from their best connected signal.
  const offsets = new Map<number, number>();
  const order = [...signals].sort((a, b) => links.get(b.node.id)!.length - links.get(a.node.id)!.length || a.node.id - b.node.id);
  for (const root of order) {
    if (offsets.has(root.node.id) || !links.get(root.node.id)!.length) continue;
    offsets.set(root.node.id, 0);
    const queue = [root.node.id];
    while (queue.length) {
      const u = queue.shift()!;
      const ju = byId.get(u)!;
      const pu = planOf(ju.node, ju.phases.length, defaultGreen);
      for (const l of links.get(u)!) {
        if (offsets.has(l.to)) continue;
        const jv = byId.get(l.to)!;
        const pv = planOf(jv.node, jv.phases.length, defaultGreen);
        // Platoon leaves u at the start of its phase and should meet the start of v's green, plus a
        // couple of seconds for the queue at v to start moving.
        const off = offsets.get(u)! + pu.starts[l.departPhase] + l.time - pv.starts[l.arrivePhase] - 2;
        offsets.set(l.to, ((off % cycle) + cycle) % cycle);
        queue.push(l.to);
      }
    }
  }
  for (const [id, off] of offsets) net.setOffset(id, off);
  return { coordinated: offsets.size, cycle };
}

/** Removes every green wave offset. */
export function clearGreenWave(net: Network): number {
  let n = 0;
  for (const node of net.nodes.values()) {
    if (node.offset !== undefined) {
      net.setOffset(node.id, undefined);
      n++;
    }
  }
  return n;
}

/**
 * Signals reachable from `j` along a street: through plain junctions where the street goes straight
 * on, up to 900 m away.
 */
function neighbours(net: Network, j: Junction, signals: Map<number, Junction>) {
  const out: { to: number; time: number; departPhase: number; arrivePhase: number }[] = [];
  for (const start of net.roadsAt(j.node.id)) {
    if (start.oneWay && start.a !== j.node.id) continue;
    // The phase at j serving traffic that leaves along this road: the approach heading the same way.
    const leaveAngle = net.roadAngleFrom(start, j.node.id);
    const depart = j.approaches.reduce<{ phase: number; d: number } | null>((best, ap) => {
      const d = Math.abs(angleDiff(ap.heading, leaveAngle));
      return !best || d < best.d ? { phase: ap.phase, d } : best;
    }, null);
    if (!depart || depart.d > Math.PI / 4) continue;
    let road = start;
    let at = j.node.id;
    let time = 0;
    let travelled = 0;
    for (let guard = 0; guard < 30; guard++) {
      const next = net.other(road, at);
      const len = net.roadLength(road);
      time += len / Math.max(kphToMps(road.speedLimit) * PROGRESSION, 3);
      travelled += len;
      if (travelled > 900) break;
      const jn = signals.get(next);
      if (jn) {
        const heading = net.roadAngleFrom(road, at);
        const arrive = jn.approaches.find((ap) => ap.road.id === road.id && Math.abs(angleDiff(ap.heading, heading)) < 0.3);
        if (arrive) out.push({ to: next, time, departPhase: depart.phase, arrivePhase: arrive.phase });
        break;
      }
      // Continue straight on through an ordinary junction.
      const heading = net.roadAngleFrom(road, at);
      const cont = net
        .roadsAt(next)
        .filter((r) => r.id !== road.id && !(r.oneWay && r.a !== next))
        .map((r) => ({ r, d: Math.abs(angleDiff(heading, net.roadAngleFrom(r, next))) }))
        .sort((x, y) => x.d - y.d)[0];
      if (!cont || cont.d > Math.PI / 6) break;
      at = next;
      road = cont.r;
      // Delay at an unsignalised junction on the way.
      if (net.degree(at) >= 3) time += 1.5;
    }
  }
  return out;
}
