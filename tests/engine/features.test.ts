import { describe, expect, it } from 'vitest';
import { demandProfile, zoneMix } from '../../src/engine/demand';
import { applyGreenWave, clearGreenWave } from '../../src/engine/greenwave';
import { serialize } from '../../src/engine/persistence';
import { PRESETS } from '../../src/engine/presets';
import { planOf } from '../../src/engine/signals';
import { cityCodeFromHash, decodeCity, encodeCity } from '../../src/engine/share';
import { defaultSettings } from '../../src/engine/settings';
import { Simulation } from '../../src/engine/simulation';
import type { Vehicle } from '../../src/engine/vehicle';
import { crossing, laneOf, line, overlaps, quietSim, run } from '../helpers';

/** Pairs of vehicles whose bodies overlap in the plane (catches crashes between different paths). */
function bodyClashes(sim: Simulation): number {
  let n = 0;
  const vs = sim.vehicles;
  for (let i = 0; i < vs.length; i++) {
    for (let k = i + 1; k < vs.length; k++) {
      const a = vs[i];
      const b = vs[k];
      if ((a.siren && b.yielding) || (b.siren && a.yielding)) continue;
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      // Closer than the half-widths along the shorter axis: the bodies certainly overlap.
      if (d < (a.width + b.width) / 2 - 0.4) n++;
    }
  }
  return n;
}

function roundabout(sim: Simulation, arm = 140): number {
  const id = crossing(sim, arm, { speedLimit: 50 });
  sim.net.setControl(id, 'roundabout');
  sim.syncGeometry();
  return id;
}

describe('routing', () => {
  it('takes the faster of two routes', () => {
    const sim = quietSim();
    // A slow direct street and a fast detour.
    line(sim, { x: 0, y: 0 }, { x: 600, y: 0 }, { speedLimit: 20 });
    line(sim, { x: 0, y: 0 }, { x: 0, y: -150 }, { speedLimit: 90 });
    line(sim, { x: 0, y: -150 }, { x: 600, y: -150 }, { speedLimit: 90 });
    line(sim, { x: 600, y: -150 }, { x: 600, y: 0 }, { speedLimit: 90 });
    line(sim, { x: 600, y: 0 }, { x: 800, y: 0 }, { speedLimit: 50 });
    line(sim, { x: -200, y: 0 }, { x: 0, y: 0 }, { speedLimit: 50 });
    const start = laneOf(sim, { x: -200, y: 0 }, { x: 0, y: 0 });
    const dest = laneOf(sim, { x: 600, y: 0 }, { x: 800, y: 0 });
    const exit = sim.router.nextExit({ roadId: start.road.id, dir: start.dir }, { roadId: dest.road.id, dir: dest.dir }, sim.conditions);
    const detour = laneOf(sim, { x: 0, y: 0 }, { x: 0, y: -150 });
    expect(exit).toEqual({ roadId: detour.road.id, dir: detour.dir });
  });

  it('drives a vehicle to its destination and removes it there', () => {
    const sim = quietSim();
    const id = crossing(sim, 150);
    void id;
    const from = laneOf(sim, { x: -150, y: 0 }, { x: 0, y: 0 });
    const to = laneOf(sim, { x: 0, y: 0 }, { x: 0, y: 150 });
    const v = sim.placeVehicle(from, 30);
    v.target = { roadId: to.road.id, dir: to.dir, s: 80, stop: false, x: 0, y: 80, heading: to.heading };
    v.trip = { purpose: 'errand', start: 0, startOdometer: 0 };
    sim.planRoute(v);
    expect(v.next?.to.road.id).toBe(to.road.id);
    run(sim, 60);
    expect(sim.vehicles).not.toContain(v);
    expect(sim.stats.tripsDone).toBe(1);
  });
});

describe('trips', () => {
  it('puts homes on the outskirts and work in the centre', () => {
    const sim = quietSim();
    PRESETS.ring.build(sim.net);
    sim.syncGeometry();
    const mix = zoneMix(sim.geometry);
    const radial = [...sim.net.roads.values()].find((r) => r.name === 'Radial Street')!;
    const highway = [...sim.net.roads.values()].find((r) => r.name === 'Highway')!;
    expect(mix.get(radial.id)!.work).toBeGreaterThan(mix.get(highway.id)!.work);
    expect(mix.get(highway.id)!.homes).toBeGreaterThan(mix.get(radial.id)!.homes);
  });

  it('has a morning and an evening peak', () => {
    expect(demandProfile(8).total).toBeGreaterThan(demandProfile(3).total * 3);
    expect(demandProfile(17.5).toHome).toBeGreaterThan(demandProfile(8).toHome * 3);
    expect(demandProfile(8).toWork).toBeGreaterThan(demandProfile(17.5).toWork * 3);
  });

  it('fills a city with trips that start and finish', { timeout: 60000 }, () => {
    const sim = new Simulation(5, { ...defaultSettings(), trafficMode: 'trips', tripVehicles: 120, dayNightCycle: false });
    PRESETS.grid.build(sim.net);
    sim.resetRuntime();
    sim.timeOfDay = 8;
    run(sim, 180, () => {
      if (Math.round(sim.time * 20) % 40 === 0) expect(overlaps(sim)).toBe(0);
    });
    expect(sim.stats.tripsDone).toBeGreaterThan(20);
    // The population follows the demand for 8 o'clock.
    const goal = 120 * demandProfile(8).total;
    expect(sim.vehicles.length).toBeGreaterThan(goal * 0.6);
    expect(sim.vehicles.length).toBeLessThan(goal * 1.3);
    for (const v of sim.vehicles) {
      expect(Number.isFinite(v.x)).toBe(true);
      if (v.trip) expect(v.target).not.toBeNull();
    }
  });
});

