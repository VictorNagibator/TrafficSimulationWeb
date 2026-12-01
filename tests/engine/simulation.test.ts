import { describe, expect, it } from 'vitest';
import { kphToMps } from '../../src/engine/constants';
import type { Connector } from '../../src/engine/geometry';
import { PRESETS } from '../../src/engine/presets';
import { defaultSettings } from '../../src/engine/settings';
import { Simulation } from '../../src/engine/simulation';
import type { Vehicle } from '../../src/engine/vehicle';
import { crossing, laneOf, line, overlaps, quietSim, run } from '../helpers';

const stall = (v: Vehicle) => {
  v.disabled = { kind: 'breakdown', remaining: 1e9, total: 1e9 };
  v.v = 0;
};

/** Forces a vehicle to take the movement with the given turn at the end of its lane. */
const go = (sim: Simulation, v: Vehicle, turn: Connector['turn']) => {
  const c = v.lane.out.find((o) => o.turn === turn)!;
  v.next = c;
  v.exit = { roadId: c.to.road.id, dir: c.to.dir };
  void sim;
};

describe('driving', () => {
  it('accelerates smoothly up to the speed limit and not beyond', () => {
    const sim = quietSim();
    line(sim, { x: 0, y: 0 }, { x: 1000, y: 0 }, { speedLimit: 50 });
    const lane = laneOf(sim, { x: 0, y: 0 }, { x: 1000, y: 0 });
    const v = sim.placeVehicle(lane, 20);
    let max = 0;
    let previous = 0;
    run(sim, 30, () => {
      max = Math.max(max, v.v);
      // No jumps: acceleration stays physical (the original went from 0 to full speed instantly).
      expect(v.v - previous).toBeLessThan(0.2);
      previous = v.v;
    });
    expect(max).toBeLessThanOrEqual(kphToMps(50) + 1e-6);
    expect(v.v).toBeGreaterThan(kphToMps(50) * 0.9);
  });

  it('stops behind a stationary vehicle without touching it', () => {
    const sim = quietSim();
    line(sim, { x: 0, y: 0 }, { x: 600, y: 0 });
    const lane = laneOf(sim, { x: 0, y: 0 }, { x: 600, y: 0 });
    const leader = sim.placeVehicle(lane, 250);
    stall(leader);
    const follower = sim.placeVehicle(lane, 20, { speed: 13 });
    run(sim, 40, () => expect(overlaps(sim)).toBe(0));
    const gap = leader.s - follower.s - (leader.length + follower.length) / 2;
    expect(follower.v).toBeLessThan(0.1);
    expect(gap).toBeGreaterThan(0.5);
    expect(gap).toBeLessThan(6);
  });

  it('pulls out around a broken-down vehicle when there is a free lane', () => {
    const sim = quietSim();
    line(sim, { x: 0, y: 0 }, { x: 800, y: 0 }, { lanes: 2 });
    const lane0 = laneOf(sim, { x: 0, y: 0 }, { x: 800, y: 0 }, 0);
    const blocker = sim.placeVehicle(lane0, 200);
    stall(blocker);
    const car = sim.placeVehicle(lane0, 30, { speed: 10 });
    run(sim, 40);
    expect(car.s > blocker.s || car.lane !== blocker.lane).toBe(true);
    expect(car.lane.road.id).toBeDefined();
  });

  it('drives slower in the rain', () => {
    const dry = quietSim();
    line(dry, { x: 0, y: 0 }, { x: 500, y: 0 });
    const a = dry.placeVehicle(laneOf(dry, { x: 0, y: 0 }, { x: 500, y: 0 }), 10);
    const wet = quietSim();
    wet.settings.weatherMode = 'rain';
    line(wet, { x: 0, y: 0 }, { x: 500, y: 0 });
    const b = wet.placeVehicle(laneOf(wet, { x: 0, y: 0 }, { x: 500, y: 0 }), 10);
    wet.step();
    expect(wet.desiredSpeed(b)).toBeLessThan(dry.desiredSpeed(a));
  });

  it('drives slower on a worn road', () => {
    const sim = quietSim();
    line(sim, { x: 0, y: 0 }, { x: 500, y: 0 });
    const v = sim.placeVehicle(laneOf(sim, { x: 0, y: 0 }, { x: 500, y: 0 }), 10);
    const fresh = sim.desiredSpeed(v);
    sim.net.updateRoad(v.lane.road.id, { quality: 0.2 });
    expect(sim.desiredSpeed(v)).toBeLessThan(fresh * 0.75);
  });
});

