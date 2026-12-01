import { DEFAULT_SPEED_LIMIT, MAX_LANES, MAX_SPEED_LIMIT, MIN_LANES, MIN_SPEED_LIMIT } from './constants';

function clampSetting(value: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

/**
 * City wide settings. Rates are expressed per vehicle per minute of simulated time, which, unlike
 * the original per-tick probabilities, does not depend on the tick length and gives sensible
 * numbers (the original 0.3 % per tick meant every car broke down about every 17 seconds).
 */
export interface CitySettings {
  /** Speed limit given to new roads, km/h. */
  defaultSpeedLimit: number;
  /** Lanes per direction given to new roads. */
  defaultLanes: number;
  /** Type given to new roads. */
  defaultOneWay: boolean;
  /** Default green time of a signal phase, seconds. */
  defaultGreenSeconds: number;

  /** Chance per vehicle per minute of a breakdown, in percent. */
  breakdownPercentPerMinute: number;
  /** Chance per vehicle per minute of an accident on a perfect dry road, in percent. */
  accidentPercentPerMinute: number;
  breakdownSeconds: number;
  accidentSeconds: number;

  /** Chance per minute that rain starts, in percent. */
  rainPercentPerMinute: number;
  rainSeconds: number;
  weatherMode: 'auto' | 'clear' | 'rain';

  /** Whether roads wear down as vehicles drive over them. */
  roadWear: boolean;
  /** Whether worn roads are repaired automatically. */
  autoRepair: boolean;

  /** Whether time of day advances. */
  dayNightCycle: boolean;
  /** Length of a full simulated day, in minutes of simulation time. */
  dayLengthMinutes: number;

  /** 0..1: how readily drivers overtake slower vehicles by changing lanes. */
  laneChangeEagerness: number;

  /**
   * `wander`: a fixed number of vehicles drive around at random. `trips`: vehicles drive from
   * homes to work and shops and back along the fastest route, following the time of day.
   */
  trafficMode: 'wander' | 'trips';
  /** Vehicles on the road at the busiest hour, in trips mode. */
  tripVehicles: number;
  /** Ambulances are sent to accidents and other traffic makes way for them. */
  emergencyServices: boolean;
  /** 0..1: how many pedestrians cross at zebra crossings. */
  pedestrians: number;
}

export function defaultSettings(): CitySettings {
  return {
    defaultSpeedLimit: DEFAULT_SPEED_LIMIT,
    defaultLanes: 1,
    defaultOneWay: false,
    defaultGreenSeconds: 20,
    breakdownPercentPerMinute: 0.15,
    accidentPercentPerMinute: 0.1,
    breakdownSeconds: 25,
    accidentSeconds: 40,
    rainPercentPerMinute: 6,
    rainSeconds: 90,
    weatherMode: 'auto',
    roadWear: true,
    autoRepair: true,
    dayNightCycle: true,
    dayLengthMinutes: 12,
    laneChangeEagerness: 0.5,
    trafficMode: 'wander',
    tripVehicles: 150,
    emergencyServices: true,
    pedestrians: 0.4,
  };
}

/** Sanitises settings read from storage or typed by the user. */
export function sanitizeSettings(raw: Partial<CitySettings> | undefined): CitySettings {
  const d = defaultSettings();
  const s = { ...d, ...(raw ?? {}) };
  return {
    defaultSpeedLimit: clampSetting(s.defaultSpeedLimit, MIN_SPEED_LIMIT, MAX_SPEED_LIMIT, d.defaultSpeedLimit),
    defaultLanes: Math.round(clampSetting(s.defaultLanes, MIN_LANES, MAX_LANES, d.defaultLanes)),
    defaultOneWay: Boolean(s.defaultOneWay),
    defaultGreenSeconds: clampSetting(s.defaultGreenSeconds, 5, 120, d.defaultGreenSeconds),
    breakdownPercentPerMinute: clampSetting(s.breakdownPercentPerMinute, 0, 20, d.breakdownPercentPerMinute),
    accidentPercentPerMinute: clampSetting(s.accidentPercentPerMinute, 0, 20, d.accidentPercentPerMinute),
    breakdownSeconds: clampSetting(s.breakdownSeconds, 1, 600, d.breakdownSeconds),
    accidentSeconds: clampSetting(s.accidentSeconds, 1, 600, d.accidentSeconds),
    rainPercentPerMinute: clampSetting(s.rainPercentPerMinute, 0, 100, d.rainPercentPerMinute),
    rainSeconds: clampSetting(s.rainSeconds, 5, 3600, d.rainSeconds),
    weatherMode: s.weatherMode === 'clear' || s.weatherMode === 'rain' ? s.weatherMode : 'auto',
    roadWear: Boolean(s.roadWear),
    autoRepair: Boolean(s.autoRepair),
    dayNightCycle: Boolean(s.dayNightCycle),
    dayLengthMinutes: clampSetting(s.dayLengthMinutes, 1, 240, d.dayLengthMinutes),
    laneChangeEagerness: clampSetting(s.laneChangeEagerness, 0, 1, d.laneChangeEagerness),
    trafficMode: s.trafficMode === 'trips' ? 'trips' : 'wander',
    tripVehicles: Math.round(clampSetting(s.tripVehicles, 0, 2000, d.tripVehicles)),
    emergencyServices: Boolean(s.emergencyServices),
    pedestrians: clampSetting(s.pedestrians, 0, 1, d.pedestrians),
  };
}