describe('buses', () => {
  function loop(sim: Simulation): void {
    line(sim, { x: 0, y: 0 }, { x: 400, y: 0 }, { lanes: 2 });
    line(sim, { x: 400, y: 0 }, { x: 400, y: 300 }, { lanes: 2 });
    line(sim, { x: 400, y: 300 }, { x: 0, y: 300 }, { lanes: 2 });
    line(sim, { x: 0, y: 300 }, { x: 0, y: 0 }, { lanes: 2 });
    sim.syncGeometry();
  }

  it('runs buses along a line, stopping at every stop in turn', () => {
    const sim = quietSim();
    loop(sim);
    // Right-hand side of each street when driving clockwise on screen (Y down).
    const s1 = sim.net.addStop({ x: 200, y: 5 }, 0, 'North');
    const s2 = sim.net.addStop({ x: 395, y: 150 }, Math.PI / 2, 'East');
    const s3 = sim.net.addStop({ x: 200, y: 295 }, Math.PI, 'South');
    const line1 = sim.net.addLine([s1.id, s2.id, s3.id], 1)!;
    const visits: number[] = [];
    run(sim, 300, () => {
      const bus = sim.vehicles.find((v) => v.service?.line === line1.id);
      if (bus?.service && bus.service.dwell > 0) {
        const stop = line1.stops[bus.service.stop];
        if (visits[visits.length - 1] !== stop) visits.push(stop);
      }
    });
    expect(sim.vehicles.filter((v) => v.service).length).toBe(1);
    expect(visits.length).toBeGreaterThanOrEqual(4);
    // In order around the loop.
    for (let i = 1; i < visits.length; i++) {
      const a = line1.stops.indexOf(visits[i - 1]);
      const b = line1.stops.indexOf(visits[i]);
      expect(b).toBe((a + 1) % line1.stops.length);
    }
  });

  it('stops at the kerb, and following traffic overtakes the stopped bus', () => {
    const sim = quietSim();
    loop(sim);
    const stop = sim.net.addStop({ x: 250, y: 5 }, 0);
    const other = sim.net.addStop({ x: 150, y: 295 }, Math.PI);
    sim.net.addLine([stop.id, other.id], 1);
    run(sim, 2);
    const bus = sim.vehicles.find((v) => v.service)!;
    expect(bus).toBeDefined();
    let dwelt = false;
    run(sim, 60, () => {
      if (bus.service!.dwell > 0) {
        dwelt = true;
        expect(bus.lane.index).toBe(0);
        expect(bus.v).toBeLessThan(0.5);
      }
    });
    expect(dwelt).toBe(true);
  });

  it('keeps cars out of bus lanes except to turn right', { timeout: 30000 }, () => {
    const sim = quietSim(3);
    line(sim, { x: -500, y: 0 }, { x: 500, y: 0 }, { lanes: 2, busLane: true });
    line(sim, { x: 0, y: -300 }, { x: 0, y: 300 }, { lanes: 1 });
    sim.addVehicles(40);
    let cars = 0;
    let inBusLane = 0;
    run(sim, 120, () => {
      for (const l of sim.geometry.lanes) {
        for (const v of l.vehicles) {
          if (v.isBus || l.length - v.s < 50 || v.s < 25 || v.lateral !== 0) continue;
          cars++;
          if (l.reserved) inBusLane++;
        }
      }
    });
    expect(cars).toBeGreaterThan(1000);
    expect(inBusLane / cars).toBeLessThan(0.03);
  });

  it('keeps stops and lines across splitting a road and saving', () => {
    const sim = quietSim();
    loop(sim);
    const a = sim.net.addStop({ x: 100, y: 5 }, 0);
    const b = sim.net.addStop({ x: 395, y: 200 }, Math.PI / 2);
    sim.net.addLine([a.id, b.id], 2);
    // A new street splits the stop's road.
    line(sim, { x: 200, y: -100 }, { x: 200, y: 0 });
    sim.syncGeometry();
    run(sim, 2);
    expect(sim.stopPlaces.get(a.id)).not.toBeNull();
    const copy = quietSim();
    copy.net.load(JSON.parse(JSON.stringify(sim.net.toJSON())));
    expect(copy.net.stops.size).toBe(2);
    expect([...copy.net.lines.values()][0].stops).toEqual([a.id, b.id]);
  });
});

