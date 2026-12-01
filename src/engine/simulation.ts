import { DRY_WEAR_PER_PASS, RAIN_SPEED_PENALTY_KPH, TICK, WET_WEAR_PER_PASS, kphToMps } from './constants';
import { type Purpose, type ZoneMix, demandProfile, endWeight, zoneMix } from './demand';
import { type Connector, type Geometry, type Junction, type Lane, buildGeometry, lanePoint, nearestLane, ringAngle } from './geometry';
import { type Vec2, angleDiff, clamp, dist, rightNormal } from './math';
import { TrafficMonitor } from './monitor';
import { type BusStop, Network } from './network';
import { Pedestrians } from './pedestrians';
import { Random } from './random';
import { type RouteConditions, Router, type Target } from './routing';
import { type CitySettings, defaultSettings } from './settings';
import { SignalController } from './signals';
import { CAR_COLORS, VEHICLE_SPECS, Vehicle, type VehicleKind } from './vehicle';

/** How far ahead a driver looks for obstacles, metres. */
const LOOKAHEAD = 160;
/** Distance from the stop line within which a vehicle asks the junction for permission. */
const APPROACH_ZONE = 40;
const LANE_CHANGE_SPEED = 1.4; // lateral m/s
const EMERGENCY_DECEL = 9;

export interface Leader {
  gap: number;
  speed: number;
  vehicle: Vehicle | null;
}

export interface Stats {
  vehicles: number;
  moving: number;
  stopped: number;
  disabled: number;
  /** Average speed, km/h. */
  averageSpeed: number;
  /** Vehicles passing junctions per minute. */
  throughput: number;
  accidents: number;
  breakdowns: number;
  /** Trips completed since the start (trips mode). */
  tripsDone: number;
  /** Average duration of recent trips, minutes. */
  tripMinutes: number;
  /** Average speed of recent trips, door to door, km/h. */
  tripSpeed: number;
  pedestrians: number;
  buses: number;
  ambulances: number;
  history: { t: number; speed: number; count: number }[];
}

const emptyStats = (): Stats => ({
  vehicles: 0,
  moving: 0,
  stopped: 0,
  disabled: 0,
  averageSpeed: 0,
  throughput: 0,
  accidents: 0,
  breakdowns: 0,
  tripsDone: 0,
  tripMinutes: 0,
  tripSpeed: 0,
  pedestrians: 0,
  buses: 0,
  ambulances: 0,
  history: [],
});

/** Seconds a bus waits at a stop. */
const DWELL = 9;
/** Seconds an ambulance spends at an accident before it is cleared. */
const ON_SCENE = 10;

export interface Weather {
  raining: boolean;
  /** Smoothed 0..1, for rendering. */
  intensity: number;
  remaining: number;
}

/**
 * The whole simulation: network, derived geometry, signals, vehicles, weather and clock.
 *
 * The step is split in phases so a vehicle never sees another one half-updated: the world changes
 * first (weather, clock, signals), then junctions hand out permissions, then every vehicle decides
 * how to accelerate based on the same snapshot, and only then all vehicles move.
 */
export class Simulation {
  readonly net = new Network();
  geometry: Geometry;
  settings: CitySettings;
  readonly signals = new SignalController();
  readonly router = new Router();
  readonly pedestrians: Pedestrians;
  readonly monitor = new TrafficMonitor();
  readonly vehicles: Vehicle[] = [];
  rng: Random;
  /** Live conditions the router uses to estimate travel times. */
  readonly conditions: RouteConditions;
  /** Where each bus stop lies on the current geometry (null if it is not on a usable road). */
  stopPlaces = new Map<number, Target | null>();

  time = 0;
  /** Hours, 0..24. */
  timeOfDay = 9.5;
  weather: Weather = { raining: false, intensity: 0, remaining: 0 };
  readonly repairing = new Set<number>();

  private nextVehicleId = 1;
  private accumulator = 0;
  private passes = 0;
  private passWindow: number[] = [];
  private statsTimer = 0;
  private spawnBudget = 0;
  private serviceTimer = 0;
  private stopsRevision = -1;
  private zones: { revision: number; mix: Map<number, ZoneMix> } | null = null;
  private recentTrips: { minutes: number; kph: number }[] = [];
  stats: Stats = emptyStats();

  constructor(seed?: number, settings: CitySettings = defaultSettings()) {
    const s = seed ?? Date.now() >>> 0;
    this.rng = new Random(s);
    this.pedestrians = new Pedestrians((s * 31 + 7) >>> 0);
    this.settings = settings;
    this.geometry = buildGeometry(this.net);
    this.router.sync(this.geometry);
    const sim = this;
    this.conditions = {
      get time() {
        return sim.time;
      },
      congestion: (roadId, dir) => sim.congestion(roadId, dir),
      speedFactor: (roadId) => {
        const road = sim.net.roads.get(roadId);
        if (!road) return 1;
        return (0.55 + 0.45 * road.quality) * (sim.repairing.has(roadId) ? 0.6 : 1) * (sim.weather.raining ? 0.85 : 1);
      },
    };
  }

  // ================================================================= time

  /** Advances by real elapsed time at the given speed. Returns the interpolation factor. */
  advance(realSeconds: number, speed: number): number {
    this.accumulator += Math.min(realSeconds, 0.25) * speed;
    let steps = 0;
    while (this.accumulator >= TICK && steps < 400) {
      this.step();
      this.accumulator -= TICK;
      steps++;
    }
    if (steps >= 400) this.accumulator = 0;
    return this.accumulator / TICK;
  }

  step(dt = TICK): void {
    this.syncGeometry();
    this.time += dt;
    this.updateClock(dt);
    this.updateWeather(dt);
    this.updateRoadMaintenance(dt);
    this.signals.step(dt, this.net, this.geometry, this.settings.defaultGreenSeconds, this.time, this.pedestrians.calls());
    this.updateServices(dt);

    for (const v of this.vehicles) {
      v.px = v.x;
      v.py = v.y;
      v.pheading = v.heading;
    }
    this.sortSegments();
    this.markYielding(dt);
    this.pedestrians.step(this, dt);
    for (const j of this.geometry.junctions.values()) {
      if (j.roundabout) this.controlRoundabout(j, dt);
      else this.controlJunction(j, dt);
    }

    // Decide.
    const accels = new Map<Vehicle, { a: number; gap: number }>();
    for (const v of this.vehicles) {
      v.age += dt;
      if (v.disabled) {
        v.disabled.remaining -= dt;
        v.v = 0;
        v.acc = 0;
        if (v.disabled.remaining <= 0) {
          v.disabled = null;
          v.crashedWith = null;
        }
        continue;
      }
      this.maybeIncident(v, dt);
      if (v.disabled) continue;
      if (!v.connector) this.considerLaneChange(v, dt);
      accels.set(v, this.decide(v));
    }

    // Move.
    const removals: Vehicle[] = [];
    const arrivals: Vehicle[] = [];
    for (const [v, { a, gap }] of accels) {
      // A driver stuck in a gridlock for a long time gives up and parks; another car appears
      // elsewhere. This keeps a dense network from freezing for good.
      if (this.move(v, a, gap, dt) || (v.waiting > 90 && v.hold === 'room')) removals.push(v);
      else if (v.target && this.reached(v)) arrivals.push(v);
    }
    for (const v of removals) this.respawn(v);
    for (const v of arrivals) this.arrive(v);
    for (const v of this.vehicles) this.updatePose(v, dt);
    this.updateStats(dt);
  }

  private updateClock(dt: number): void {
    if (!this.settings.dayNightCycle) return;
    this.timeOfDay = (this.timeOfDay + (24 * dt) / (this.settings.dayLengthMinutes * 60)) % 24;
  }

  private updateWeather(dt: number): void {
    const s = this.settings;
    const w = this.weather;
    if (s.weatherMode === 'clear') {
      w.raining = false;
      w.remaining = 0;
    } else if (s.weatherMode === 'rain') {
      w.raining = true;
      w.remaining = Infinity;
    } else if (w.raining) {
      w.remaining -= dt;
      if (w.remaining <= 0 || !Number.isFinite(w.remaining)) {
        w.raining = false;
        w.remaining = 0;
      }
    } else if (this.rng.chance((s.rainPercentPerMinute / 100 / 60) * dt)) {
      w.raining = true;
      w.remaining = s.rainSeconds * (0.6 + 0.8 * this.rng.next());
    }
    const target = w.raining ? 1 : 0;
    w.intensity += clamp(target - w.intensity, -dt / 6, dt / 6);
  }