describe('junctions', () => {
  it('waits at a red light before the stop line and goes on green', () => {
    const sim = quietSim();
    const id = crossing(sim);
    sim.net.setControl(id, 'signals');
    sim.net.setPhaseGreen(id, 0, 60);
    sim.net.setPhaseGreen(id, 1, 60);
    sim.syncGeometry();
    const lane = laneOf(sim, { x: -120, y: 0 }, { x: 0, y: 0 });
    const car = sim.placeVehicle(lane, 30, { speed: 10 });
    go(sim, car, 'S');
    const phase = lane.approach!.phase;
    sim.signals.force(id, 1 - phase);
    run(sim, 25);
    expect(car.connector).toBeNull();
    expect(car.lane).toBe(lane);
    const toLine = lane.length - car.s - car.length / 2;
    expect(toLine).toBeGreaterThanOrEqual(0);
    expect(toLine).toBeLessThan(4);
    expect(car.hold).toBe('signal');
    sim.signals.force(id, phase);
    run(sim, 10);
    expect(car.lane).not.toBe(lane);
  });

  it('gives way to traffic from the right at an uncontrolled junction', () => {
    const sim = quietSim();
    crossing(sim);
    // A drives east; B drives north and therefore comes from A's right.
    const a = sim.placeVehicle(laneOf(sim, { x: -120, y: 0 }, { x: 0, y: 0 }), 70, { speed: 8 });
    const b = sim.placeVehicle(laneOf(sim, { x: 0, y: 120 }, { x: 0, y: 0 }), 70, { speed: 8 });
    go(sim, a, 'S');
    go(sim, b, 'S');
    const entered: number[] = [];
    run(sim, 30, () => {
      for (const v of [a, b]) if (v.connector && !entered.includes(v.id)) entered.push(v.id);
    });
    expect(entered).toEqual([b.id, a.id]);
  });

  it('resolves the four-way standoff instead of locking up', () => {
    // Regression: with "give way to the right" four cars arriving at once wait for each other forever.
    const sim = quietSim();
    crossing(sim);
    const arms = [
      [{ x: -120, y: 0 }, { x: 0, y: 0 }],
      [{ x: 120, y: 0 }, { x: 0, y: 0 }],
      [{ x: 0, y: -120 }, { x: 0, y: 0 }],
      [{ x: 0, y: 120 }, { x: 0, y: 0 }],
    ] as const;
    const cars = arms.map(([from, to]) => {
      const lane = laneOf(sim, from, to);
      const v = sim.placeVehicle(lane, lane.length - 12, { speed: 0 });
      go(sim, v, 'S');
      return { v, lane };
    });
    run(sim, 40, () => {
      // Never two vehicles on conflicting paths at the same time.
      for (const c of sim.geometry.connectors) {
        if (!c.vehicles.length) continue;
        for (const o of c.conflicts) expect(o.vehicles.length).toBe(0);
      }
      expect(overlaps(sim)).toBe(0);
    });
    for (const { v, lane } of cars) expect(v.lane).not.toBe(lane);
  });

  it('does not block the junction when there is no room behind it', () => {
    const sim = quietSim();
    crossing(sim);
    const exit = laneOf(sim, { x: 0, y: 0 }, { x: 120, y: 0 });
    for (let s = 3; s < exit.length - 3; s += 6.2) stall(sim.placeVehicle(exit, s));
    const lane = laneOf(sim, { x: -120, y: 0 }, { x: 0, y: 0 });
    const car = sim.placeVehicle(lane, 40, { speed: 8 });
    go(sim, car, 'S');
    let enteredBlockedExit = false;
    run(sim, 5, () => {
      if (car.connector?.to === exit) enteredBlockedExit = true;
    });
    expect(enteredBlockedExit).toBe(false);
    expect(car.hold).toBe('room');
    // After waiting a while the driver takes another way out.
    run(sim, 20);
    expect(car.lane).not.toBe(lane);
    expect(car.lane).not.toBe(exit);
  });

  it('turns around at a dead end', () => {
    const sim = quietSim();
    line(sim, { x: 0, y: 0 }, { x: 200, y: 0 });
    const lane = laneOf(sim, { x: 0, y: 0 }, { x: 200, y: 0 });
    const car = sim.placeVehicle(lane, 150, { speed: 8 });
    run(sim, 20);
    expect(car.lane.dir).not.toBe(lane.dir);
  });
});

describe('incidents', () => {
  it('uses realistic rates (regression: the original broke every car down every ~17 seconds)', () => {
    const sim = new Simulation(3, { ...defaultSettings(), weatherMode: 'clear' });
    PRESETS.grid.build(sim.net);
    sim.syncGeometry();
    sim.addVehicles(100);
    run(sim, 60);
    expect(sim.stats.accidents + sim.stats.breakdowns).toBeLessThan(10);
  });

  it('happen more often when the rate is raised, and clear up after their duration', () => {
    const sim = new Simulation(3, { ...defaultSettings(), weatherMode: 'clear', breakdownPercentPerMinute: 20, breakdownSeconds: 5, accidentPercentPerMinute: 0 });
    PRESETS.grid.build(sim.net);
    sim.syncGeometry();
    sim.addVehicles(100);
    run(sim, 60);
    expect(sim.stats.breakdowns).toBeGreaterThan(5);
    sim.settings.breakdownPercentPerMinute = 0;
    run(sim, 10);
    expect(sim.vehicles.filter((v) => v.disabled).length).toBe(0);
  });
});

