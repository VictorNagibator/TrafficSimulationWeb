import type { BenchmarkResult } from './benchmark';
import { projectOnSegment } from './math';
import type { Network, NetworkJSON } from './network';
import { drawLine } from './presets';
import type { CitySettings } from './settings';

export type ChallengeId = 'crossroads' | 'bridge' | 'downtown';
export type Metric = 'averageSpeed' | 'throughput' | 'stopped';

export interface Challenge {
  id: ChallengeId;
  /** Money available for changes, in thousands. */
  budget: number;
  /** Simulated minutes the city is tested for. */
  minutes: number;
  metric: Metric;
  settings: Partial<CitySettings>;
  vehicles: number;
  timeOfDay: number;
  seed: number;
  build(net: Network): void;
}

const fixed: Partial<CitySettings> = {
  weatherMode: 'clear',
  dayNightCycle: false,
  roadWear: false,
  accidentPercentPerMinute: 0,
  breakdownPercentPerMinute: 0,
  emergencyServices: false,
};

export const CHALLENGES: Challenge[] = [
  {
    id: 'crossroads',
    budget: 1000,
    minutes: 4,
    metric: 'throughput',
    settings: { ...fixed, trafficMode: 'wander', pedestrians: 0.3 },
    vehicles: 150,
    timeOfDay: 12,
    seed: 101,
    build(net) {
      drawLine(net, { x: -420, y: 0 }, { x: 420, y: 0 }, { lanes: 2, speedLimit: 60, name: 'Main Avenue' });
      drawLine(net, { x: 0, y: -320 }, { x: 0, y: 320 }, { lanes: 1, speedLimit: 50, name: 'Station Road' });
      drawLine(net, { x: -420, y: -160 }, { x: 420, y: -160 }, { lanes: 1, speedLimit: 50, name: 'North Lane' });
      drawLine(net, { x: -420, y: 160 }, { x: 420, y: 160 }, { lanes: 1, speedLimit: 50, name: 'South Lane' });
      drawLine(net, { x: -220, y: -320 }, { x: -220, y: 320 }, { lanes: 1, speedLimit: 40, name: 'West Street' });
      drawLine(net, { x: 220, y: -320 }, { x: 220, y: 320 }, { lanes: 1, speedLimit: 40, name: 'East Street' });
    },
  },
  {
    id: 'bridge',
    budget: 400,
    minutes: 5,
    metric: 'averageSpeed',
    settings: { ...fixed, trafficMode: 'trips', pedestrians: 0.3 },
    vehicles: 200,
    timeOfDay: 8,
    seed: 7,
    build(net) {
      // Two districts on either side of a river, joined by one old bridge.
      for (const side of [-1, 1]) {
        const xs = [150, 270, 390, 510].map((x) => x * side);
        const ys = [-180, -60, 60, 180];
        for (const y of ys) drawLine(net, { x: xs[0], y }, { x: xs[3], y }, { lanes: 1, speedLimit: 50 });
        for (const x of xs) drawLine(net, { x, y: -240 }, { x, y: 240 }, { lanes: 1, speedLimit: 50 });
      }
      drawLine(net, { x: -150, y: 60 }, { x: 150, y: 60 }, { lanes: 1, speedLimit: 50, name: 'Old Bridge' });
    },
  },
  {
    id: 'downtown',
    budget: 2800,
    minutes: 5,
    metric: 'averageSpeed',
    settings: { ...fixed, trafficMode: 'wander', pedestrians: 0.5 },
    vehicles: 260,
    timeOfDay: 13,
    seed: 404,
    build(net) {
      // Small blocks, all single-lane two-way streets with give-way junctions.
      const xs = [-240, -120, 0, 120, 240];
      const ys = [-180, -90, 0, 90, 180];
      for (const y of ys) drawLine(net, { x: -300, y }, { x: 300, y }, { lanes: 1, speedLimit: 40 });
      for (const x of xs) drawLine(net, { x, y: -240 }, { x, y: 240 }, { lanes: 1, speedLimit: 40 });
    },
  },
];