  private updateRoadMaintenance(dt: number): void {
    for (const id of [...this.repairing]) {
      const road = this.net.roads.get(id);
      if (!road) {
        this.repairing.delete(id);
        continue;
      }
      this.net.setQualitySilently(road, road.quality + 0.04 * dt);
      if (road.quality >= 1) this.repairing.delete(id);
    }
    if (!this.settings.autoRepair) return;
    for (const road of this.net.roads.values()) if (road.quality < 0.35) this.repairing.add(road.id);
  }

  // ================================================================= geometry

  /** Rebuilds derived geometry after an edit and moves every vehicle onto the new lanes. */
  syncGeometry(): void {
    if (this.geometry.revision === this.net.geometryRevision) return;
    const old = this.vehicles.map((v) => ({ v, x: v.x, y: v.y, heading: v.heading, lane: v.lane, connector: v.connector, s: v.s }));
    this.geometry = buildGeometry(this.net);
    this.signals.sync(this.net, this.geometry);
    this.router.sync(this.geometry);
    this.stopsRevision = -1;
    this.vehicles.length = 0;
    for (const o of old) {
      const v = o.v;
      let target: { lane: Lane; s: number } | null = null;
      if (o.connector) {
        const t = o.connector.to;
        const g = this.geometry.roads.get(t.road.id);
        const lanes = g ? (t.dir === 0 ? g.forward : g.backward) : [];
        if (lanes.length && Math.abs(angleDiff(lanes[0].heading, t.heading)) < 0.1) target = { lane: lanes[Math.min(t.index, lanes.length - 1)], s: 0 };
      } else {
        const g = this.geometry.roads.get(o.lane.road.id);
        const lanes = g ? (o.lane.dir === 0 ? g.forward : g.backward) : [];
        if (lanes.length && Math.abs(angleDiff(lanes[0].heading, o.lane.heading)) < 0.1) {
          const lane = lanes[Math.min(o.lane.index, lanes.length - 1)];
          target = { lane, s: this.project(lane, o) };
        }
      }
      target ??= nearestLane(this.geometry, o, o.heading, 3);
      if (!target) continue;
      v.lane = target.lane;
      v.connector = null;
      v.tailConnector = null;
      v.s = clamp(target.s, 0, target.lane.length);
      v.lateral = 0;
      v.permit = false;
      v.next = null;
      v.exit = null;
      this.vehicles.push(v);
      target.lane.vehicles.push(v);
    }
    this.sortSegments();
    // Two vehicles may now overlap (for example after lanes were removed): keep the first.
    for (const lane of this.geometry.lanes) {
      for (let i = 1; i < lane.vehicles.length; i++) {
        const a = lane.vehicles[i - 1];
        const b = lane.vehicles[i];
        if (b.s - a.s < (a.length + b.length) / 2 + 0.5) {
          this.detach(b);
          this.vehicles.splice(this.vehicles.indexOf(b), 1);
          i--;
        }
      }
    }
    // Find every destination again on the new lanes.
    for (const v of [...this.vehicles]) {
      if (!v.target) continue;
      const t = this.relocate(v.target);
      if (t) v.target = t;
      else this.lostTarget(v);
    }
    for (const v of this.vehicles) {
      this.planRoute(v);
      this.updatePose(v, 0);
      v.px = v.x;
      v.py = v.y;
      v.pheading = v.heading;
    }
  }

  /** Maps a target onto the current geometry by its position. */
  private relocate(t: Target): Target | null {
    const hit = nearestLane(this.geometry, t, t.heading, 6);
    if (!hit) return null;
    const lanes = this.lanesOf(hit.lane);
    const lane = t.lane !== undefined ? lanes[Math.min(t.lane, lanes.length - 1)] : hit.lane;
    if (lane.length < 16) return null;
    return { ...t, roadId: lane.road.id, dir: lane.dir, s: clamp(hit.s, 8, lane.length - 3), lane: t.lane !== undefined ? lane.index : undefined };
  }

  /** The destination no longer exists or cannot be reached. */
  private lostTarget(v: Vehicle): void {
    v.target = null;
    if (v.trip) this.removeVehicle(v);
    else if (v.emergency) v.emergency = { ...v.emergency, state: 'leaving', timer: 0 };
  }

