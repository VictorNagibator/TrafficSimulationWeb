import type { Purpose } from './demand';
import type { Connector, Dir, Lane } from './geometry';
import type { Target } from './routing';

export type VehicleKind = 'car' | 'compact' | 'suv' | 'taxi' | 'van' | 'truck' | 'bus' | 'ambulance';

export interface VehicleSpec {
  length: number;
  width: number;
  /** Maximum acceleration, m/s². */
  accel: number;
  /** Comfortable deceleration, m/s². */
  decel: number;
  /** Share of the speed limit the driver aims for. */
  speedFactor: number;
  /** Relative spawn frequency. */
  weight: number;
}

export const VEHICLE_SPECS: Record<VehicleKind, VehicleSpec> = {
  car: { length: 4.5, width: 1.85, accel: 2.0, decel: 3.0, speedFactor: 1.0, weight: 52 },
  compact: { length: 3.8, width: 1.7, accel: 1.9, decel: 3.0, speedFactor: 0.97, weight: 16 },
  suv: { length: 4.9, width: 2.0, accel: 1.9, decel: 3.0, speedFactor: 1.0, weight: 12 },
  taxi: { length: 4.6, width: 1.85, accel: 2.1, decel: 3.2, speedFactor: 1.05, weight: 7 },
  van: { length: 5.4, width: 2.05, accel: 1.5, decel: 2.8, speedFactor: 0.93, weight: 7 },
  truck: { length: 8.5, width: 2.45, accel: 1.0, decel: 2.5, speedFactor: 0.85, weight: 3.5 },
  bus: { length: 11.5, width: 2.55, accel: 1.0, decel: 2.5, speedFactor: 0.85, weight: 2.5 },
  // Never spawned at random: dispatched to accidents.
  ambulance: { length: 5.8, width: 2.1, accel: 2.4, decel: 3.5, speedFactor: 1.25, weight: 0 },
};

export const CAR_COLORS = [
  '#e8ecef', '#f5f5f2', '#1f2329', '#2b2f36', '#8b939c', '#b9c0c7', '#c0392b', '#a31d2a',
  '#1f5fa8', '#2c7be5', '#174a7c', '#2e7d4f', '#f2c14e', '#e67e22', '#6c4f9c', '#5a3e2b',
];

export type HoldReason = 'signal' | 'yield' | 'conflict' | 'room' | 'pedestrian' | 'circulating' | null;

export type DisabledKind = 'accident' | 'breakdown';

export interface Disabled {
  kind: DisabledKind;
  remaining: number;
  total: number;
}

/** A road-direction a vehicle intends to continue on after the junction. */
export interface Exit {
  roadId: number;
  dir: Dir;
}

/** A journey from one part of town to another; the vehicle leaves the map when it arrives. */
export interface Trip {
  purpose: Purpose;
  /** Simulation time the trip started. */
  start: number;
  /** Odometer reading at the start. */
  startOdometer: number;
}

/** A bus serving a line. */
export interface LineService {
  line: number;
  /** Index into the line's stops of the stop the bus is heading for. */
  stop: number;
  /** Seconds left at the current stop, or 0 when driving. */
  dwell: number;
  passengers: number;
}

/** An ambulance on a call. */
export interface EmergencyCall {
  /** Id of the crashed vehicle. */
  incident: number;
  state: 'responding' | 'onScene' | 'leaving';
  timer: number;
}

/**
 * A vehicle. Its position is a distance `s` along either a lane or a connector (a path through a
 * junction), measured at the centre of the vehicle.
 */
export class Vehicle {
  readonly id: number;
  readonly kind: VehicleKind;
  readonly color: string;
  readonly length: number;
  readonly width: number;
  /** Driver parameters (IDM). */
  readonly accel: number;
  readonly decel: number;
  readonly speedFactor: number;
  readonly headway: number;
  readonly minGap: number;

  lane: Lane;
  connector: Connector | null = null;
  /** The connector the vehicle has just left; its tail is still in the junction. */
  tailConnector: Connector | null = null;
  s: number;
  v = 0;
  acc = 0;

  /** Movement chosen for the end of the current lane. */
  next: Connector | null = null;
  exit: Exit | null = null;
  permit = false;
  waiting = 0;
  /** Why the vehicle is held at the junction, for the inspector. */
  hold: HoldReason = null;

  lateral = 0;
  laneChangeCooldown = 0;
  laneChangeTimer = 0;
  disabled: Disabled | null = null;
  /** Accident partner, for drawing debris between the two cars. */
  crashedWith: number | null = null;

  /** Where the vehicle is driving to, if anywhere in particular (otherwise it wanders). */
  target: Target | null = null;
  trip: Trip | null = null;
  service: LineService | null = null;
  emergency: EmergencyCall | null = null;
  /** Set while the vehicle makes way for an emergency vehicle. */
  yielding = false;
  /** Sideways shift towards the kerb while making way, metres (drawn only). */
  shoulder = 0;

  // Pose for rendering. `p*` is the pose before the last step, used for interpolation.
  x = 0;
  y = 0;
  heading = 0;
  px = 0;
  py = 0;
  pheading = 0;
  braking = false;
  /** -1 left, 1 right, 0 none. */
  blinker: -1 | 0 | 1 = 0;
  odometer = 0;
  age = 0;

  constructor(id: number, kind: VehicleKind, color: string, lane: Lane, s: number, random: () => number) {
    const spec = VEHICLE_SPECS[kind];
    this.id = id;
    this.kind = kind;
    this.color = color;
    this.length = spec.length;
    this.width = spec.width;
    this.accel = spec.accel * (0.85 + 0.3 * random());
    this.decel = spec.decel;
    this.speedFactor = spec.speedFactor * (0.9 + 0.2 * random());
    this.headway = 1.2 + 0.6 * random();
    this.minGap = 1.8 + 0.8 * random();
    this.lane = lane;
    this.s = s;
  }

  /** Whether the vehicle may use bus lanes. */
  get isBus(): boolean {
    return this.kind === 'bus' || this.kind === 'ambulance';
  }

  /** An emergency vehicle on its way to a call, with lights and siren. */
  get siren(): boolean {
    return this.emergency?.state === 'responding';
  }

  get onConnector(): boolean {
    return this.connector !== null;
  }

  /** Length of the segment the vehicle is currently on. */
  get segmentLength(): number {
    return this.connector ? this.connector.length : this.lane.length;
  }
}