describe('road wear and repairs', () => {
  it('wears roads down as traffic passes and repairs them automatically', () => {
    const sim = quietSim();
    sim.settings.roadWear = true;
    sim.settings.autoRepair = true;
    crossing(sim);
    sim.addVehicles(30);
    const before = [...sim.net.roads.values()].map((r) => r.quality);
    run(sim, 60);
    const after = [...sim.net.roads.values()].map((r) => r.quality);
    expect(after.some((q, i) => q < before[i])).toBe(true);
    const road = [...sim.net.roads.values()][0];
    sim.net.updateRoad(road.id, { quality: 0.2 });
    run(sim, 1);
    expect(sim.repairing.has(road.id)).toBe(true);
    run(sim, 30);
    expect(road.quality).toBeGreaterThan(0.9);
  });
});

describe('editing while the simulation runs', () => {
  it('keeps vehicles in place when their road is split', () => {
    const sim = quietSim();
    line(sim, { x: 0, y: 0 }, { x: 400, y: 0 });
    const lane = laneOf(sim, { x: 0, y: 0 }, { x: 400, y: 0 });
    const cars = [60, 140, 260, 330].map((s) => sim.placeVehicle(lane, s));
    const before = cars.map((v) => ({ x: v.x, y: v.y }));
    line(sim, { x: 200, y: -100 }, { x: 200, y: 100 });
    sim.syncGeometry();
    expect(sim.vehicles).toHaveLength(4);
    cars.forEach((v, i) => {
      expect(Math.hypot(v.x - before[i].x, v.y - before[i].y)).toBeLessThan(1.5);
    });
  });

  it('removes the vehicles of a deleted road', () => {
    const sim = quietSim();
    crossing(sim);
    const lane = laneOf(sim, { x: -120, y: 0 }, { x: 0, y: 0 });
    sim.placeVehicle(lane, 50);
    sim.placeVehicle(laneOf(sim, { x: 0, y: -120 }, { x: 0, y: 0 }), 50);
    sim.net.removeRoad(lane.road.id);
    sim.syncGeometry();
    expect(sim.vehicles).toHaveLength(1);
  });

  it('removes vehicles driving against the traffic when a road becomes one-way', () => {
    const sim = quietSim();
    line(sim, { x: 0, y: 0 }, { x: 300, y: 0 });
    sim.placeVehicle(laneOf(sim, { x: 0, y: 0 }, { x: 300, y: 0 }), 100);
    sim.placeVehicle(laneOf(sim, { x: 300, y: 0 }, { x: 0, y: 0 }), 100);
    sim.net.updateRoad([...sim.net.roads.keys()][0], { oneWay: true });
    sim.syncGeometry();
    expect(sim.vehicles).toHaveLength(1);
    expect(sim.vehicles[0].lane.dir).toBe(0);
  });

  it('moves vehicles to the remaining lanes when lanes are removed, without overlaps', () => {
    const sim = quietSim();
    line(sim, { x: 0, y: 0 }, { x: 300, y: 0 }, { lanes: 3 });
    for (let i = 0; i < 3; i++) sim.placeVehicle(laneOf(sim, { x: 0, y: 0 }, { x: 300, y: 0 }, i), 100 + i * 2);
    sim.net.updateRoad([...sim.net.roads.keys()][0], { lanes: 1 });
    sim.syncGeometry();
    expect(sim.vehicles.length).toBeGreaterThanOrEqual(1);
    expect(overlaps(sim)).toBe(0);
  });
});

describe('whole cities', () => {
  for (const id of ['grid', 'ring', 'village'] as const) {
    it(`keeps traffic flowing in the ${id} preset`, () => {
      const sim = new Simulation(11, { ...defaultSettings(), weatherMode: 'auto' });
      PRESETS[id].build(sim.net);
      sim.syncGeometry();
      sim.addVehicles(PRESETS[id].vehicles);
      let samples = 0;
      let speed = 0;
      run(sim, 180, () => {
        for (const v of sim.vehicles) {
          expect(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.v)).toBe(true);
        }
        if (sim.time > 60 && Math.round(sim.time * 20) % 20 === 0) {
          expect(overlaps(sim)).toBe(0);
          samples++;
          speed += sim.stats.averageSpeed;
        }
      });
      expect(speed / samples).toBeGreaterThan(6);
      expect(sim.stats.throughput).toBeGreaterThan(10);
      // Ambulances sent to accidents come on top of the regular traffic.
      expect(sim.vehicles.filter((v) => !v.emergency).length).toBe(PRESETS[id].vehicles);
    }, 60_000);
  }

  it('is deterministic for a given seed', () => {
    const make = () => {
      const sim = new Simulation(5);
      PRESETS.grid.build(sim.net);
      sim.syncGeometry();
      sim.addVehicles(60);
      run(sim, 30);
      return sim.vehicles.map((v) => [v.id, Math.round(v.x * 1000), Math.round(v.y * 1000)]);
    };
    expect(make()).toEqual(make());
  });
});