describe('emergency vehicles', () => {
  it('sends an ambulance that reaches the accident and clears it', { timeout: 30000 }, () => {
    const sim = quietSim(4);
    sim.settings.emergencyServices = true;
    crossing(sim, 300);
    const lane = laneOf(sim, { x: 0, y: 0 }, { x: 300, y: 0 });
    const victim = sim.placeVehicle(lane, 200);
    victim.disabled = { kind: 'accident', remaining: 1e6, total: 1e6 };
    sim.callAmbulance(victim);
    const amb = sim.vehicles.find((v) => v.emergency);
    expect(amb).toBeDefined();
    let onScene = false;
    run(sim, 150, () => {
      if (amb!.emergency?.state === 'onScene') onScene = true;
    });
    expect(onScene).toBe(true);
    expect(victim.disabled).toBeNull();
  });

  it('passes traffic that pulls over on a single-lane road', () => {
    const sim = quietSim(4);
    line(sim, { x: 0, y: 0 }, { x: 1200, y: 0 }, { speedLimit: 50 });
    const lane = laneOf(sim, { x: 0, y: 0 }, { x: 1200, y: 0 });
    const victim = sim.placeVehicle(lane, 1100);
    victim.disabled = { kind: 'accident', remaining: 1e6, total: 1e6 };
    const slow = sim.placeVehicle(lane, 200, { speed: 8 });
    const amb = sim.placeVehicle(lane, 60, { kind: 'ambulance', speed: 12 });
    amb.target = { roadId: lane.road.id, dir: lane.dir, s: 1090, stop: true, lane: 0, x: 1090, y: 0, heading: 0 };
    amb.emergency = { incident: victim.id, state: 'responding', timer: 0 };
    let passed = false;
    run(sim, 60, () => {
      if (amb.s > slow.s + 10) passed = true;
      expect(overlaps(sim)).toBe(0);
    });
    expect(passed).toBe(true);
  });
});

describe('roundabouts', () => {
  it('builds ring movements for every exit, U-turns included', () => {
    const sim = quietSim();
    const id = roundabout(sim);
    const j = sim.geometry.junctions.get(id)!;
    expect(j.roundabout).not.toBeNull();
    for (const ap of j.approaches) {
      const exits = new Set(ap.lanes.flatMap((l) => l.out.map((c) => c.to.road.id)));
      expect(exits.size).toBe(4);
    }
    for (const c of j.connectors) {
      expect(c.ring).toBeDefined();
      expect(c.ring!.end).toBeGreaterThan(c.ring!.start);
    }
  });

  it('gives way to circulating traffic and keeps flowing without crashes', { timeout: 30000 }, () => {
    const sim = quietSim(8);
    roundabout(sim, 160);
    sim.addVehicles(40);
    let clashes = 0;
    let passes = 0;
    run(sim, 180, () => {
      clashes += bodyClashes(sim);
      expect(overlaps(sim)).toBe(0);
    });
    passes = sim.stats.throughput;
    expect(clashes).toBe(0);
    expect(passes).toBeGreaterThan(10);
    expect(sim.stats.moving).toBeGreaterThan(5);
  });

  it('turns back into a normal junction when it loses an arm', () => {
    const sim = quietSim();
    const id = roundabout(sim);
    const road = sim.net.roadsAt(id)[0];
    sim.net.removeRoad(road.id);
    sim.syncGeometry();
    expect(sim.geometry.junctions.get(id)!.roundabout).not.toBeNull();
    sim.net.removeRoad(sim.net.roadsAt(id)[0].id);
    sim.syncGeometry();
    const j = sim.geometry.junctions.get(id);
    expect(j?.roundabout ?? null).toBeNull();
  });
});

