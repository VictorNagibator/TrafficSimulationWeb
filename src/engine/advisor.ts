import { MAX_LANES, MAX_PHASE_SECONDS, MIN_PHASE_SECONDS } from './constants';
import type { Vec2 } from './math';
import type { ApproachStat } from './monitor';
import type { Simulation } from './simulation';

/** A change the advisor can make by itself. */
export type Fix =
  | { kind: 'signals'; node: number }
  | { kind: 'roundabout'; node: number }
  | { kind: 'adaptive'; node: number }
  | { kind: 'greens'; node: number; greens: number[] }
  | { kind: 'addLane'; road: number };

export type IssueKind = 'unbalancedPhases' | 'fixedSignal' | 'busyJunction' | 'leftTurns' | 'fullRoad' | 'blockedExit';

export interface Issue {
  kind: IssueKind;
  /** Where to look. */
  at: Vec2;
  node?: number;
  road?: number;
  /** Vehicles queuing because of it, smoothed. */
  queue: number;
  /** Seconds the first vehicle in the queue waits, smoothed. */
  wait: number;
  /** Phase numbers (1-based) or other figures for the message. */
  detail: Record<string, number | string>;
  fix: Fix | null;
}

/** Less than this much observation and the advisor stays quiet, seconds. */
export const MIN_OBSERVATION = 30;

/**
 * Looks at the smoothed statistics of every approach and road and lists the worst bottlenecks,
 * with a concrete change for each: rebalance a signal, make it adaptive, put signals or a
 * roundabout on a busy junction, or add a lane where queues stretch back from a left turn or a
 * road is simply full.
 */
