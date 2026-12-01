/**
 * Physical constants of the simulation. Lengths are metres, durations seconds; speeds are stored
 * in km/h in the model (what people configure) and converted to m/s by the vehicle dynamics.
 */
export const LANE_WIDTH = 3.5;
export const SIDEWALK_WIDTH = 2.5;
/** Fixed simulation step, in seconds. */
export const TICK = 1 / 20;

export const MIN_SPEED_LIMIT = 20;
export const MAX_SPEED_LIMIT = 110;
export const DEFAULT_SPEED_LIMIT = 50;

export const MIN_QUALITY = 0.05;
export const MAX_QUALITY = 1;

export const MIN_LANES = 1;
export const MAX_LANES = 5;

/** Shortest road an editor operation may create. */
export const MIN_ROAD_LENGTH = 14;
/** Smallest angle two roads may form at a junction. */
export const MIN_JUNCTION_ANGLE = (18 * Math.PI) / 180;
/** Tolerance used to classify a movement as "straight on". */
export const STRAIGHT_TOLERANCE = (35 * Math.PI) / 180;
/** Tolerance used to group approaches that share a signal phase. */
export const PHASE_AXIS_TOLERANCE = (35 * Math.PI) / 180;

export const MIN_PHASE_SECONDS = 5;
export const MAX_PHASE_SECONDS = 120;
export const YELLOW_SECONDS = 3;
export const ALL_RED_SECONDS = 1.5;

export const DRY_WEAR_PER_PASS = 0.0002;
export const WET_WEAR_PER_PASS = 0.0005;
export const RAIN_SPEED_PENALTY_KPH = 15;

export const kphToMps = (kph: number): number => kph / 3.6;
export const mpsToKph = (mps: number): number => mps * 3.6;