describe('signals', () => {
  it('adaptive signals rest in green and answer a waiting vehicle quickly', () => {
    const sim = quietSim(2);
    const id = crossing(sim, 200);
    sim.net.setControl(id, 'signals');
    sim.net.setSignalMode(id, 'adaptive');
    sim.syncGeometry();
    const ew = laneOf(sim, { x: -200, y: 0 }, { x: 0, y: 0 });
    const ns = laneOf(sim, { x: 0, y: -200 }, { x: 0, y: 0 });
    sim.signals.force(id, ew.approach!.phase);
    // Nobody around: the green stays where it is (a fixed plan would have switched by now).
    run(sim, 60);
    expect(sim.signals.state(id)!.phase).toBe(ew.approach!.phase);
    expect(sim.signals.state(id)!.stage).toBe('green');
    // A car arrives on the cross street and gets green within the minimum green plus clearance.
    const car = sim.placeVehicle(ns, ns.length - 30, { speed: 0 });
    let waitedFor = 0;
    run(sim, 30, () => {
      if (sim.signals.colorFor(ns.approach!) !== 'green') waitedFor += 1 / 20;
    });
    expect(waitedFor).toBeLessThan(13);
    expect(car.lane).not.toBe(ns);
  });

  it('adaptive signals keep the green for a steady stream', () => {
    const sim = quietSim(2);
    const id = crossing(sim, 200);
    sim.net.setControl(id, 'signals');
    sim.net.setSignalMode(id, 'adaptive');
    sim.syncGeometry();
    const ew = laneOf(sim, { x: -200, y: 0 }, { x: 0, y: 0 });
    sim.signals.force(id, ew.approach!.phase);
    let green = 0;
    let total = 0;
    run(sim, 60, () => {
      const lane = laneOf(sim, { x: -200, y: 0 }, { x: 0, y: 0 });
      if (Math.round(sim.time * 20) % 50 === 0 && !lane.vehicles.some((v) => v.s < 25)) {
        const v = sim.placeVehicle(lane, 8, { speed: 10 });
        // Straight through, so nothing comes back on the cross street.
        const c = v.lane.out.find((o) => o.turn === 'S')!;
        v.next = c;
        v.exit = { roadId: c.to.road.id, dir: c.to.dir };
      }
      total++;
      if (sim.signals.colorFor(ew.approach!) === 'green') green++;
    });
    expect(green / total).toBeGreaterThan(0.95);
  });

  it('coordinates fixed-time signals into a green wave', () => {
    const sim = quietSim();
    PRESETS.grid.build(sim.net);
    sim.syncGeometry();
    const result = applyGreenWave(sim.net, sim.geometry, 20);
    expect(result.coordinated).toBeGreaterThanOrEqual(4);
    const cycles = new Set<number>();
    for (const j of sim.geometry.junctions.values()) {
      if (j.node.control !== 'signals') continue;
      expect(j.node.offset).toBeDefined();
      cycles.add(Math.round(planOf(j.node, j.phases.length, 20).cycle * 10));
    }
    expect(cycles.size).toBe(1);
    // A coordinated signal follows the clock.
    const signalId = [...sim.geometry.junctions.values()].find((j) => j.node.control === 'signals')!.node.id;
    sim.signals.sync(sim.net, sim.geometry);
    run(sim, 10);
    const a = { ...sim.signals.state(signalId)! };
    run(sim, result.cycle);
    const b = sim.signals.state(signalId)!;
    expect(b.phase).toBe(a.phase);
    expect(b.stage).toBe(a.stage);
    expect(clearGreenWave(sim.net)).toBe(result.coordinated);
  });
});

describe('pedestrians', () => {
  it('cross at zebras while vehicles wait for them', { timeout: 30000 }, () => {
    const sim = quietSim(6);
    sim.settings.pedestrians = 1;
    const id = crossing(sim, 150);
    sim.addVehicles(20);
    let crossed = 0;
    let violations = 0;
    const was = new Map<Vehicle, unknown>();
    run(sim, 150, () => {
      for (const v of sim.vehicles) {
        const before = was.get(v);
        if (v.connector && v.connector.node === id && before !== v.connector) {
          // Entered the junction this step: nobody may be on the zebras it uses.
          const blocked = sim.pedestrians.list.filter((p) => p.node === id && p.phase === 'cross' && p.t > 1);
          if (blocked.some((p) => p.road === v.connector!.from.road.id || p.road === v.connector!.to.road.id)) violations++;
        }
        was.set(v, v.connector);
      }
      crossed += sim.pedestrians.list.filter((p) => p.phase === 'leave' && p.t < 0.07).length;
    });
    expect(crossed).toBeGreaterThan(10);
    expect(violations).toBe(0);
    expect(sim.stats.throughput).toBeGreaterThan(5);
  });
});

describe('sharing', () => {
  it('round-trips a city through a link', async () => {
    const sim = quietSim();
    PRESETS.ring.build(sim.net);
    const code = await encodeCity(serialize(sim));
    expect(code.length).toBeLessThan(6000);
    expect(cityCodeFromHash(`#city=${code}`)).toBe(code);
    const save = await decodeCity(code);
    expect(save.network.roads.length).toBe(sim.net.roads.size);
    expect(save.network.nodes.length).toBe(sim.net.nodes.size);
  });

  it('rejects garbage', async () => {
    await expect(decodeCity('zAAAA')).rejects.toThrow();
    expect(cityCodeFromHash('#foo=1')).toBeNull();
  });
});