export const challengeById = (id: string): Challenge | undefined => CHALLENGES.find((c) => c.id === id);

/** Whether a bigger value of the metric is better. */
export const higherIsBetter = (m: Metric): boolean => m !== 'stopped';

export function metricValue(m: Metric, r: BenchmarkResult): number {
  return m === 'averageSpeed' ? r.averageSpeed : m === 'throughput' ? r.throughput : r.stopped;
}

/** Targets for one, two and three stars, relative to how the untouched city does. */
export function starTargets(m: Metric, baseline: number): [number, number, number] {
  // Calibrated on the challenge cities: one well-chosen change earns a star, three need a plan.
  if (higherIsBetter(m)) return [baseline * 1.04, baseline * 1.09, baseline * 1.16];
  return [baseline * 0.95, baseline * 0.9, baseline * 0.83];
}

export function stars(m: Metric, value: number, targets: [number, number, number]): number {
  const better = (a: number, b: number) => (higherIsBetter(m) ? a >= b : a <= b);
  return targets.filter((t) => better(value, t)).length;
}

// ------------------------------------------------------------------------------------ costs

/** Prices in thousands. */
export const COSTS = {
  /** Per metre of one lane. */
  laneMetre: 0.25,
  signals: 60,
  adaptive: 40,
  roundabout: 110,
  busStop: 8,
  bus: 25,
};

export interface CostBreakdown {
  roads: number;
  junctions: number;
  transit: number;
  total: number;
}

/**
 * What the changes from the starting city cost. New lanes and roads are charged by length; parts of
 * new roads that run over the old network are charged only for the lanes added. Demolition is free
 * but refunds nothing, so tearing down to rebuild costs money.
 */
export function changeCost(initial: NetworkJSON, net: Network): CostBreakdown {
  const nodes = new Map(initial.nodes.map((n) => [n.id, n]));
  const oldRoads = initial.roads.map((r) => ({ r, a: nodes.get(r.a)!, b: nodes.get(r.b)! })).filter((o) => o.a && o.b);
  const lanesOf = (r: { lanes: number; oneWay: boolean }) => r.lanes * (r.oneWay ? 1 : 2);
  let roads = 0;
  for (const r of net.roads.values()) {
    const a = net.pos(r.a);
    const b = net.pos(r.b);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    // An old road this one lies on.
    const old = oldRoads.find((o) => projectOnSegment(a, o.a, o.b).distance < 0.6 && projectOnSegment(b, o.a, o.b).distance < 0.6);
    const before = old ? lanesOf(old.r) : 0;
    roads += Math.max(0, lanesOf(r) - before) * len * COSTS.laneMetre;
  }
  let junctions = 0;
  for (const n of net.nodes.values()) {
    if (n.control === 'priority') continue;
    const was = initial.nodes.find((o) => Math.hypot(o.x - n.x, o.y - n.y) < 1);
    if (n.control === 'roundabout' && was?.control !== 'roundabout') junctions += COSTS.roundabout;
    if (n.control === 'signals' && was?.control !== 'signals') junctions += COSTS.signals;
    if (n.control === 'signals' && n.signalMode === 'adaptive' && was?.signalMode !== 'adaptive') junctions += COSTS.adaptive;
  }
  const oldStops = initial.transit?.stops.length ?? 0;
  const oldBuses = (initial.transit?.lines ?? []).reduce((a, l) => a + l.buses, 0);
  const buses = [...net.lines.values()].reduce((a, l) => a + l.buses, 0);
  const transit = Math.max(0, net.stops.size - oldStops) * COSTS.busStop + Math.max(0, buses - oldBuses) * COSTS.bus;
  const total = Math.round(roads + junctions + transit);
  return { roads: Math.round(roads), junctions, transit, total };
}