export function findBottlenecks(sim: Simulation, limit = 8): Issue[] {
  const issues: Issue[] = [];
  if (sim.monitor.observed < MIN_OBSERVATION) return issues;
  const byNode = new Map<number, ApproachStat[]>();
  for (const st of sim.monitor.approaches.values()) {
    if (!byNode.has(st.node)) byNode.set(st.node, []);
    byNode.get(st.node)!.push(st);
  }

  for (const [nodeId, stats] of byNode) {
    const j = sim.geometry.junctions.get(nodeId);
    if (!j || j.deadEnd) continue;
    const queue = stats.reduce((a, s) => a + s.queue, 0);
    const wait = Math.max(...stats.map((s) => s.wait));
    if (queue < 2.5) continue;
    const at = j.position;
    const worst = stats.reduce((a, b) => (b.queue > a.queue ? b : a));

    // The queue is held by a full road behind the junction, not by the junction itself.
    if (worst.holds.room > 0.35) {
      const exits = sim.net.roadsAt(nodeId).filter((r) => r.id !== worst.road);
      const full = exits
        .map((r) => ({ r, occ: Math.max(...[0, 1].map((d) => sim.monitor.roads.get(`${r.id}:${d}`)?.occupancy ?? 0)) }))
        .sort((a, b) => b.occ - a.occ)[0];
      if (full && full.occ > 0.45) {
        issues.push({
          kind: 'blockedExit',
          at,
          node: nodeId,
          road: full.r.id,
          queue,
          wait,
          detail: { road: full.r.name || `#${full.r.id}` },
          fix: full.r.lanes < MAX_LANES ? { kind: 'addLane', road: full.r.id } : null,
        });
        continue;
      }
    }

    if (j.node.control === 'signals') {
      const phases = j.phases.length;
      const perPhase = Array.from({ length: phases }, (_, k) => stats.filter((s) => j.approaches.some((ap) => ap.road.id === s.road && ap.dir === s.dir && ap.phase === k)).reduce((a, s) => a + s.queue, 0));
      const max = Math.max(...perPhase);
      const min = Math.min(...perPhase);
      if (phases >= 2 && max > 3 && max > 2 * (min + 0.5) && j.node.offset === undefined) {
        // Share the cycle in proportion to the queues, within sensible limits.
        const cycleGreen = Array.from({ length: phases }, (_, k) => sim.signals.greenFor(sim.net, nodeId, k, sim.settings.defaultGreenSeconds)).reduce((a, b) => a + b, 0);
        const total = perPhase.reduce((a, b) => a + b + 0.5, 0);
        const greens = perPhase.map((q) => Math.round(Math.min(MAX_PHASE_SECONDS, Math.max(MIN_PHASE_SECONDS + 3, (cycleGreen * (q + 0.5)) / total))));
        const busiest = perPhase.indexOf(max);
        if (j.node.signalMode === 'adaptive') {
          issues.push({ kind: 'busyJunction', at, node: nodeId, queue, wait, detail: { control: 'adaptive' }, fix: null });
        } else {
          issues.push({ kind: 'unbalancedPhases', at, node: nodeId, queue, wait, detail: { phase: busiest + 1, green: greens[busiest] }, fix: { kind: 'greens', node: nodeId, greens } });
        }
        continue;
      }
      if (j.node.signalMode !== 'adaptive' && j.node.offset === undefined && queue > 5) {
        issues.push({ kind: 'fixedSignal', at, node: nodeId, queue, wait, detail: {}, fix: { kind: 'adaptive', node: nodeId } });
        continue;
      }
    }

    // Left turners waiting for a gap block everybody behind them on a single lane.
    if (worst.holds.yield > 0.35 && worst.queue > 3) {
      const road = sim.net.roads.get(worst.road);
      if (road && road.lanes < MAX_LANES) {
        issues.push({ kind: 'leftTurns', at, node: nodeId, road: road.id, queue, wait, detail: { road: road.name || `#${road.id}` }, fix: { kind: 'addLane', road: road.id } });
        continue;
      }
    }

    if (j.node.control === 'priority' && j.degree >= 3 && queue > 4) {
      // A single-lane roundabout suits junctions of single-lane streets; multi-lane roads would be
      // squeezed into its one circulating lane, so they get signals instead.
      const lanes = sim.net.roadsAt(nodeId).map((r) => r.lanes);
      const roundabout = j.degree <= 5 && Math.max(...lanes) <= 1;
      issues.push({
        kind: 'busyJunction',
        at,
        node: nodeId,
        queue,
        wait,
        detail: { control: roundabout ? 'roundabout' : 'signals' },
        fix: roundabout ? { kind: 'roundabout', node: nodeId } : { kind: 'signals', node: nodeId },
      });
      continue;
    }
    if (queue > 6) issues.push({ kind: 'busyJunction', at, node: nodeId, queue, wait, detail: { control: j.node.control }, fix: null });
  }

  // Roads full along their length, away from junction queues.
  const flagged = new Set(issues.map((i) => i.road));
  for (const st of sim.monitor.roads.values()) {
    if (st.occupancy < 0.6 || flagged.has(st.road)) continue;
    const g = sim.geometry.roads.get(st.road);
    if (!g || g.length < 40) continue;
    flagged.add(st.road);
    const lanes = (st.dir === 0 ? g.forward : g.backward).length;
    issues.push({
      kind: 'fullRoad',
      at: { x: (g.pA.x + g.pB.x) / 2, y: (g.pA.y + g.pB.y) / 2 },
      road: st.road,
      queue: st.occupancy * g.length * lanes / 7,
      wait: 0,
      detail: { road: g.road.name || `#${g.road.id}`, occupancy: Math.round(st.occupancy * 100) },
      fix: g.road.lanes < MAX_LANES ? { kind: 'addLane', road: st.road } : null,
    });
  }

  return issues.sort((a, b) => b.queue * (1 + b.wait / 30) - a.queue * (1 + a.wait / 30)).slice(0, limit);
}

/** Applies a fix to the network. Returns false when it no longer applies. */
export function applyFix(sim: Simulation, fix: Fix): boolean {
  const net = sim.net;
  switch (fix.kind) {
    case 'signals':
      if (!net.nodes.has(fix.node)) return false;
      net.setControl(fix.node, 'signals');
      return true;
    case 'roundabout':
      if (!net.nodes.has(fix.node) || net.degree(fix.node) < 3) return false;
      net.setControl(fix.node, 'roundabout');
      return true;
    case 'adaptive':
      if (net.nodes.get(fix.node)?.control !== 'signals') return false;
      net.setSignalMode(fix.node, 'adaptive');
      return true;
    case 'greens':
      if (net.nodes.get(fix.node)?.control !== 'signals') return false;
      fix.greens.forEach((g, k) => net.setPhaseGreen(fix.node, k, g));
      return true;
    case 'addLane': {
      const road = net.roads.get(fix.road);
      if (!road || road.lanes >= MAX_LANES) return false;
      net.updateRoad(fix.road, { lanes: road.lanes + 1 });
      return true;
    }
  }
}