  private project(lane: Lane, p: Vec2): number {
    const dx = lane.end.x - lane.start.x;
    const dy = lane.end.y - lane.start.y;
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-9) return 0;
    return clamp(((p.x - lane.start.x) * dx + (p.y - lane.start.y) * dy) / len2, 0, 1) * lane.length;
  }

  private sortSegments(): void {
    const sortArr = (arr: Vehicle[]) => {
      // Insertion sort: the arrays are almost always already sorted.
      for (let i = 1; i < arr.length; i++) {
        const v = arr[i];
        let j = i - 1;
        while (j >= 0 && arr[j].s > v.s) {
          arr[j + 1] = arr[j];
          j--;
        }
        arr[j + 1] = v;
      }
    };
    for (const l of this.geometry.lanes) sortArr(l.vehicles);
    for (const c of this.geometry.connectors) sortArr(c.vehicles);
  }

  // ================================================================= vehicles

  /** Adds up to `count` vehicles at random free spots. Returns how many were placed. */
  addVehicles(count: number): number {
    this.syncGeometry();
    let placed = 0;
    for (let i = 0; i < count; i++) if (this.spawnOne()) placed++;
    return placed;
  }

  private pickKind(): VehicleKind {
    const kinds = Object.keys(VEHICLE_SPECS) as VehicleKind[];
    return this.rng.weighted(kinds, (k) => VEHICLE_SPECS[k].weight) ?? 'car';
  }

  private spawnOne(): Vehicle | null {
    if (this.settings.trafficMode === 'trips') return this.spawnTrip();
    const lanes = this.geometry.lanes.filter((l) => l.length > 14);
    if (!lanes.length) return null;
    const kind = this.pickKind();
    for (let attempt = 0; attempt < 40; attempt++) {
      const lane = this.rng.weighted(lanes, (l) => l.length)!;
      const v = this.placeFree(lane, kind);
      if (v) return v;
    }
    return null;
  }

  private colorFor(kind: VehicleKind): string {
    if (kind === 'taxi') return '#f6c90e';
    if (kind === 'bus') return this.rng.pick(['#d64541', '#2f80c9', '#e8a33d', '#3a9d5d']);
    if (kind === 'ambulance') return '#f4f6f8';
    return this.rng.pick(CAR_COLORS);
  }

  /**
   * Puts a new vehicle on a lane at a random free spot between `from` and `to` (defaults: the whole
   * lane). `setup` runs before the vehicle plans its route.
   */
  private placeFree(lane: Lane, kind: VehicleKind, opts: { from?: number; to?: number; color?: string; setup?: (v: Vehicle) => void } = {}): Vehicle | null {
    const len = VEHICLE_SPECS[kind].length;
    if (lane.length < len + 6) return null;
    if (lane.reserved && kind !== 'bus' && kind !== 'ambulance') return null;
    const lo = Math.max(len / 2 + 2, opts.from ?? 0);
    const hi = Math.min(lane.length - len / 2 - 4, opts.to ?? Infinity);
    if (hi <= lo) return null;
    const s = this.rng.range(lo, hi);
    for (const o of lane.vehicles) {
      const d = o.s - s;
      if (Math.abs(d) < (o.length + len) / 2 + 4) return null;
      // Do not appear right in front of a fast vehicle.
      if (d < 0 && -d - (o.length + len) / 2 < o.v * 1.6 + 4) return null;
    }
    const v = new Vehicle(this.nextVehicleId++, kind, opts.color ?? this.colorFor(kind), lane, s, () => this.rng.next());
    v.v = this.desiredSpeed(v) * 0.5;
    lane.vehicles.push(v);
    this.vehicles.push(v);
    this.sortSegments();
    opts.setup?.(v);
    this.planRoute(v);
    this.updatePose(v, 0);
    v.px = v.x;
    v.py = v.y;
    v.pheading = v.heading;
    return v;
  }

  // ================================================================= trips, buses, ambulances

  /** Land use of every road, rebuilt with the geometry. */
  zoneMap(): Map<number, ZoneMix> {
    if (!this.zones || this.zones.revision !== this.geometry.revision) this.zones = { revision: this.geometry.revision, mix: zoneMix(this.geometry) };
    return this.zones.mix;
  }

  private targetAt(lane: Lane, s: number, stop: boolean, laneIndex?: number): Target {
    const p = lanePoint(lane, s);
    return { roadId: lane.road.id, dir: lane.dir, s, stop, lane: laneIndex, x: p.x, y: p.y, heading: lane.heading };
  }

  /** Starts a trip: from a road where people live to one where they work, shop or live. */
  private spawnTrip(purpose?: Purpose): Vehicle | null {
    const dirs = this.router.directions;
    if (!dirs.length) return null;
    const zones = this.zoneMap();
    const profile = demandProfile(this.timeOfDay);
    const why = purpose ?? this.rng.weighted(['toWork', 'toHome', 'errand'] as Purpose[], (p) => profile[p])!;
    for (let attempt = 0; attempt < 8; attempt++) {
      const from = this.rng.weighted(dirs, (d) => endWeight(zones.get(d.roadId), d.lanes[0].length, 'origin', why))!;
      const to = this.rng.weighted(dirs, (d) => endWeight(zones.get(d.roadId), d.lanes[0].length, 'destination', why))!;
      if (from === to || to.lanes[0].length < 20) continue;
      if (!Number.isFinite(this.router.timeTo(from, to, this.conditions))) continue;
      const lanes = from.lanes.filter((l) => !l.reserved);
      if (!lanes.length) continue;
      const lane = this.rng.pick(lanes);
      const destLane = to.lanes[0];
      const target = this.targetAt(destLane, this.rng.range(10, destLane.length - 6), false);
      const v = this.placeFree(lane, this.pickKind(), {
        setup: (veh) => {
          veh.target = target;
          veh.trip = { purpose: why, start: this.time, startOdometer: 0 };
        },
      });
      if (v) return v;
    }
    return null;
  }

  /** Keeps the population of trip vehicles in line with the time of day. */
  private updateTrips(dt: number): void {
    if (this.settings.trafficMode !== 'trips') {
      this.spawnBudget = 0;
      return;
    }
    const goal = this.settings.tripVehicles * demandProfile(this.timeOfDay).total;
    let current = 0;
    for (const v of this.vehicles) if (!v.service && !v.emergency) current++;
    const deficit = goal - current;
    if (deficit <= 0) {
      this.spawnBudget = 0;
      return;
    }
    this.spawnBudget = Math.min(this.spawnBudget + Math.min(deficit / 5, 12) * dt, 4);
    while (this.spawnBudget >= 1) {
      this.spawnBudget--;
      this.spawnTrip();
    }
  }

  private updateServices(dt: number): void {
    this.updateTrips(dt);
    for (const v of this.vehicles) {
      if (v.service && v.service.dwell > 0) {
        v.service.dwell -= dt;
        if (v.service.dwell <= 0) {
          v.service.dwell = 0;
          const line = this.net.lines.get(v.service.line);
          if (line) v.service.stop = (v.service.stop + 1) % line.stops.length;
          this.aimBus(v);
        }
      }
      const call = v.emergency;
      if (call) {
        call.timer += dt;
        const victim = this.vehicles.find((o) => o.id === call.incident);
        if (call.state === 'responding' && (!victim || !victim.disabled)) {
          call.state = 'leaving';
          call.timer = 0;
          v.target = null;
          this.planRoute(v);
        } else if (call.state === 'onScene' && call.timer >= ON_SCENE) {
          for (const o of this.vehicles) {
            if (o.id === call.incident || o.crashedWith === call.incident) if (o.disabled) o.disabled.remaining = Math.min(o.disabled.remaining, 0.5);
          }
          call.state = 'leaving';
          call.timer = 0;
          v.target = null;
          this.planRoute(v);
        }
      }
    }
    // Ambulances that have left the scene drive off the map after a while.
    for (const v of [...this.vehicles]) if (v.emergency?.state === 'leaving' && v.emergency.timer > 35 && !v.connector) this.removeVehicle(v);
    this.serviceTimer -= dt;
    if (this.serviceTimer > 0) return;
    this.serviceTimer = 1;
    this.updateTransit();
  }

  /** Bus stops resolved onto lanes (cached until the network changes). */
  refreshStops(): void {
    if (this.stopsRevision === this.net.revision) return;
    this.stopsRevision = this.net.revision;
    this.stopPlaces = new Map();
    for (const stop of this.net.stops.values()) this.stopPlaces.set(stop.id, this.placeStop(stop));
  }

  /** The kerbside lane spot of a bus stop. */
  placeStop(stop: BusStop): Target | null {
    const hit = nearestLane(this.geometry, stop, stop.heading, 8);
    if (!hit) return null;
    const lane = this.lanesOf(hit.lane)[0];
    if (lane.length < 24) return null;
    return this.targetAt(lane, clamp(hit.s, 14, lane.length - 4), true, 0);
  }

  /** Runs the right number of buses on every line. */
  private updateTransit(): void {
    this.refreshStops();
    const byLine = new Map<number, Vehicle[]>();
    for (const v of this.vehicles) {
      if (!v.service) continue;
      const line = this.net.lines.get(v.service.line);
      if (!line) {
        this.removeVehicle(v);
        continue;
      }
      if (!byLine.has(line.id)) byLine.set(line.id, []);
      byLine.get(line.id)!.push(v);
    }
    for (const line of this.net.lines.values()) {
      const buses = byLine.get(line.id) ?? [];
      for (const b of buses.splice(line.buses)) this.removeVehicle(b);
      for (const b of buses) {
        if (b.service!.stop >= line.stops.length) b.service!.stop = 0;
        if (b.service!.dwell <= 0 && !b.target) this.aimBus(b);
      }
      // Start missing buses at the stops, spread along the line.
      for (let k = buses.length; k < line.buses; k++) {
        const i = Math.floor((k * line.stops.length) / Math.max(1, line.buses)) % line.stops.length;
        const place = this.stopPlaces.get(line.stops[i]);
        if (!place) continue;
        const lane = this.laneAt(place);
        if (!lane) continue;
        const bus = this.placeFree(lane, 'bus', {
          from: Math.max(0, place.s - 70),
          to: place.s - 8,
          color: line.color,
          setup: (v) => {
            v.service = { line: line.id, stop: i, dwell: 0, passengers: Math.floor(this.rng.range(3, 25)) };
            v.target = place;
          },
        });
        if (!bus) break;
      }
    }
  }

  laneAt(t: { roadId: number; dir: 0 | 1; lane?: number }): Lane | undefined {
    const g = this.geometry.roads.get(t.roadId);
    const lanes = g ? (t.dir === 0 ? g.forward : g.backward) : [];
    return lanes[Math.min(t.lane ?? 0, lanes.length - 1)];
  }

  /** Points a bus at the next stop it can reach. */
  private aimBus(v: Vehicle): void {
    const sv = v.service!;
    const line = this.net.lines.get(sv.line);
    v.target = null;
    if (!line) return;
    this.refreshStops();
    for (let k = 0; k < line.stops.length; k++) {
      const place = this.stopPlaces.get(line.stops[sv.stop]);
      if (place) {
        v.target = place;
        break;
      }
      sv.stop = (sv.stop + 1) % line.stops.length;
    }
    if (!v.connector) this.planRoute(v);
  }

  /** Sends an ambulance to a crashed vehicle. */
  private dispatchAmbulance(victim: Vehicle): void {
    if (!this.settings.emergencyServices || victim.connector) return;
    if (this.vehicles.some((o) => o.emergency && o.emergency.state !== 'leaving' && (o.emergency.incident === victim.id || o.emergency.incident === victim.crashedWith))) return;
    const lane = victim.lane;
    const s = victim.s - victim.length / 2 - 2.5;
    if (s < 6) return;
    const target = this.targetAt(lane, s, true, lane.index);
    const candidates = this.geometry.lanes.filter((l) => l.length > 30);
    for (let attempt = 0; attempt < 25 && candidates.length; attempt++) {
      const from = this.rng.weighted(candidates, (l) => {
        const d = dist(l.start, victim);
        return d > 140 && d < 700 ? l.length : l.length * 0.02;
      })!;
      const same = from.road.id === lane.road.id && from.dir === lane.dir;
      if (!same && !Number.isFinite(this.router.timeTo({ roadId: from.road.id, dir: from.dir }, target, this.conditions))) continue;
      const amb = this.placeFree(from, 'ambulance', {
        to: same ? s - 25 : undefined,
        setup: (v) => {
          v.target = target;
          v.emergency = { incident: victim.id, state: 'responding', timer: 0 };
        },
      });
      if (amb) return;
    }
  }

  /** Whether a vehicle with a target has got there. */
  private reached(v: Vehicle): boolean {
    const t = v.target!;
    if (v.connector || v.lane.road.id !== t.roadId || v.lane.dir !== t.dir) return false;
    const front = v.s + v.length / 2;
    if (!t.stop) return front >= t.s;
    if (t.lane !== undefined && v.lane.index !== t.lane) return false;
    if (v.emergency) return v.v < 0.5 && front > t.s - 9 && front < t.s + 3;
    return v.v < 0.4 && Math.abs(front - t.s) < 3.5;
  }

  private arrive(v: Vehicle): void {
    if (v.trip) {
      const minutes = (this.time - v.trip.start) / 60;
      const kph = minutes > 0 ? (v.odometer / 1000) / (minutes / 60) : 0;
      this.recentTrips.push({ minutes, kph });
      if (this.recentTrips.length > 120) this.recentTrips.shift();
      this.stats.tripsDone++;
      this.removeVehicle(v);
      return;
    }
    if (v.service) {
      v.target = null;
      v.service.dwell = DWELL * (0.8 + 0.4 * this.rng.next());
      v.service.passengers = clamp(v.service.passengers + Math.round(this.rng.range(-6, 7)), 0, 60);
      return;
    }
    if (v.emergency) {
      v.target = null;
      v.emergency.state = 'onScene';
      v.emergency.timer = 0;
      return;
    }
    v.target = null;
  }

  /** Vehicles in front of an ambulance on its call pull over to let it pass. */
  private markYielding(dt: number): void {
    const passing = new Set<Vehicle>();
    for (const v of this.vehicles) v.yielding = false;
    for (const a of this.vehicles) {
      if (!a.siren) continue;
      const lane = a.connector ? a.connector.to : a.lane;
      const base = a.connector ? -(a.connector.length - a.s) : a.s;
      for (const l of this.lanesOf(lane)) {
        for (const o of l.vehicles) {
          if (o === a || o.siren) continue;
          const d = o.s - base;
          if (d > -12 && d < 70) {
            o.yielding = true;
            if (l === lane && Math.abs(d) < 12 && o.shoulder > 0.5) passing.add(a);
          }
        }
      }
    }
    for (const v of this.vehicles) {
      const want = v.yielding && !v.disabled ? 1.1 : passing.has(v) ? -0.9 : 0;
      const step = 1.2 * dt;
      v.shoulder = Math.abs(want - v.shoulder) <= step ? want : v.shoulder + Math.sign(want - v.shoulder) * step;
    }
  }

  /** A vehicle stopped on purpose or by an incident, which others should drive around. */
  private blocking(v: Vehicle): boolean {
    return v.disabled !== null || (v.service !== null && v.service.dwell > 0) || v.emergency?.state === 'onScene';
  }

  /** Places a vehicle at an exact spot (used by tests and tools). */
  placeVehicle(lane: Lane, s: number, options: { kind?: VehicleKind; speed?: number; color?: string } = {}): Vehicle {
    this.syncGeometry();
    const kind = options.kind ?? 'car';
    const v = new Vehicle(this.nextVehicleId++, kind, options.color ?? CAR_COLORS[0], lane, s, () => 0.5);
    v.v = options.speed ?? 0;
    insertSorted(lane.vehicles, v);
    this.vehicles.push(v);
    this.planRoute(v);
    this.updatePose(v, 0);
    return v;
  }

  removeVehicle(v: Vehicle): void {
    const i = this.vehicles.indexOf(v);
    if (i < 0) return;
    this.detach(v);
    this.vehicles.splice(i, 1);
  }

  clearVehicles(): void {
    for (const v of [...this.vehicles]) this.removeVehicle(v);
  }

  /** A vehicle that reached a dead end with nowhere to go leaves the map and another appears. */
  private respawn(v: Vehicle): void {
    this.removeVehicle(v);
    // Trips are replaced by the demand model, buses by their line, ambulances not at all.
    if (this.settings.trafficMode === 'wander' && !v.service && !v.emergency) this.spawnOne();
  }

  private detach(v: Vehicle): void {
    const remove = (arr: Vehicle[]) => {
      const k = arr.indexOf(v);
      if (k >= 0) arr.splice(k, 1);
    };
    remove(v.lane.vehicles);
    if (v.connector) remove(v.connector.vehicles);
  }

  vehicleAt(p: Vec2, tolerance = 1): Vehicle | undefined {
    let best: Vehicle | undefined;
    let bestD = Infinity;
    for (const v of this.vehicles) {
      const dx = p.x - v.x;
      const dy = p.y - v.y;
      const c = Math.cos(-v.heading);
      const s = Math.sin(-v.heading);
      const lx = dx * c - dy * s;
      const ly = dx * s + dy * c;
      if (Math.abs(lx) <= v.length / 2 + tolerance && Math.abs(ly) <= v.width / 2 + tolerance) {
        const d = Math.hypot(dx, dy);
        if (d < bestD) {
          bestD = d;
          best = v;
        }
      }
    }
    return best;
  }

  // ================================================================= routing

  /** Picks where to go at the end of the current lane, and the connector to get there. */
  planRoute(v: Vehicle): void {
    v.permit = false;
    if (v.target && this.routeTo(v)) return;
    const lane = v.lane;
    const siblings = lane.approach?.lanes ?? [lane];
    const exits = new Map<string, { roadId: number; dir: 0 | 1; turn: Connector['turn'] }>();
    for (const l of siblings) for (const c of l.out) exits.set(`${c.to.road.id}:${c.to.dir}`, { roadId: c.to.road.id, dir: c.to.dir, turn: c.turn });
    const options = [...exits.values()];
    if (!options.length) {
      v.exit = null;
      v.next = null;
      return;
    }
    const weight = (o: { roadId: number; dir: 0 | 1; turn: string }) => turnWeight(o.turn) / (1 + 4 * this.congestion(o.roadId, o.dir));
    const choice = this.rng.weighted(options, weight)!;
    v.exit = { roadId: choice.roadId, dir: choice.dir };
    v.next = this.connectorFor(lane, v.exit.roadId, v.exit.dir);
  }

  /** Follows the fastest route to the vehicle's target. Returns false if there is none. */
  private routeTo(v: Vehicle): boolean {
    const t = v.target!;
    const lane = v.lane;
    const here = { roadId: lane.road.id, dir: lane.dir };
    const onTarget = here.roadId === t.roadId && here.dir === t.dir;
    const exit = this.router.nextExit(here, t, this.conditions, onTarget);
    if (!exit) {
      if (onTarget && !lane.out.length) return false;
      if (onTarget) return false;
      if (v.service) {
        // Skip a stop that cannot be reached from here.
        const line = this.net.lines.get(v.service.line);
        if (line && line.stops.length > 1) v.service.stop = (v.service.stop + 1) % line.stops.length;
        const next = line ? this.stopPlaces.get(line.stops[v.service.stop]) : null;
        v.target = next ?? null;
        return false;
      }
      this.lostTarget(v);
      return false;
    }
    v.exit = exit;
    v.next = this.connectorFor(lane, exit.roadId, exit.dir);
    return true;
  }

  /** Share of a road direction occupied by vehicles, 0..1. */
  congestion(roadId: number, dir: 0 | 1): number {
    const g = this.geometry.roads.get(roadId);
    const lanes = g ? (dir === 0 ? g.forward : g.backward) : [];
    if (!lanes.length || lanes[0].length <= 0) return 0;
    let used = 0;
    for (const l of lanes) for (const v of l.vehicles) used += v.length + 2.5;
    return clamp(used / (lanes[0].length * lanes.length), 0, 1);
  }

  private connectorFor(lane: Lane, roadId: number, dir: 0 | 1): Connector | null {
    return lane.out.find((c) => c.to.road.id === roadId && c.to.dir === dir) ?? null;
  }

  /** Gives up on the planned exit and takes whatever the current lane offers. */
  private replanFromLane(v: Vehicle): void {
    if (!v.lane.out.length) {
      v.next = null;
      return;
    }
    const c = this.rng.weighted(v.lane.out, (o) => turnWeight(o.turn) / (1 + 4 * this.congestion(o.to.road.id, o.to.dir)))!;
    v.next = c;
    v.exit = { roadId: c.to.road.id, dir: c.to.dir };
    v.permit = false;
  }

  // ================================================================= driving

  desiredSpeed(v: Vehicle): number {
    const road = v.connector ? v.connector.to.road : v.lane.road;
    let kph = road.speedLimit * (0.55 + 0.45 * road.quality);
    if (this.weather.raining) kph -= RAIN_SPEED_PENALTY_KPH;
    if (this.repairing.has(road.id)) kph *= 0.6;
    let speed = Math.max(kphToMps(Math.max(kph, 10)) * v.speedFactor, 2);
    if (v.connector) speed = Math.min(speed, v.connector.speed * (v.siren ? 1.2 : 1));
    if (v.yielding) speed = Math.min(speed, 3.5);
    return speed;
  }

  /** The nearest obstacle ahead of the vehicle: another vehicle or a stop line. */
  leader(v: Vehicle): Leader {
    let lead = this.leaderAhead(v);
    // A bus stop or an accident scene on this lane.
    const t = v.target;
    if (t?.stop && !v.connector && v.lane.road.id === t.roadId && v.lane.dir === t.dir && (t.lane === undefined || t.lane === v.lane.index)) {
      const gap = t.s + v.minGap - (v.s + v.length / 2);
      if (gap > -1 && gap < lead.gap) lead = { gap: Math.max(gap, 0), speed: 0, vehicle: null };
    }
    // Other vehicles circulating on a roundabout.
    const c = v.connector ?? (v.permit ? v.next : null);
    if (c?.ring) {
      const ring = this.ringLeader(v, c, v.connector ? v.s : v.s - v.lane.length);
      if (ring && ring.gap < lead.gap) lead = ring;
    }
    return lead;
  }

  private leaderAhead(v: Vehicle): Leader {
    const front = v.length / 2;
    // An ambulance on a call passes vehicles that have pulled over.
    const skip = v.siren ? (o: Vehicle) => o.yielding && o.shoulder > 0.6 : null;
    if (v.connector) {
      const c = v.connector;
      const ahead = nextOnSegment(c.vehicles, v, skip);
      if (ahead) return { gap: ahead.s - v.s - (ahead.length + v.length) / 2, speed: ahead.v, vehicle: ahead };
      const tail = firstOn(c.to.vehicles, skip);
      if (tail) return { gap: c.length - v.s - front + tail.s - tail.length / 2, speed: tail.v, vehicle: tail };
      return { gap: Infinity, speed: 0, vehicle: null };
    }
    const lane = v.lane;
    const ahead = nextOnSegment(lane.vehicles, v, skip);
    if (ahead) return { gap: ahead.s - v.s - (ahead.length + v.length) / 2, speed: ahead.v, vehicle: ahead };
    const toEnd = lane.length - v.s - front;
    if (!v.next) {
      // A one-way street ending nowhere: the vehicle drives off the map at its end. Otherwise the
      // vehicle has not settled on a movement yet and waits at the stop line.
      if (!lane.out.length) return { gap: Infinity, speed: 0, vehicle: null };
      return { gap: toEnd - 0.3, speed: 0, vehicle: null };
    }
    if (!v.permit) return { gap: toEnd - 0.3, speed: 0, vehicle: null };
    const c = v.next;
    const inside = c.vehicles[0];
    if (inside) return { gap: toEnd + inside.s - inside.length / 2, speed: inside.v, vehicle: inside };
    const tail = firstOn(c.to.vehicles, skip);
    if (tail) return { gap: toEnd + c.length + tail.s - tail.length / 2, speed: tail.v, vehicle: tail };
    return { gap: Infinity, speed: 0, vehicle: null };
  }

  /**
   * The nearest vehicle ahead on a roundabout among those on other movements: movements share the
   * entry curve of their lane, the circulating carriageway and the exit curve of their exit, so
   * each one has to look at the others. `s` is the vehicle's distance along `c` (negative while it
   * is still on the approach lane).
   */
  private ringLeader(v: Vehicle, c: Connector, s: number): Leader | null {
    const j = this.geometry.junctions.get(c.node);
    const r = c.ring!;
    if (!j) return null;
    const R = r.radius;
    const twoPi = Math.PI * 2;
    const mod = (a: number) => ((a % twoPi) + twoPi) % twoPi;
    const myAngle = s >= r.start ? ringAngle(c, s) : r.enter;
    const before = Math.max(0, r.start - s);
    let best: Leader | null = null;
    for (const o of j.connectors) {
      if (o === c || !o.ring) continue;
      for (const w of o.vehicles) {
        if (w === v) continue;
        let ahead: number | null = null;
        if (w.s < o.ring.start) {
          if (o.from === c.from) ahead = w.s - s;
          else if (o.ring.start - w.s < 7 && o.from.approach !== c.from.approach) {
            // About to merge: treat it as already on the ring, a little upstream of its entry.
            const angle = o.ring.enter + (o.ring.start - w.s) / R;
            ahead = before + R * mod(myAngle - angle);
            if (ahead > r.end - s + 0.5 || ahead > R * Math.PI) ahead = null;
          }
        } else if (w.s <= o.ring.end) {
          ahead = before + R * mod(myAngle - ringAngle(o, w.s));
          if (ahead > r.end - s + 0.5) ahead = null;
          else if (ahead < 0.3 && w.id > v.id) ahead = null;
        } else if (o.to === c.to) {
          ahead = r.end - s + (w.s - o.ring.end);
        }
        if (ahead === null || ahead < -0.01) continue;
        const gap = ahead - (v.length + w.length) / 2;
        if (!best || gap < best.gap) best = { gap, speed: w.v, vehicle: w };
      }
    }
    return best;
  }

  /** Intelligent Driver Model acceleration. */
  idm(v: Vehicle, v0: number, gap: number, leaderSpeed: number): number {
    const speed = v.v;
    const wet = this.weather.raining;
    const T = v.headway * (wet ? 1.35 : 1);
    const b = v.decel / (wet ? 1.2 : 1);
    const free = 1 - Math.pow(speed / Math.max(v0, 0.1), 4);
    if (!Number.isFinite(gap) || gap > LOOKAHEAD) return v.accel * free;
    const dv = speed - leaderSpeed;
    const sStar = v.minGap + Math.max(0, speed * T + (speed * dv) / (2 * Math.sqrt(v.accel * b)));
    const g = Math.max(gap, 0.05);
    return v.accel * (free - (sStar / g) * (sStar / g));
  }

  private decide(v: Vehicle): { a: number; gap: number } {
    if ((v.service && v.service.dwell > 0) || v.emergency?.state === 'onScene') {
      // Standing at a bus stop or at an accident.
      v.braking = true;
      return { a: v.v > 0.05 ? -4 : 0, gap: Infinity };
    }
    const v0 = this.desiredSpeed(v);
    const lead = this.leader(v);
    let a = this.idm(v, v0, lead.gap, lead.speed);
    // Slow down in time for the turn ahead.
    if (!v.connector && v.next && v.permit) {
      const d = Math.max(v.lane.length - v.s - v.length / 2, 0.5);
      const vt = Math.min(v.next.speed, v0);
      if (v.v > vt) a = Math.min(a, ((vt * vt - v.v * v.v) / (2 * d)) * 1.1);
    }
    a = clamp(a, -EMERGENCY_DECEL, v.accel);
    v.braking = a < -0.6 || (v.v < 0.3 && lead.gap < 8);
    return { a, gap: lead.gap };
  }

  /** Integrates one step. Returns true when the vehicle should leave the map. */
  private move(v: Vehicle, a: number, gap: number, dt: number): boolean {
    const v1 = Math.max(0, v.v + a * dt);
    let ds = v1 === 0 && a < 0 ? Math.min((v.v * v.v) / (2 * -a), v.v * dt) : v.v * dt + 0.5 * a * dt * dt;
    ds = Math.max(0, ds);
    // Never drive into whatever is ahead, whatever the model says.
    if (Number.isFinite(gap)) ds = Math.min(ds, Math.max(0, gap - 0.05));
    v.acc = a;
    v.v = ds === 0 && a < 0 ? 0 : v1;
    v.s += ds;
    v.odometer += ds;
    if (v.laneChangeCooldown > 0) v.laneChangeCooldown -= dt;
    if (v.lateral !== 0) {
      const step = LANE_CHANGE_SPEED * dt;
      v.lateral = Math.abs(v.lateral) <= step ? 0 : v.lateral - Math.sign(v.lateral) * step;
    }
    // The lane starts at the edge of the crossing zone, so a tail within two metres of the lane
    // start is on the zebra, clear of the paths through the junction.
    if (v.tailConnector && !v.connector && v.s - v.length / 2 > -2) v.tailConnector = null;

    // Cross segment boundaries.
    for (let guard = 0; guard < 3; guard++) {
      if (!v.connector) {
        if (v.s < v.lane.length) break;
        if (!v.next || !v.permit) {
          if (v.lane.out.length === 0) return true;
          v.s = v.lane.length;
          break;
        }
        // Enter the junction.
        const c = v.next;
        this.wear(v.lane);
        v.s -= v.lane.length;
        remove(v.lane.vehicles, v);
        v.connector = c;
        c.vehicles.unshift(v);
        v.permit = false;
        v.waiting = 0;
        this.countPass();
      } else {
        const c = v.connector;
        if (v.s < c.length) break;
        v.s -= c.length;
        remove(c.vehicles, v);
        v.connector = null;
        v.tailConnector = c;
        v.lane = c.to;
        c.to.vehicles.unshift(v);
        v.lateral = 0;
        this.planRoute(v);
      }
    }
    return false;
  }

  private wear(lane: Lane): void {
    if (!this.settings.roadWear) return;
    const road = lane.road;
    this.net.setQualitySilently(road, road.quality - (this.weather.raining ? WET_WEAR_PER_PASS : DRY_WEAR_PER_PASS));
  }

  private countPass(): void {
    this.passes++;
  }

  // ================================================================= lane changes

  private considerLaneChange(v: Vehicle, dt: number): void {
    v.laneChangeTimer -= dt;
    if (v.laneChangeCooldown > 0 || v.laneChangeTimer > 0) return;
    v.laneChangeTimer = 0.4 + 0.2 * ((v.id * 7) % 5) / 5;
    const lane = v.lane;
    const toEnd = lane.length - v.s;
    if (lane.count < 2) {
      if (!v.next && v.exit && toEnd < 25) this.replanFromLane(v);
      return;
    }
    const siblings = lane.approach?.lanes ?? this.lanesOf(lane);
    const leads = (l: Lane) => !v.exit || l.out.length === 0 || l.out.some((c) => c.to.road.id === v.exit!.roadId && c.to.dir === v.exit!.dir);
    // Bus lanes: others may only use them just before turning right where no other lane turns.
    const onlyBusLaneLeads = siblings.every((l) => l.reserved || !leads(l));
    const permitted = (l: Lane) => !l.reserved || v.isBus || (onlyBusLaneLeads && toEnd < 45);
    const routeOk = (l: Lane) => leads(l) && permitted(l);
    const near = v.s < 3 || toEnd < 6 + v.length / 2;

    // A bus stop or an accident ahead on this road: get into its lane and stay there.
    const t = v.target;
    if (t?.lane !== undefined && t.roadId === lane.road.id && t.dir === lane.dir && v.s + v.length / 2 < t.s) {
      if (lane.index !== t.lane) {
        const step = siblings[lane.index + Math.sign(t.lane - lane.index)];
        const urgency = clamp(1 - (t.s - v.s) / 120, 0, 1);
        if (step && !near) this.tryChangeTo(v, step, -2.5 - 4 * urgency);
      }
      return;
    }

    // Make way for an ambulance coming up behind in this lane.
    if (v.yielding && !near) {
      const siren = lane.vehicles.some((o) => o.siren && o.s < v.s);
      if (siren) {
        for (const o of [siblings[lane.index - 1], siblings[lane.index + 1]]) if (o && this.tryChangeTo(v, o, -3.5)) return;
      }
    }

    // Mandatory: the lane does not lead where the driver wants to go, or is a bus lane.
    if (!routeOk(lane) && (v.exit || !permitted(lane))) {
      if (near || toEnd < 12) {
        if (leads(lane)) return;
        this.replanFromLane(v);
        return;
      }
      const ok = siblings.filter(routeOk);
      if (!ok.length) {
        // Only the bus lane turns there: wait until close enough to use it.
        if (siblings.some(leads) && permitted(lane)) return;
        if (!leads(lane)) this.replanFromLane(v);
        return;
      }
      const target = ok.reduce((best, l) => (Math.abs(l.index - lane.index) < Math.abs(best.index - lane.index) ? l : best));
      const step = siblings[lane.index + Math.sign(target.index - lane.index)];
      const urgency = clamp(1 - toEnd / 120, 0, 1);
      if (step) this.tryChangeTo(v, step, -2.5 - 3.5 * urgency);
      return;
    }
    if (near) return;

    const lead = this.leader(v);
    // A disabled vehicle or a bus at a stop ahead: pull out around it.
    if (lead.vehicle && this.blocking(lead.vehicle) && lead.gap < 35) {
      const options = [siblings[lane.index + 1], siblings[lane.index - 1]].filter((l) => l && (!l.reserved || v.isBus || l.index > 0)) as Lane[];
      options.sort((x, y) => Number(routeOk(y)) - Number(routeOk(x)));
      for (const o of options) if (this.tryChangeTo(v, o, -4)) return;
      return;
    }

    // Discretionary: overtake a slower vehicle (a simplified MOBIL rule).
    const eagerness = this.settings.laneChangeEagerness;
    if (eagerness <= 0 || !lead.vehicle || lead.gap > 50) return;
    const v0 = this.desiredSpeed(v);
    if (lead.speed > v0 * 0.8) return;
    const current = this.idm(v, v0, lead.gap, lead.speed);
    const threshold = 0.2 + (1 - eagerness) * 0.8;
    for (const o of [siblings[lane.index + 1], siblings[lane.index - 1]]) {
      if (!o || !permitted(o) || (!routeOk(o) && toEnd < 150)) continue;
      const newLead = this.leaderInLane(o, v);
      const gain = this.idm(v, v0, newLead.gap, newLead.speed) - current;
      if (gain > threshold && this.tryChangeTo(v, o, -2)) return;
    }
  }

  private lanesOf(lane: Lane): Lane[] {
    const g = this.geometry.roads.get(lane.road.id);
    return g ? (lane.dir === 0 ? g.forward : g.backward) : [lane];
  }

  private leaderInLane(lane: Lane, v: Vehicle): Leader {
    let best: Vehicle | null = null;
    for (const o of lane.vehicles) if (o.s > v.s && (!best || o.s < best.s)) best = o;
    if (!best) return { gap: Infinity, speed: 0, vehicle: null };
    return { gap: best.s - v.s - (best.length + v.length) / 2, speed: best.v, vehicle: best };
  }

  /** Changes lane if the gap is acceptable. `safeDecel` is the harshest braking imposed on the new follower. */
  private tryChangeTo(v: Vehicle, target: Lane, safeDecel: number): boolean {
    let lead: Vehicle | null = null;
    let follow: Vehicle | null = null;
    for (const o of target.vehicles) {
      if (o.s >= v.s && (!lead || o.s < lead.s)) lead = o;
      if (o.s < v.s && (!follow || o.s > follow.s)) follow = o;
    }
    if (lead) {
      const gap = lead.s - v.s - (lead.length + v.length) / 2;
      if (gap < 1.5) return false;
      if (this.idm(v, this.desiredSpeed(v), gap, lead.v) < safeDecel) return false;
    }
    if (follow) {
      const gap = v.s - follow.s - (follow.length + v.length) / 2;
      if (gap < 1.5) return false;
      if (this.idm(follow, this.desiredSpeed(follow), gap, v.v) < safeDecel) return false;
    }
    // Also stay clear of whoever is just coming out of the junction onto the target lane.
    if (v.s < 12) {
      const j = this.geometry.junctions.get(target.from);
      if (j?.connectors.some((c) => c.to === target && c.vehicles.length)) return false;
    }
    remove(v.lane.vehicles, v);
    v.lateral += v.lane.offset - target.offset;
    v.lane = target;
    insertSorted(target.vehicles, v);
    v.laneChangeCooldown = 3;
    v.permit = false;
    v.next = v.exit ? this.connectorFor(target, v.exit.roadId, v.exit.dir) : null;
    if (!v.next && target.out.length && !v.exit) this.replanFromLane(v);
    return true;
  }

  // ================================================================= junctions

  /**
   * Hands out permissions to enter a junction.
   *
   * A vehicle may enter when its light allows it, no conflicting movement is occupied or already
   * granted, there is room behind the junction (so it never blocks the box), and it does not have to
   * give way: to the right at an uncontrolled junction, and to oncoming traffic when turning left.
   * If everybody waits for everybody (the original's four-way deadlock), the vehicle that has
   * waited longest goes first.
   */
  private controlJunction(j: Junction, dt: number): void {
    if (!j.connectors.length) return;
    const reserved = new Set<Connector>();
    for (const c of j.connectors) if (c.vehicles.length) reserved.add(c);
    for (const ap of j.approaches) {
      for (const lane of ap.lanes) {
        for (const o of lane.vehicles) {
          if (o.tailConnector && o.tailConnector.node === j.node.id) reserved.add(o.tailConnector);
        }
      }
    }
    // Vehicles leaving the junction whose tail is still inside.
    for (const c of j.connectors) for (const o of c.to.vehicles) if (o.tailConnector === c) reserved.add(c);

    type Cand = { v: Vehicle; c: Connector; toEnd: number; signalOk: boolean; had: boolean };
    const cands: Cand[] = [];
    const signals = j.node.control === 'signals';
    const walkers = this.pedestrians.blockedRoads(j.node.id, signals);
    for (const ap of j.approaches) {
      const color = this.signals.colorFor(ap);
      for (const lane of ap.lanes) {
        const v = lane.vehicles[lane.vehicles.length - 1];
        if (!v || v.disabled) continue;
        if (!v.next) {
          v.permit = false;
          continue;
        }
        const toEnd = lane.length - v.s - v.length / 2;
        const brakingDistance = (v.v * v.v) / (2 * 6);
        // Committed: too close and too fast to stop. Keep the permission.
        if (v.permit && toEnd < brakingDistance + 0.5) {
          reserved.add(v.next);
          continue;
        }
        if (toEnd > Math.max(APPROACH_ZONE, brakingDistance + 15)) {
          v.permit = false;
          continue;
        }
        let signalOk = true;
        if (signals && color) {
          // A left-turner who has been waiting at the line for a gap in oncoming traffic clears the
          // junction at the end of its phase, once oncoming traffic has stopped.
          const st = this.signals.state(j.node.id);
          const endOfPhase = color === 'yellow' || (st?.stage === 'allRed' && st.phase === ap.phase);
          const sneaker = endOfPhase && (v.next.turn === 'L' || v.next.turn === 'U') && v.hold !== 'room' && v.waiting > 2 && toEnd < 4;
          if (color === 'red') signalOk = sneaker;
          else if (color === 'yellow') signalOk = (v.permit && toEnd < (v.v * v.v) / (2 * v.decel) + 1) || sneaker;
        }
        // An ambulance on a call crosses on red, carefully.
        if (v.siren) signalOk = true;
        cands.push({ v, c: v.next, toEnd, signalOk, had: v.permit });
      }
    }
    if (!cands.length) return;

    const conflicts = (c: Connector, set: Iterable<Connector>) => {
      for (const o of set) if (o === c || c.conflicts.has(o)) return true;
      return false;
    };
    const hasPriority = (b: Cand, a: Cand): boolean => {
      if (!a.c.conflicts.has(b.c)) return false;
      if (b.v.siren !== a.v.siren) return b.v.siren;
      const rel = angleDiff(a.v.lane.heading, b.v.lane.heading);
      const oncoming = Math.abs(rel) > (150 * Math.PI) / 180;
      if (oncoming) return (a.c.turn === 'L' || a.c.turn === 'U') && (b.c.turn === 'S' || b.c.turn === 'R');
      if (signals) return false;
      // B arrives from A's right (Y down: a negative relative heading).
      return rel < -(30 * Math.PI) / 180 && rel > -(150 * Math.PI) / 180;
    };
    const timeToLine = (c: Cand) => c.toEnd / Math.max(c.v.v, 1);

    // Whoever was already allowed to go keeps going: handing the right of way back and forth
    // between waiting drivers would let each of them creep forward and none of them cross.
    cands.sort((x, y) => Number(y.v.siren) - Number(x.v.siren) || Number(y.had) - Number(x.had) || y.v.waiting - x.v.waiting || x.toEnd - y.toEnd);
    const blockedByYield: Cand[] = [];
    let granted = 0;
    for (const cand of cands) {
      const v = cand.v;
      v.permit = false;
      v.hold = 'signal';
      if (!cand.signalOk) continue;
      v.hold = 'pedestrian';
      if (walkers && (walkers.has(cand.c.from.road.id) || walkers.has(cand.c.to.road.id))) continue;
      v.hold = 'conflict';
      if (conflicts(cand.c, reserved)) continue;
      v.hold = 'room';
      if (!this.roomBehind(cand.c, v, reserved)) continue;
      v.hold = 'yield';
      const yields = (!cand.had || cands.some((o) => o.v.siren && o !== cand && hasPriority(o, cand))) && cands.some((o) => o !== cand && o.signalOk && timeToLine(o) < 5 && o.toEnd < APPROACH_ZONE && hasPriority(o, cand));
      if (yields) {
        blockedByYield.push(cand);
        continue;
      }
      v.hold = null;
      v.permit = true;
      reserved.add(cand.c);
      granted++;
    }
    // Deadlock breaker.
    if (!granted && blockedByYield.length) {
      const stuck = blockedByYield.filter((c) => c.v.v < 0.5 && c.toEnd < 6);
      if (stuck.length === blockedByYield.length || stuck.some((c) => c.v.waiting > 4)) {
        const first = stuck.sort((x, y) => y.v.waiting - x.v.waiting)[0];
        if (first && !conflicts(first.c, reserved)) {
          first.v.permit = true;
          first.v.hold = null;
          reserved.add(first.c);
        }
      }
    }
    for (const cand of cands) {
      const v = cand.v;
      if (v.permit || v.v >= 1) continue;
      v.waiting += dt;
      // No room behind the junction for a while: take another way out if there is one.
      if (v.hold === 'room' && v.waiting > 6 && cand.toEnd < 6) {
        const alternatives = v.lane.out.filter((c) => c !== cand.c && c.turn !== 'U' && this.roomBehind(c, v, reserved));
        const alt = alternatives.length ? this.rng.pick(alternatives) : null;
        if (alt) {
          v.next = alt;
          v.exit = { roadId: alt.to.road.id, dir: alt.to.dir };
        }
      }
    }
  }

  /**
   * Roundabouts: give way to traffic already circulating. A vehicle may enter when nobody on the
   * ring (or just joining it upstream) will pass its entry point within a couple of seconds and
   * there is room for it on the ring and behind its exit.
   */
  private controlRoundabout(j: Junction, dt: number): void {
    const R = j.roundabout!.radius;
    const twoPi = Math.PI * 2;
    const mod = (a: number) => ((a % twoPi) + twoPi) % twoPi;
    const walkers = this.pedestrians.blockedRoads(j.node.id);
    const granted = new Set<Connector>();
    for (const c of j.connectors) if (c.vehicles.length) granted.add(c);
    // Everybody whose path through the ring is decided: vehicles on it and vehicles allowed in.
    const users: { w: Vehicle; c: Connector; s: number }[] = [];
    for (const c of j.connectors) for (const w of c.vehicles) users.push({ w, c, s: w.s });
    const front: Vehicle[] = [];
    for (const ap of j.approaches) for (const lane of ap.lanes) if (lane.vehicles.length) front.push(lane.vehicles[lane.vehicles.length - 1]);
    for (const w of front) if (w.permit && w.next?.ring) users.push({ w, c: w.next, s: w.s - w.lane.length });
    // Closest to the ring first.
    front.sort((a, b) => a.lane.length - a.s - (b.lane.length - b.s));

    for (const v of front) {
      if (v.disabled) continue;
      const c = v.next;
      if (!c?.ring) {
        v.permit = false;
        continue;
      }
      const toEnd = v.lane.length - v.s - v.length / 2;
      const brakingDistance = (v.v * v.v) / (2 * 6);
      if (v.permit && toEnd < brakingDistance + 0.5) {
        granted.add(c);
        continue;
      }
      const had = v.permit;
      v.permit = false;
      if (toEnd > Math.max(APPROACH_ZONE, brakingDistance + 15)) continue;
      const entry = c.ring.enter;
      const mine = eta(toEnd + v.length / 2 + c.ring.start, v.v, v.accel, c.speed);
      let clear = !(walkers && (walkers.has(c.from.road.id) || walkers.has(c.to.road.id)));
      v.hold = clear ? 'circulating' : 'pedestrian';
      for (const u of users) {
        if (!clear) break;
        if (u.w === v) continue;
        const r = u.c.ring!;
        if (u.s > r.end) continue;
        let toEntry: number;
        if (u.c.from.approach === c.from.approach) {
          // Same arm, another lane: both merge at about the same place.
          if (u.c.from === c.from || u.s >= r.start) continue;
          toEntry = r.start - u.s;
        } else {
          const angle = u.s >= r.start ? ringAngle(u.c, u.s) : r.enter;
          const along = R * mod(angle - entry);
          if (along > r.end - Math.max(u.s, r.start) + 0.5) {
            // It will not pass our entry; but it may be just past it, leaving no room to merge.
            if (u.s >= r.start && R * mod(entry - angle) < (u.w.length + v.length) / 2 + 2.5) clear = false;
            continue;
          }
          toEntry = Math.max(0, r.start - u.s) + along;
          if (u.s >= r.start && along < (u.w.length + v.length) / 2 + 3) {
            clear = false;
            continue;
          }
        }
        const theirs = eta(toEntry, u.w.v, u.w.accel, u.c.speed);
        // They reach our entry point while we are joining the ring there.
        const margin = v.siren ? 1 : 2.4;
        if (theirs < mine + margin + v.length / Math.max(c.speed, 3) && theirs > mine - 2) clear = false;
      }
      if (clear) {
        v.hold = 'room';
        if (this.roomBehind(c, v, granted)) {
          v.hold = null;
          v.permit = true;
          granted.add(c);
          users.push({ w: v, c, s: v.s - v.lane.length });
        }
      }
      if (!v.permit && v.v < 1) v.waiting += dt;
      if (had && !v.permit) v.hold ??= 'circulating';
    }
  }

  /** "Don't block the box": only enter when there is room on the far side. */
  private roomBehind(c: Connector, v: Vehicle, reserved: Set<Connector>): boolean {
    let need = v.length + 1;
    for (const o of this.geometry.junctions.get(c.node)!.connectors) {
      if (o.to !== c.to) continue;
      for (const w of o.vehicles) need += w.length + 2;
      if (reserved.has(o) && !o.vehicles.length && o !== c) need += 6;
    }
    const tail = c.to.vehicles[0];
    if (!tail) return true;
    const room = tail.s - tail.length / 2;
    return room >= need || (tail.v > 3 && room > v.length * 0.6);
  }

  // ================================================================= incidents

  private maybeIncident(v: Vehicle, dt: number): void {
    if (v.connector || v.v < 2 || v.emergency) return;
    const toEnd = v.lane.length - v.s;
    if (toEnd < 12 || v.s < 6) return;
    const s = this.settings;
    const pBreak = (s.breakdownPercentPerMinute / 100 / 60) * dt;
    const rain = this.weather.raining ? 2.5 : 1;
    const pAcc = (s.accidentPercentPerMinute / 100 / 60) * dt * (1 + 2 * (1 - v.lane.road.quality)) * rain;
    const r = this.rng.next();
    if (r < pAcc) {
      const ahead = nextOnSegment(v.lane.vehicles, v);
      const duration = s.accidentSeconds * (0.7 + 0.6 * this.rng.next());
      v.disabled = { kind: 'accident', remaining: duration, total: duration };
      v.v = 0;
      this.stats.accidents++;
      if (ahead && !ahead.disabled && !ahead.emergency && ahead.s - v.s - (ahead.length + v.length) / 2 < 6) {
        ahead.disabled = { kind: 'accident', remaining: duration, total: duration };
        ahead.v = 0;
        ahead.crashedWith = v.id;
        v.crashedWith = ahead.id;
      }
      this.dispatchAmbulance(v);
    } else if (r < pAcc + pBreak) {
      const duration = s.breakdownSeconds * (0.7 + 0.6 * this.rng.next());
      v.disabled = { kind: 'breakdown', remaining: duration, total: duration };
      v.v = 0;
      this.stats.breakdowns++;
    }
  }

  /** Clears every incident at once (the "send tow trucks" button). */
  clearIncidents(): void {
    for (const v of this.vehicles) {
      v.disabled = null;
      v.crashedWith = null;
    }
  }

  /** Sends an ambulance to a crashed vehicle now (from the inspector). */
  callAmbulance(v: Vehicle): void {
    const enabled = this.settings.emergencyServices;
    this.settings.emergencyServices = true;
    if (v.disabled?.kind === 'accident') this.dispatchAmbulance(v);
    this.settings.emergencyServices = enabled;
  }

  repairRoad(roadId: number): void {
    if (this.net.roads.has(roadId)) this.repairing.add(roadId);
  }

  // ================================================================= pose and stats

  updatePose(v: Vehicle, dt: number): void {
    if (v.connector) {
      const c = v.connector;
      const p = c.path.pointAt(clamp(v.s, 0, c.length));
      v.x = p.x;
      v.y = p.y;
      v.heading = c.path.headingAt(clamp(v.s, 0, c.length));
    } else {
      const lane = v.lane;
      const p = lanePoint(lane, clamp(v.s, 0, lane.length));
      const n = rightNormal(lane.heading);
      const side = v.lateral + v.shoulder;
      v.x = p.x + n.x * side;
      v.y = p.y + n.y * side;
      let yaw = 0;
      if (Math.abs(v.lateral) > 0.02) yaw = -Math.sign(v.lateral) * Math.atan2(LANE_CHANGE_SPEED, Math.max(v.v, 3));
      v.heading = lane.heading + yaw;
    }
    // Indicators: lane changes, then the coming turn.
    v.blinker = 0;
    if (v.yielding) v.blinker = 1;
    else if (Math.abs(v.lateral) > 0.05) v.blinker = v.lateral > 0 ? -1 : 1;
    else if (v.connector) v.blinker = v.connector.turn === 'R' ? 1 : v.connector.turn === 'L' || v.connector.turn === 'U' ? -1 : 0;
    else if (v.next && v.lane.length - v.s < 45) v.blinker = v.next.turn === 'R' ? 1 : v.next.turn === 'L' || v.next.turn === 'U' ? -1 : 0;
    if (dt === 0) {
      v.px = v.x;
      v.py = v.y;
      v.pheading = v.heading;
    }
  }

  private updateStats(dt: number): void {
    this.statsTimer += dt;
    if (this.statsTimer < 0.5) return;
    this.statsTimer = 0;
    let moving = 0;
    let stopped = 0;
    let disabled = 0;
    let speed = 0;
    for (const v of this.vehicles) {
      if (v.disabled) disabled++;
      else if (v.v < 0.5) stopped++;
      else moving++;
      speed += v.v;
    }
    this.monitor.sample(this, 0.5);
    let buses = 0;
    let ambulances = 0;
    for (const v of this.vehicles) {
      if (v.service) buses++;
      if (v.emergency) ambulances++;
    }
    const trips = this.recentTrips;
    this.passWindow.push(this.passes);
    this.passes = 0;
    if (this.passWindow.length > 120) this.passWindow.shift();
    const window = this.passWindow.length * 0.5;
    const total = this.passWindow.reduce((a, b) => a + b, 0);
    const n = this.vehicles.length;
    this.stats = {
      ...this.stats,
      vehicles: n,
      moving,
      stopped,
      disabled,
      averageSpeed: n ? (speed / n) * 3.6 : 0,
      throughput: window > 0 ? (total / window) * 60 : 0,
      tripMinutes: trips.length ? trips.reduce((a, t) => a + t.minutes, 0) / trips.length : 0,
      tripSpeed: trips.length ? trips.reduce((a, t) => a + t.kph, 0) / trips.length : 0,
      pedestrians: this.pedestrians.list.length,
      buses,
      ambulances,
    };
    const history = this.stats.history;
    if (!history.length || this.time - history[history.length - 1].t >= 1) {
      history.push({ t: this.time, speed: this.stats.averageSpeed, count: n });
      if (history.length > 180) history.shift();
    }
  }

  /** Resets the clock, weather, statistics and vehicles (keeps the network). */
  resetRuntime(): void {
    this.clearVehicles();
    this.signals.clear();
    this.repairing.clear();
    this.weather = { raining: false, intensity: 0, remaining: 0 };
    this.passWindow = [];
    this.stats = emptyStats();
    this.recentTrips = [];
    this.spawnBudget = 0;
    this.pedestrians.clear();
    this.monitor.clear();
    this.geometry = buildGeometry(this.net);
    this.signals.sync(this.net, this.geometry);
    this.router.sync(this.geometry);
    this.stopsRevision = -1;
  }
}

