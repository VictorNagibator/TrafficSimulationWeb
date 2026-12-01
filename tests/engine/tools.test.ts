import { describe, expect, it } from 'vitest';
import { applyFix, findBottlenecks } from '../../src/engine/advisor';
import { runBenchmark } from '../../src/engine/benchmark';
import { CHALLENGES, changeCost, starTargets, stars } from '../../src/engine/challenges';
import { type OverpassResponse, boxAround, importOsm, overpassQuery } from '../../src/engine/osm';
import { serialize } from '../../src/engine/persistence';
import { drawLine } from '../../src/engine/presets';
import { Simulation } from '../../src/engine/simulation';
import { crossing, line, quietSim, run } from '../helpers';

describe('bottleneck advisor', () => {
  it('stays quiet until it has seen enough traffic', () => {
    const sim = quietSim();
    crossing(sim, 150);
    sim.addVehicles(30);
    run(sim, 10);
    expect(findBottlenecks(sim)).toEqual([]);
  });

  it('finds a congested give-way junction and suggests a remedy that applies', { timeout: 30000 }, () => {
    const sim = quietSim(9);
    const id = crossing(sim, 120);
    sim.addVehicles(70);
    run(sim, 150);
    const issues = findBottlenecks(sim);
    expect(issues.length).toBeGreaterThan(0);
    const here = issues.find((i) => i.node === id);
    expect(here).toBeDefined();
    expect(here!.fix).not.toBeNull();
    expect(applyFix(sim, here!.fix!)).toBe(true);
  });

  it('suggests rebalancing a signal whose phases are uneven', { timeout: 30000 }, () => {
    const sim = quietSim(4);
    const id = crossing(sim, 200);
    sim.net.setControl(id, 'signals');
    sim.syncGeometry();
    const j = sim.geometry.junctions.get(id)!;
    // Very short green for one street, long for the other.
    sim.net.setPhaseGreen(id, 0, 5);
    sim.net.setPhaseGreen(id, 1, 60);
    sim.addVehicles(60);
    run(sim, 200);
    const issue = findBottlenecks(sim).find((i) => i.node === id);
    expect(issue).toBeDefined();
    expect(['unbalancedPhases', 'fixedSignal', 'blockedExit']).toContain(issue!.kind);
    void j;
  });
});

describe('benchmark', () => {
  it('is reproducible and reports sensible numbers', () => {
    const sim = quietSim();
    crossing(sim, 150);
    const save = { ...serialize(sim), vehicles: 25 };
    const a = runBenchmark({ label: 'a', save, minutes: 1, seed: 3 });
    const b = runBenchmark({ label: 'b', save, minutes: 1, seed: 3 });
    expect(a.averageSpeed).toBe(b.averageSpeed);
    expect(a.averageSpeed).toBeGreaterThan(5);
    expect(a.throughput).toBeGreaterThan(0);
    expect(a.samples.length).toBeGreaterThan(5);
    expect(a.vehicles).toBe(25);
  });
});

describe('challenges', () => {
  it('charges for new lanes and junction upgrades, not for demolition', () => {
    const sim = quietSim();
    line(sim, { x: 0, y: 0 }, { x: 200, y: 0 });
    line(sim, { x: 100, y: -100 }, { x: 100, y: 100 });
    const initial = sim.net.toJSON();
    expect(changeCost(initial, sim.net).total).toBe(0);
    const road = [...sim.net.roads.values()][0];
    sim.net.updateRoad(road.id, { lanes: 2 });
    const widened = changeCost(initial, sim.net);
    expect(widened.roads).toBeGreaterThan(0);
    const node = sim.net.findNodeNear({ x: 100, y: 0 }, 1)!;
    sim.net.setControl(node.id, 'roundabout');
    expect(changeCost(initial, sim.net).junctions).toBeGreaterThan(0);
    sim.net.removeRoad([...sim.net.roads.values()].find((r) => r.id !== road.id)!.id);
    expect(changeCost(initial, sim.net).total).toBeGreaterThanOrEqual(widened.total);
    // A new road crossing the old ones is charged in full, the split old roads are not.
    const before = changeCost(initial, sim.net).roads;
    drawLine(sim.net, { x: 50, y: -50 }, { x: 50, y: 50 });
    expect(changeCost(initial, sim.net).roads - before).toBeCloseTo(100 * 2 * 0.25, 0);
  });

  it('every challenge city builds and runs', { timeout: 60000 }, () => {
    for (const ch of CHALLENGES) {
      const sim = new Simulation(ch.seed);
      ch.build(sim.net);
      expect(sim.net.roads.size).toBeGreaterThan(5);
      const r = runBenchmark({ label: ch.id, save: serialize(sim), minutes: 0.5, seed: ch.seed, settings: ch.settings, vehicles: ch.vehicles, timeOfDay: ch.timeOfDay });
      expect(r.averageSpeed).toBeGreaterThan(1);
    }
  });

  it('awards stars against the baseline', () => {
    const t = starTargets('averageSpeed', 10);
    expect(stars('averageSpeed', 10, t)).toBe(0);
    expect(stars('averageSpeed', 12, t)).toBe(3);
    const s = starTargets('stopped', 0.5);
    expect(stars('stopped', 0.46, s)).toBe(1);
    expect(stars('stopped', 0.3, s)).toBe(3);
  });
});

describe('OpenStreetMap import', () => {
  // A small made-up neighbourhood around 55.75 N, 37.6 E: a main street, a one-way side street
  // with a bend, a junction drawn as two nodes 4 m apart, and a signal.
  const lat0 = 55.75;
  const lon0 = 37.6;
  const m = (x: number, y: number) => ({ lat: lat0 - y / 110540, lon: lon0 + x / (111320 * Math.cos((lat0 * Math.PI) / 180)) });
  const node = (id: number, x: number, y: number, tags?: Record<string, string>) => ({ type: 'node' as const, id, ...m(x, y), tags });
  const data: OverpassResponse = {
    elements: [
      node(1, -300, 0),
      node(2, 0, 0),
      node(3, 300, 0),
      node(4, 0, -250),
      node(5, 3, 3),
      node(6, 40, 120),
      node(7, 0, 260),
      node(8, 0, 0, { highway: 'traffic_signals' }),
      node(9, 150, 0),
      node(10, 150, 6),
      { type: 'way', id: 100, nodes: [1, 2, 9, 3], tags: { highway: 'primary', name: 'Main Street', lanes: '4', maxspeed: '60' } },
      { type: 'way', id: 101, nodes: [4, 2], tags: { highway: 'residential', name: 'North Lane' } },
      { type: 'way', id: 102, nodes: [5, 6, 7], tags: { highway: 'residential', oneway: 'yes', name: 'Bent Lane' } },
      { type: 'way', id: 103, nodes: [9, 10], tags: { highway: 'service' } },
      { type: 'way', id: 104, nodes: [1, 3], tags: { highway: 'footway' } },
    ],
  };

  it('builds roads with their names, lanes, speeds and one-way direction', () => {
    const sim = quietSim();
    const report = importOsm(sim.net, data, { lat: lat0, lon: lon0 });
    expect(report.ways).toBe(3);
    expect(report.roads).toBeGreaterThanOrEqual(4);
    const main = [...sim.net.roads.values()].filter((r) => r.name === 'Main Street');
    expect(main.length).toBeGreaterThan(0);
    expect(main[0].lanes).toBe(2);
    expect(main[0].speedLimit).toBe(60);
    const bent = [...sim.net.roads.values()].filter((r) => r.name === 'Bent Lane');
    expect(bent.length).toBe(2);
    for (const r of bent) {
      expect(r.oneWay).toBe(true);
      // Drawn southwards (Y grows to the south).
      expect(sim.net.pos(r.b).y).toBeGreaterThan(sim.net.pos(r.a).y);
    }
    // The two nodes 4 m apart became one junction with signals.
    const centre = sim.net.findNodeNear({ x: 0, y: 0 }, 6)!;
    expect(sim.net.degree(centre.id)).toBe(4);
    expect(centre.control).toBe('signals');
    expect(report.signals).toBe(1);
  });

  it('queries the right box', () => {
    const box = boxAround(lat0, lon0, 500);
    expect(box.north - box.south).toBeCloseTo(1000 / 110540, 6);
    expect(overpassQuery(box)).toContain('traffic_signals');
    expect(overpassQuery(box)).toContain(box.south.toFixed(6));
  });
});