/** Time to cover `d` metres starting at speed `v`, accelerating at `a` up to `vmax`. */
function eta(d: number, v: number, a: number, vmax: number): number {
  if (d <= 0) return 0;
  const top = Math.max(vmax, v, 1);
  const tAcc = Math.max(0, (top - v) / a);
  const dAcc = v * tAcc + 0.5 * a * tAcc * tAcc;
  if (dAcc >= d) return (-v + Math.sqrt(v * v + 2 * a * d)) / a;
  return tAcc + (d - dAcc) / top;
}

function turnWeight(turn: string): number {
  return turn === 'S' ? 1 : turn === 'U' ? 0.05 : 0.6;
}

function nextOnSegment(list: Vehicle[], v: Vehicle, skip: ((o: Vehicle) => boolean) | null = null): Vehicle | null {
  // Lists are sorted by s; find the closest vehicle strictly ahead.
  let best: Vehicle | null = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const o = list[i];
    if (o === v) continue;
    if (o.s > v.s || (o.s === v.s && o.id < v.id)) {
      if (!skip || !skip(o)) best = o;
    } else break;
  }
  return best;
}

function firstOn(list: Vehicle[], skip: ((o: Vehicle) => boolean) | null): Vehicle | undefined {
  if (!skip) return list[0];
  return list.find((o) => !skip(o));
}

function remove(list: Vehicle[], v: Vehicle): void {
  const i = list.indexOf(v);
  if (i >= 0) list.splice(i, 1);
}

function insertSorted(list: Vehicle[], v: Vehicle): void {
  let i = 0;
  while (i < list.length && list[i].s < v.s) i++;
  list.splice(i, 0, v);
}
