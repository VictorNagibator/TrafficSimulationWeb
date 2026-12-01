import { type Fix, applyFix } from '../engine/advisor';
import type { BenchmarkInput, BenchmarkResult } from '../engine/benchmark';
import { runBenchmark } from '../engine/benchmark';
import { type ChallengeId, challengeById, changeCost, metricValue, starTargets, stars } from '../engine/challenges';
import { MIN_ROAD_LENGTH } from '../engine/constants';
import { demandProfile } from '../engine/demand';
import { roadHalfWidth } from '../engine/geometry';
import { applyGreenWave, clearGreenWave } from '../engine/greenwave';
import { type Vec2, angleOf, dist, fromAngle, rightNormal, sub, add } from '../engine/math';
import type { BuildError, Endpoint, NetworkJSON, RoadPlan, RoadProps, SignalMode } from '../engine/network';
import { type OverpassResponse, boxAround, importOsm, overpassQuery } from '../engine/osm';
import { type SaveFile, applySave, parseSave, serialize } from '../engine/persistence';
import { SHARE_PARAM, cityCodeFromHash, decodeCity, encodeCity } from '../engine/share';
import { PRESETS, type PresetId } from '../engine/presets';
import { type CitySettings, sanitizeSettings } from '../engine/settings';
import { Simulation } from '../engine/simulation';
import { Camera } from '../render/camera';
import { type Overlay, Renderer, type Selection } from '../render/renderer';
import { stopMarkers } from '../render/transit';
import type { WorkerRequest, WorkerResponse } from '../workers/benchmark.worker';
import { type Lang, STRINGS, type Strings, detectLang, fmt } from './i18n';

export type Tool = 'select' | 'road' | 'bulldoze' | 'transit';
export type Panel = 'settings' | 'bottlenecks' | 'compare' | 'challenges' | 'osm' | null;

export interface CompareState {
  variant: { save: SaveFile; at: number } | null;
  running: boolean;
  progress: number;
  results: BenchmarkResult[] | null;
  minutes: number;
}

export interface ChallengeState {
  id: ChallengeId;
  initial: NetworkJSON;
  baseline: number | null;
  targets: [number, number, number] | null;
  result: number | null;
  resultStars: number | null;
  running: boolean;
  progress: number;
}

export interface Place {
  name: string;
  lat: number;
  lon: number;
}

export interface OsmState {
  query: string;
  results: Place[] | null;
  busy: 'search' | 'import' | null;
  half: number;
}

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
}

export interface UIState {
  lang: Lang;
  tool: Tool;
  running: boolean;
  speed: number;
  overlay: Overlay;
  labels: boolean;
  selection: Selection;
  hover: Selection;
  panel: Panel;
  help: boolean;
  welcome: boolean;
  menu: boolean;
  roadLanes: number;
  roadOneWay: boolean;
  roadSpeed: number;
  gridSnap: boolean;
  following: number | null;
  toasts: Toast[];
  canUndo: boolean;
  canRedo: boolean;
  /** Bumped a few times a second so panels showing live data refresh. */
  tick: number;
  roadChainActive: boolean;
  /** Real time (ms) the screen recording started, or null when not recording. */
  recordingSince: number | null;
  /** Stops clicked so far for a new bus line. */
  transitDraft: number[];
  compare: CompareState;
  challenge: ChallengeState | null;
  osm: OsmState;
  /** Best stars per challenge. */
  stars: Record<string, number>;
}

const SAVE_KEY = 'traffic-sim:v2:city';
const PREFS_KEY = 'traffic-sim:v2:prefs';
const VARIANT_KEY = 'traffic-sim:v2:variant';
const STARS_KEY = 'traffic-sim:v2:stars';
/** Same traffic for every measured variant. */
const BENCH_SEED = 20240611;
const GRID = 5;

/** Public Overpass API servers; when one is busy the next is tried. */
const OVERPASS_SERVERS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];

/** Runs an Overpass query, retrying busy servers with growing pauses as the service asks. */
async function fetchOverpass(query: string): Promise<OverpassResponse> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const url = OVERPASS_SERVERS[attempt % OVERPASS_SERVERS.length];
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(query)}`,
      });
      if (res.ok) return (await res.json()) as OverpassResponse;
      lastError = new Error(String(res.status));
      // Only busy or timed-out servers are worth asking again.
      if (![429, 502, 503, 504].includes(res.status)) throw lastError;
    } catch (err) {
      lastError = err;
    }
    if (attempt % OVERPASS_SERVERS.length === OVERPASS_SERVERS.length - 1) await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
  throw lastError;
}

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Glue between the simulation, the renderer and the interface: owns the main loop, the editing
 * tools, undo history and persistence. Preact components only read {@link UIState} and call the
 * action methods.
 */
export class App {
  readonly sim = new Simulation();
  readonly camera = new Camera();
  renderer: Renderer | null = null;
  state: UIState;
  private listeners = new Set<() => void>();
  private canvas: HTMLCanvasElement | null = null;
  private past: string[] = [];
  private future: string[] = [];
  private lastHistoryKey = '';
  private lastHistoryAt = 0;
  private toastId = 0;
  private saveTimer: number | undefined;
  private lastRevision = -1;
  private lastFrame = 0;
  private lastTick = 0;
  private alpha = 1;

  // interaction
  private pointers = new Map<number, Vec2>();
  private drag: { kind: 'pan' | 'node' | 'pinch'; start: Vec2; last: Vec2; moved: boolean; nodeId?: number; pinchDist?: number; historyPushed?: boolean } | null = null;
  private chainStart: Endpoint | null = null;
  private cursor: Vec2 | null = null;
  private shift = false;
  private space = false;
  preview: { plan: RoadPlan; lanes: number; oneWay: boolean } | null = null;
  /** Numbered rings drawn on the map (bottlenecks). */
  markers: { x: number; y: number; label: string }[] = [];
  moveGhost: { nodeId: number; pos: Vec2; ok: boolean } | null = null;
  snap: Vec2 | null = null;

  constructor() {
    const prefs = this.loadPrefs();
    this.state = {
      lang: detectLang(),
      tool: 'select',
      running: true,
      speed: 1,
      overlay: 'none',
      labels: prefs.labels ?? true,
      selection: null,
      hover: null,
      panel: null,
      help: false,
      welcome: false,
      menu: false,
      roadLanes: 1,
      roadOneWay: false,
      roadSpeed: 50,
      gridSnap: prefs.gridSnap ?? false,
      following: null,
      toasts: [],
      canUndo: false,
      canRedo: false,
      tick: 0,
      roadChainActive: false,
      recordingSince: null,
      transitDraft: [],
      compare: { variant: this.loadVariant(), running: false, progress: 0, results: null, minutes: 3 },
      challenge: null,
      osm: { query: '', results: null, busy: null, half: 450 },
      stars: this.loadStars(),
    };
  }

  private loadVariant(): CompareState['variant'] {
    try {
      const raw = storage()?.getItem(VARIANT_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw) as { save: string; at: number };
      return { save: parseSave(data.save), at: data.at };
    } catch {
      return null;
    }
  }

  private loadStars(): Record<string, number> {
    try {
      return JSON.parse(storage()?.getItem(STARS_KEY) ?? '{}');
    } catch {
      return {};
    }
  }

  get t(): Strings {
    return STRINGS[this.state.lang];
  }

  // ================================================================ store

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setState(patch: Partial<UIState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private loadPrefs(): { labels?: boolean; gridSnap?: boolean } {
    try {
      return JSON.parse(storage()?.getItem(PREFS_KEY) ?? '{}');
    } catch {
      return {};
    }
  }

  private savePrefs(): void {
    try {
      storage()?.setItem(PREFS_KEY, JSON.stringify({ labels: this.state.labels, gridSnap: this.state.gridSnap }));
    } catch {
      /* ignore */
    }
  }

  // ================================================================ lifecycle

  mount(canvas: HTMLCanvasElement): void {
    this.canvas = canvas;
    this.renderer = new Renderer(canvas);
    this.resize();
    const restored = this.restore();
    if (!restored) {
      this.loadPreset('grid', false);
      this.setState({ welcome: true });
    }
    void this.openSharedCity();
    window.addEventListener('hashchange', () => void this.openSharedCity());
    this.bindInput(canvas);
    window.addEventListener('resize', () => this.resize());
    window.addEventListener('beforeunload', () => this.saveNow());
    requestAnimationFrame((t) => this.frame(t));
  }

  private resize(): void {
    if (!this.canvas || !this.renderer) return;
    const rect = this.canvas.getBoundingClientRect();
    this.camera.width = Math.max(1, rect.width);
    this.camera.height = Math.max(1, rect.height);
    this.renderer.resize(this.camera.width, this.camera.height, Math.min(window.devicePixelRatio || 1, 2));
  }

  private frame(now: number): void {
    const dt = this.lastFrame ? (now - this.lastFrame) / 1000 : 0;
    this.lastFrame = now;
    if (this.state.running && !this.state.welcome) this.alpha = this.sim.advance(dt, this.state.speed);
    else this.sim.syncGeometry();
    if (this.state.following !== null) {
      const v = this.sim.vehicles.find((x) => x.id === this.state.following);
      if (v) {
        this.camera.x += (v.x - this.camera.x) * Math.min(1, dt * 5);
        this.camera.y += (v.y - this.camera.y) * Math.min(1, dt * 5);
      } else this.setState({ following: null });
    }
    if (this.renderer) {
      this.renderer.render(
        this.sim,
        this.camera,
        this.state.running ? this.alpha : 1,
        {
          selection: this.state.selection,
          hover: this.state.hover,
          overlay: this.state.overlay,
          labels: this.state.labels,
          editing: this.state.tool !== 'select' || this.drag?.kind === 'node',
          preview: this.preview,
          moveGhost: this.moveGhost,
          snap: this.snap,
          deleteMode: this.state.tool === 'bulldoze',
          transit: {
            draft: this.state.transitDraft,
            show: this.state.tool === 'transit' || this.state.selection?.kind === 'line' || this.state.selection?.kind === 'stop',
            line: this.state.selection?.kind === 'line' ? this.state.selection.id : null,
          },
          markers: this.markers,
        },
        now,
      );
    }
    if (this.sim.net.revision !== this.lastRevision) {
      this.lastRevision = this.sim.net.revision;
      this.scheduleSave();
    }
    if (now - this.lastTick > 250) {
      this.lastTick = now;
      this.validateSelection();
      this.setState({ tick: this.state.tick + 1 });
    }
    requestAnimationFrame((t) => this.frame(t));
  }

  // ================================================================ persistence

  private restore(): boolean {
    const raw = storage()?.getItem(SAVE_KEY);
    if (!raw) return false;
    try {
      const save = parseSave(raw);
      applySave(this.sim, save);
      this.renderer?.invalidate();
      const view = (save as unknown as { view?: { x: number; y: number; zoom: number } }).view;
      if (view && Number.isFinite(view.x)) {
        this.camera.x = view.x;
        this.camera.y = view.y;
        this.camera.zoom = view.zoom;
      } else this.fit();
      return true;
    } catch {
      return false;
    }
  }

  private scheduleSave(): void {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.saveNow(), 1200);
  }

  saveNow(): void {
    try {
      const save = { ...serialize(this.sim), view: { x: this.camera.x, y: this.camera.y, zoom: this.camera.zoom } };
      storage()?.setItem(SAVE_KEY, JSON.stringify(save));
    } catch {
      /* quota or private mode */
    }
  }

  exportFile(): void {
    const blob = new Blob([JSON.stringify(serialize(this.sim), null, 1)], { type: 'application/json' });
    download(blob, `city-${new Date().toISOString().slice(0, 10)}.traffic.json`);
    this.setState({ menu: false });
  }

  async importFile(file: File): Promise<void> {
    try {
      const save = parseSave(await file.text());
      this.pushHistory('import');
      applySave(this.sim, save);
      this.renderer?.invalidate();
      this.fit();
      this.setState({ selection: null, menu: false, welcome: false });
      this.toast(this.t.imported);
    } catch {
      this.toast(this.t.importFailed, 'error');
    }
  }

  // ================================================================ sharing and recording

  /** Copies a link that contains the whole city. */
  async shareLink(): Promise<void> {
    this.setState({ menu: false });
    try {
      const code = await encodeCity(serialize(this.sim));
      const url = `${location.origin}${location.pathname}${location.search}#${SHARE_PARAM}=${code}`;
      try {
        await navigator.clipboard.writeText(url);
        this.toast(this.t.linkCopied);
      } catch {
        // Clipboard blocked (insecure context or denied): show the link so it can be copied by hand.
        prompt(this.t.linkCopyManually, url);
      }
    } catch {
      this.toast(this.t.linkFailed, 'error');
    }
  }

  /** Opens a city passed in the URL fragment, then removes it from the address bar. */
  private async openSharedCity(): Promise<void> {
    const code = cityCodeFromHash(location.hash);
    if (!code) return;
    try {
      const save = await decodeCity(code);
      this.pushHistory('shared');
      applySave(this.sim, save);
      this.renderer?.invalidate();
      this.fit();
      this.setState({ selection: null, menu: false, welcome: false, following: null });
      this.toast(this.t.linkOpened);
    } catch {
      this.toast(this.t.linkBroken, 'error');
    }
    history.replaceState(null, '', `${location.pathname}${location.search}`);
  }

  private recorder: MediaRecorder | null = null;

  /** Saves what the map shows right now as a PNG. */
  screenshot(): void {
    this.canvas?.toBlob((blob) => {
      if (blob) download(blob, `city-${stamp()}.png`);
    }, 'image/png');
  }

  /** Starts or stops recording the map to a video file. */
  toggleRecording(): void {
    if (this.recorder) {
      this.recorder.stop();
      return;
    }
    if (!this.canvas || typeof MediaRecorder === 'undefined' || !this.canvas.captureStream) {
      this.toast(this.t.recordUnsupported, 'error');
      return;
    }
    const types = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
    const mimeType = types.find((m) => MediaRecorder.isTypeSupported(m));
    const stream = this.canvas.captureStream(30);
    const recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 8_000_000 });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    recorder.onstop = () => {
      stream.getTracks().forEach((tr) => tr.stop());
      this.recorder = null;
      this.setState({ recordingSince: null });
      const type = recorder.mimeType || mimeType || 'video/webm';
      download(new Blob(chunks, { type }), `city-${stamp()}.${type.includes('mp4') ? 'mp4' : 'webm'}`);
    };
    recorder.start(1000);
    this.recorder = recorder;
    this.setState({ recordingSince: performance.now() });
  }

  loadPreset(id: PresetId, record = true): void {
    if (record) this.pushHistory('preset');
    this.sim.net.clear();
    PRESETS[id].build(this.sim.net);
    // Templates start with commuter trips, sized for the city.
    this.sim.settings = sanitizeSettings({ ...this.sim.settings, trafficMode: 'trips', tripVehicles: Math.round(PRESETS[id].vehicles * 1.3) });
    this.sim.resetRuntime();
    this.sim.timeOfDay = 9.5;
    this.sim.addVehicles(Math.round(this.sim.settings.tripVehicles * demandProfile(this.sim.timeOfDay).total));
    this.leaveChallenge(false);
    this.renderer?.invalidate();
    this.fit();
    this.setState({ selection: null, welcome: false, menu: false, following: null, tool: id === 'empty' ? 'road' : this.state.tool });
  }

  clearMap(): void {
    this.pushHistory('clear');
    this.sim.net.clear();
    this.sim.resetRuntime();
    this.setState({ selection: null, menu: false, following: null, transitDraft: [] });
  }

  // ================================================================ history

  /** Records the network before an edit. Edits to the same target in quick succession merge. */
  pushHistory(key: string): void {
    const now = performance.now();
    if (key === this.lastHistoryKey && now - this.lastHistoryAt < 900 && key !== '') {
      this.lastHistoryAt = now;
      return;
    }
    this.lastHistoryKey = key;
    this.lastHistoryAt = now;
    this.past.push(JSON.stringify(this.sim.net.toJSON()));
    if (this.past.length > 80) this.past.shift();
    this.future = [];
    this.setState({ canUndo: true, canRedo: false });
  }

  undo(): void {
    const prev = this.past.pop();
    if (!prev) return;
    this.future.push(JSON.stringify(this.sim.net.toJSON()));
    this.sim.net.load(JSON.parse(prev));
    this.afterHistoryJump();
  }

  redo(): void {
    const next = this.future.pop();
    if (!next) return;
    this.past.push(JSON.stringify(this.sim.net.toJSON()));
    this.sim.net.load(JSON.parse(next));
    this.afterHistoryJump();
  }

  private afterHistoryJump(): void {
    this.lastHistoryKey = '';
    this.cancelChain();
    this.state.transitDraft = this.state.transitDraft.filter((id) => this.sim.net.stops.has(id));
    this.validateSelection();
    this.setState({ canUndo: this.past.length > 0, canRedo: this.future.length > 0 });
  }

  private validateSelection(): void {
    const sel = this.state.selection;
    if (!sel) return;
    const exists =
      (sel.kind === 'road' && this.sim.net.roads.has(sel.id)) ||
      (sel.kind === 'node' && this.sim.net.nodes.has(sel.id)) ||
      (sel.kind === 'vehicle' && this.sim.vehicles.some((v) => v.id === sel.id)) ||
      (sel.kind === 'stop' && this.sim.net.stops.has(sel.id)) ||
      (sel.kind === 'line' && this.sim.net.lines.has(sel.id));
    if (!exists) this.setState({ selection: null, following: this.state.following === sel.id ? null : this.state.following });
  }

  // ================================================================ actions

  toast(text: string, kind: Toast['kind'] = 'info'): void {
    const id = ++this.toastId;
    this.setState({ toasts: [...this.state.toasts.slice(-3), { id, text, kind }] });
    setTimeout(() => this.setState({ toasts: this.state.toasts.filter((t) => t.id !== id) }), 2600);
  }

  setLang(lang: Lang): void {
    try {
      storage()?.setItem('traffic-sim:lang', lang);
    } catch {
      /* ignore */
    }
    document.documentElement.lang = lang;
    this.setState({ lang });
  }

  setTool(tool: Tool): void {
    this.cancelChain();
    this.setState({ tool, hover: null, transitDraft: tool === 'transit' ? this.state.transitDraft : [], selection: tool === 'transit' ? null : this.state.selection });
  }

  toggleRunning(): void {
    this.setState({ running: !this.state.running });
  }

  setOverlay(overlay: Overlay): void {
    this.setState({ overlay: this.state.overlay === overlay ? 'none' : overlay });
  }

  toggleLabels(): void {
    this.setState({ labels: !this.state.labels });
    this.savePrefs();
  }

  setGridSnap(on: boolean): void {
    this.setState({ gridSnap: on });
    this.savePrefs();
  }

  addVehicles(n: number): void {
    if (!this.sim.net.roads.size) {
      this.toast(this.t.noRoads, 'error');
      return;
    }
    if (this.sim.settings.trafficMode === 'trips') {
      // In the commuter model the buttons change how busy the city is.
      const peak = this.sim.settings.tripVehicles + Math.round(n * 1.5);
      this.updateSettings({ tripVehicles: peak });
      this.toast(fmt(this.t.peakTraffic, { n: this.sim.settings.tripVehicles }));
      return;
    }
    const placed = this.sim.addVehicles(n);
    if (placed === 0) this.toast(this.t.noRoom, 'error');
  }

  removeVehicles(): void {
    if (this.sim.settings.trafficMode === 'trips') this.updateSettings({ tripVehicles: 0 });
    this.sim.clearVehicles();
    this.setState({ following: null });
  }

  updateSettings(patch: Partial<CitySettings>): void {
    this.sim.settings = sanitizeSettings({ ...this.sim.settings, ...patch });
    this.scheduleSave();
    this.setState({});
  }

  updateRoad(id: number, patch: Partial<RoadProps>): void {
    this.pushHistory(`road:${id}:${Object.keys(patch).join(',')}`);
    this.sim.net.updateRoad(id, patch);
    this.setState({});
  }

  /** Applies speed limit and condition to every road. */
  applyToAllRoads(patch: Partial<RoadProps>): void {
    this.pushHistory('all-roads');
    for (const r of this.sim.net.roads.values()) this.sim.net.updateRoad(r.id, patch);
    this.setState({});
  }

  repairAll(): void {
    for (const r of this.sim.net.roads.values()) if (r.quality < 0.999) this.sim.repairRoad(r.id);
  }

  reverseRoad(id: number): void {
    this.pushHistory(`reverse:${id}`);
    this.sim.net.reverseRoad(id);
  }

  deleteRoad(id: number): void {
    this.pushHistory(`del-road:${id}`);
    this.sim.net.removeRoad(id);
    this.setState({ selection: null });
  }

  deleteNode(id: number): void {
    this.pushHistory(`del-node:${id}`);
    this.sim.net.removeNode(id);
    this.setState({ selection: null });
  }

  setControl(nodeId: number, control: 'priority' | 'signals' | 'roundabout'): void {
    this.pushHistory(`control:${nodeId}`);
    this.sim.net.setControl(nodeId, control);
    this.sim.syncGeometry();
    this.setState({});
  }

  setSignalMode(nodeId: number, mode: SignalMode): void {
    this.pushHistory(`mode:${nodeId}`);
    this.sim.net.setSignalMode(nodeId, mode);
    this.setState({});
  }

  leaveGreenWave(nodeId: number): void {
    this.pushHistory(`offset:${nodeId}`);
    this.sim.net.setOffset(nodeId, undefined);
    this.setState({});
  }

  greenWave(): void {
    this.pushHistory('green-wave');
    this.sim.syncGeometry();
    const r = applyGreenWave(this.sim.net, this.sim.geometry, this.sim.settings.defaultGreenSeconds);
    if (r.coordinated) this.toast(fmt(this.t.greenWaveDone, { n: r.coordinated, c: Math.round(r.cycle) }));
    else this.toast(this.t.greenWaveNone, 'error');
    this.setState({});
  }

  clearGreenWaves(): void {
    this.pushHistory('green-wave-clear');
    clearGreenWave(this.sim.net);
    this.setState({});
  }

  forcePhase(nodeId: number, phase: number): void {
    // A manual switch takes the signal out of its green wave.
    if (this.sim.net.nodes.get(nodeId)?.offset !== undefined) this.leaveGreenWave(nodeId);
    this.sim.signals.force(nodeId, phase);
  }

  /** Applies a remedy suggested by the bottleneck finder. */
  applyFix(fix: Fix): void {
    this.pushHistory(`fix:${JSON.stringify(fix)}`);
    if (applyFix(this.sim, fix)) {
      this.sim.syncGeometry();
      this.toast(this.t.fixApplied);
    } else this.toast(this.t.fixStale, 'error');
    this.setState({});
  }

  /** Centres the map on a point and zooms in if needed. */
  lookAt(p: Vec2, zoom = 2.2): void {
    this.camera.x = p.x;
    this.camera.y = p.y;
    this.camera.zoom = Math.max(this.camera.zoom, zoom);
    this.setState({ following: null });
  }

  callAmbulance(id: number): void {
    const v = this.sim.vehicles.find((x) => x.id === id);
    if (v) this.sim.callAmbulance(v);
    this.setState({});
  }

  // ================================================================ public transport

  /** Click with the transit tool: pick an existing stop or place a new one beside the road. */
  private transitClick(screen: Vec2): void {
    const stop = this.stopAt(screen);
    if (stop !== null) {
      this.addToDraft(stop);
      return;
    }
    const p = this.camera.toWorld(screen);
    const hit = this.sim.net.findRoadNear(p, 40);
    if (!hit || hit.distance > roadHalfWidth(hit.road) + 14 / this.camera.zoom + 4) {
      this.toast(this.t.stopNotOnRoad, 'error');
      return;
    }
    const road = hit.road;
    const a = this.sim.net.pos(road.a);
    const b = this.sim.net.pos(road.b);
    const ang = angleOf(sub(b, a));
    // The side clicked decides the direction: buses stop on their right.
    const n = rightNormal(ang);
    const side = (p.x - hit.point.x) * n.x + (p.y - hit.point.y) * n.y >= 0 ? 1 : -1;
    const heading = road.oneWay || side > 0 ? ang : ang + Math.PI;
    const offset = roadHalfWidth(road) * 0.5;
    const at = add(hit.point, { x: n.x * offset * (road.oneWay ? 0 : side), y: n.y * offset * (road.oneWay ? 0 : side) });
    const h = Math.atan2(Math.sin(heading), Math.cos(heading));
    if (!this.sim.placeStop({ id: -1, x: at.x, y: at.y, heading: h, name: '' })) {
      this.toast(this.t.stopNotOnRoad, 'error');
      return;
    }
    this.pushHistory('');
    this.addToDraft(this.sim.net.addStop(at, h).id);
  }

  private addToDraft(stop: number): void {
    const draft = this.state.transitDraft;
    if (draft[draft.length - 1] === stop) return;
    this.setState({ transitDraft: [...draft, stop], selection: null });
  }

  /** The stop under the cursor, if any. */
  stopAt(screen: Vec2): number | null {
    const p = this.camera.toWorld(screen);
    const r = Math.max(3, 12 / this.camera.zoom);
    let best: { id: number; d: number } | null = null;
    for (const m of stopMarkers(this.sim)) {
      const d = Math.hypot(m.x - p.x, m.y - p.y);
      if (d < r && (!best || d < best.d)) best = { id: m.stop.id, d };
    }
    return best?.id ?? null;
  }

  createLine(): void {
    const draft = this.state.transitDraft;
    if (draft.length < 2) return;
    this.pushHistory('line');
    const line = this.sim.net.addLine(draft, 2);
    this.setState({ transitDraft: [], selection: line ? { kind: 'line', id: line.id } : null });
  }

  cancelDraft(): void {
    this.setState({ transitDraft: [] });
  }

  updateLine(id: number, patch: { name?: string; buses?: number; color?: string }): void {
    this.pushHistory(`line:${id}:${Object.keys(patch).join(',')}`);
    this.sim.net.updateLine(id, patch);
    this.setState({});
  }

  deleteLine(id: number): void {
    this.pushHistory(`del-line:${id}`);
    this.sim.net.removeLine(id);
    this.setState({ selection: null });
  }

  renameStop(id: number, name: string): void {
    this.pushHistory(`stop:${id}`);
    this.sim.net.renameStop(id, name);
    this.setState({});
  }

  deleteStop(id: number): void {
    this.pushHistory(`del-stop:${id}`);
    this.sim.net.removeStop(id);
    this.setState({ selection: null, transitDraft: this.state.transitDraft.filter((s) => s !== id) });
  }

  // ================================================================ measuring (worker)

  private worker: Worker | null = null;
  private jobId = 0;
  private jobs = new Map<number, { resolve: (r: BenchmarkResult[]) => void; reject: (e: Error) => void; progress: (p: number) => void }>();

  /** Runs headless benchmarks in a worker (or right here when workers are unavailable). */
  private measure(runs: BenchmarkInput[], progress: (p: number) => void): Promise<BenchmarkResult[]> {
    if (typeof Worker === 'undefined') return Promise.resolve(runs.map((r) => runBenchmark(r)));
    if (!this.worker) {
      this.worker = new Worker(new URL('../workers/benchmark.worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
        const job = this.jobs.get(e.data.id);
        if (!job) return;
        if (e.data.type === 'progress') job.progress(e.data.share);
        else {
          this.jobs.delete(e.data.id);
          if (e.data.type === 'done') job.resolve(e.data.results);
          else job.reject(new Error(e.data.message));
        }
      };
      this.worker.onerror = () => {
        for (const job of this.jobs.values()) job.reject(new Error('worker'));
        this.jobs.clear();
        this.worker = null;
      };
    }
    const id = ++this.jobId;
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject, progress });
      this.worker!.postMessage({ id, runs } satisfies WorkerRequest);
    });
  }

  /** Conditions for a fair comparison: same traffic, dry weather, no incidents. */
  private benchInput(label: string, save: SaveFile, minutes: number): BenchmarkInput {
    const s = this.sim.settings;
    const wander = this.sim.vehicles.filter((v) => !v.service && !v.emergency).length;
    return {
      label,
      save,
      minutes,
      seed: BENCH_SEED,
      settings: { ...s, weatherMode: 'clear', accidentPercentPerMinute: 0, breakdownPercentPerMinute: 0, roadWear: false, dayNightCycle: false },
      vehicles: s.trafficMode === 'trips' ? s.tripVehicles : Math.max(wander, 1),
      timeOfDay: this.sim.timeOfDay,
    };
  }

  private setCompare(patch: Partial<CompareState>): void {
    this.setState({ compare: { ...this.state.compare, ...patch } });
  }

  saveVariant(): void {
    const save = serialize(this.sim);
    const at = Date.now();
    try {
      storage()?.setItem(VARIANT_KEY, JSON.stringify({ save: JSON.stringify(save), at }));
    } catch {
      /* ignore */
    }
    this.setCompare({ variant: { save, at }, results: null });
    this.toast(this.t.variantSaved);
  }

  restoreVariant(): void {
    const v = this.state.compare.variant;
    if (!v) return;
    this.pushHistory('restore-variant');
    applySave(this.sim, v.save);
    this.renderer?.invalidate();
    this.setState({ selection: null, following: null });
  }

  async runCompare(): Promise<void> {
    const c = this.state.compare;
    if (!c.variant || c.running) return;
    this.setCompare({ running: true, progress: 0, results: null });
    try {
      const results = await this.measure([this.benchInput('A', c.variant.save, c.minutes), this.benchInput('B', serialize(this.sim), c.minutes)], (p) =>
        this.setCompare({ progress: p }),
      );
      this.setCompare({ running: false, results });
    } catch {
      this.setCompare({ running: false });
      this.toast(this.t.workerFailed, 'error');
    }
  }

  // ================================================================ challenges

  private setChallenge(patch: Partial<ChallengeState>): void {
    if (this.state.challenge) this.setState({ challenge: { ...this.state.challenge, ...patch } });
  }

  private challengeInput(save: SaveFile): BenchmarkInput | null {
    const ch = this.state.challenge && challengeById(this.state.challenge.id);
    if (!ch) return null;
    return { label: ch.id, save, minutes: ch.minutes, seed: ch.seed, settings: ch.settings, vehicles: ch.vehicles, timeOfDay: ch.timeOfDay };
  }

  async startChallenge(id: ChallengeId): Promise<void> {
    const ch = challengeById(id);
    if (!ch) return;
    this.pushHistory('challenge');
    this.sim.net.clear();
    ch.build(this.sim.net);
    this.sim.settings = sanitizeSettings({ ...this.sim.settings, ...ch.settings, tripVehicles: ch.vehicles });
    this.sim.resetRuntime();
    this.sim.timeOfDay = ch.timeOfDay;
    this.sim.addVehicles(ch.settings.trafficMode === 'trips' ? Math.round(ch.vehicles * demandProfile(ch.timeOfDay).total) : ch.vehicles);
    this.renderer?.invalidate();
    this.fit();
    const initial = this.sim.net.toJSON();
    this.setState({
      challenge: { id, initial, baseline: null, targets: null, result: null, resultStars: null, running: true, progress: 0 },
      panel: 'challenges',
      selection: null,
      welcome: false,
      menu: false,
    });
    try {
      const [r] = await this.measure([this.challengeInput(serialize(this.sim))!], (p) => this.setChallenge({ progress: p }));
      if (this.state.challenge?.id !== id) return;
      const baseline = metricValue(ch.metric, r);
      this.setChallenge({ baseline, targets: starTargets(ch.metric, baseline), running: false });
    } catch {
      this.setChallenge({ running: false });
      this.toast(this.t.workerFailed, 'error');
    }
  }

  /** Money spent on the current challenge so far. */
  challengeSpent(): number {
    const c = this.state.challenge;
    return c ? changeCost(c.initial, this.sim.net).total : 0;
  }

  async runChallengeTest(): Promise<void> {
    const c = this.state.challenge;
    const ch = c && challengeById(c.id);
    if (!c || !ch || c.running || !c.targets) return;
    if (this.challengeSpent() > ch.budget) {
      this.toast(this.t.overBudget, 'error');
      return;
    }
    this.setChallenge({ running: true, progress: 0, result: null, resultStars: null });
    try {
      const [r] = await this.measure([this.challengeInput(serialize(this.sim))!], (p) => this.setChallenge({ progress: p }));
      if (this.state.challenge?.id !== c.id) return;
      const value = metricValue(ch.metric, r);
      const earned = stars(ch.metric, value, c.targets);
      const best = { ...this.state.stars };
      if (earned > (best[c.id] ?? 0)) {
        best[c.id] = earned;
        try {
          storage()?.setItem(STARS_KEY, JSON.stringify(best));
        } catch {
          /* ignore */
        }
      }
      this.setState({ stars: best });
      this.setChallenge({ running: false, result: value, resultStars: earned });
    } catch {
      this.setChallenge({ running: false });
      this.toast(this.t.workerFailed, 'error');
    }
  }

  leaveChallenge(update = true): void {
    if (!this.state.challenge) return;
    if (update) this.setState({ challenge: null });
    else this.state = { ...this.state, challenge: null };
  }

  // ================================================================ OpenStreetMap

  private setOsm(patch: Partial<OsmState>): void {
    this.setState({ osm: { ...this.state.osm, ...patch } });
  }

  async searchPlaces(query: string): Promise<void> {
    const q = query.trim();
    if (!q) return;
    this.setOsm({ query: q, busy: 'search', results: null });
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(q)}&accept-language=${this.state.lang}`;
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { display_name: string; lat: string; lon: string }[];
      this.setOsm({ busy: null, results: data.map((d) => ({ name: d.display_name, lat: Number(d.lat), lon: Number(d.lon) })) });
    } catch {
      this.setOsm({ busy: null, results: [] });
      this.toast(this.t.osmFailed, 'error');
    }
  }

  async importPlace(place: Place): Promise<void> {
    this.setOsm({ busy: 'import' });
    try {
      const data = await fetchOverpass(overpassQuery(boxAround(place.lat, place.lon, this.state.osm.half)));
      this.pushHistory('osm');
      this.sim.net.clear();
      const report = importOsm(this.sim.net, data, { lat: place.lat, lon: place.lon });
      if (!this.sim.net.roads.size) {
        this.setOsm({ busy: null });
        this.toast(this.t.osmNothing, 'error');
        this.undo();
        return;
      }
      let laneMetres = 0;
      for (const r of this.sim.net.roads.values()) laneMetres += this.sim.net.roadLength(r) * r.lanes * (r.oneWay ? 1 : 2);
      this.sim.settings = sanitizeSettings({ ...this.sim.settings, trafficMode: 'trips', tripVehicles: Math.round(Math.min(900, Math.max(40, laneMetres / 45))) });
      this.sim.resetRuntime();
      this.sim.addVehicles(Math.round(this.sim.settings.tripVehicles * demandProfile(this.sim.timeOfDay).total));
      this.renderer?.invalidate();
      this.fit();
      this.leaveChallenge(false);
      this.setState({ panel: null, selection: null, following: null, osm: { ...this.state.osm, busy: null } });
      this.toast(fmt(this.t.osmDone, { roads: this.sim.net.roads.size, skipped: report.skipped }));
    } catch {
      this.setOsm({ busy: null });
      this.toast(this.t.osmFailed, 'error');
    }
  }

  setPhaseGreen(nodeId: number, phase: number, seconds: number): void {
    this.pushHistory(`green:${nodeId}:${phase}`);
    this.sim.net.setPhaseGreen(nodeId, phase, seconds);
    this.setState({});
  }

  removeVehicle(id: number): void {
    const v = this.sim.vehicles.find((x) => x.id === id);
    if (v) this.sim.removeVehicle(v);
    this.setState({ selection: null, following: this.state.following === id ? null : this.state.following });
  }

  fixVehicle(id: number): void {
    const v = this.sim.vehicles.find((x) => x.id === id);
    if (v) {
      v.disabled = null;
      v.crashedWith = null;
    }
  }

  deleteSelection(): void {
    const sel = this.state.selection;
    if (!sel) return;
    if (sel.kind === 'road') this.deleteRoad(sel.id);
    else if (sel.kind === 'node') this.deleteNode(sel.id);
    else if (sel.kind === 'stop') this.deleteStop(sel.id);
    else if (sel.kind === 'line') this.deleteLine(sel.id);
    else this.removeVehicle(sel.id);
  }

  fit(): void {
    const b = this.sim.net.bounds();
    if (b) this.camera.fit(b, Math.min(90, this.camera.width * 0.06));
    else {
      this.camera.x = 0;
      this.camera.y = 0;
      this.camera.zoom = 2;
    }
  }

  zoom(factor: number): void {
    this.camera.zoomAt({ x: this.camera.width / 2, y: this.camera.height / 2 }, factor);
  }

  select(sel: Selection): void {
    this.setState({ selection: sel, panel: sel ? null : this.state.panel });
  }

  // ================================================================ input

  private local(e: { clientX: number; clientY: number }): Vec2 {
    const rect = this.canvas!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  /** What is under the cursor, in order of priority: vehicle, junction, road. */
  hitTest(screen: Vec2, includeVehicles = true): Selection {
    const p = this.camera.toWorld(screen);
    const px = 1 / this.camera.zoom;
    if (includeVehicles) {
      const v = this.sim.vehicleAt(p, 3 * px);
      if (v) return { kind: 'vehicle', id: v.id };
    }
    const stop = this.stopAt(screen);
    if (stop !== null) return { kind: 'stop', id: stop };
    let bestNode: { id: number; d: number } | null = null;
    for (const j of this.sim.geometry.junctions.values()) {
      const d = dist(p, j.position);
      const radius = Math.max(j.degree >= 3 || j.deadEnd ? j.radius * 0.8 : 0, 9 * px);
      if (d <= radius && (!bestNode || d < bestNode.d)) bestNode = { id: j.node.id, d };
    }
    if (bestNode) return { kind: 'node', id: bestNode.id };
    const road = this.sim.net.findRoadNear(p, 50);
    if (road && road.distance <= roadHalfWidth(road.road) + 6 * px) return { kind: 'road', id: road.road.id };
    return null;
  }

  private resolveEndpoint(screen: Vec2): { endpoint: Endpoint; point: Vec2; snapped: boolean } {
    const px = 1 / this.camera.zoom;
    let p = this.camera.toWorld(screen);
    const node = this.sim.net.findNodeNear(p, Math.max(12 * px, 4));
    if (node) return { endpoint: { kind: 'node', nodeId: node.id }, point: { x: node.x, y: node.y }, snapped: true };
    const road = this.sim.net.findRoadNear(p, 60);
    if (road && road.distance <= roadHalfWidth(road.road) + 8 * px) {
      const len = this.sim.net.roadLength(road.road);
      const along = road.t * len;
      // Close to an end: snap to that junction instead of splitting off a stub.
      if (along < MIN_ROAD_LENGTH * 0.7) return { endpoint: { kind: 'node', nodeId: road.road.a }, point: this.sim.net.pos(road.road.a), snapped: true };
      if (len - along < MIN_ROAD_LENGTH * 0.7) return { endpoint: { kind: 'node', nodeId: road.road.b }, point: this.sim.net.pos(road.road.b), snapped: true };
      return { endpoint: { kind: 'road', roadId: road.road.id, point: road.point }, point: road.point, snapped: true };
    }
    if (this.chainStart && this.shift) {
      const start = this.sim.net.endpointPosition(this.chainStart);
      const ang = angleOf(sub(p, start));
      const step = Math.PI / 12;
      const snappedAngle = Math.round(ang / step) * step;
      p = add(start, fromAngle(snappedAngle, dist(start, p)));
    }
    if (this.state.gridSnap) p = { x: Math.round(p.x / GRID) * GRID, y: Math.round(p.y / GRID) * GRID };
    return { endpoint: { kind: 'free', point: p }, point: p, snapped: false };
  }

  private updatePreview(): void {
    if (this.state.tool !== 'road' || !this.cursor) {
      this.preview = null;
      this.snap = null;
      return;
    }
    const r = this.resolveEndpoint(this.cursor);
    this.snap = r.snapped ? r.point : null;
    if (!this.chainStart) {
      this.preview = null;
      return;
    }
    const plan = this.sim.net.planRoad(this.chainStart, r.endpoint);
    this.preview = { plan, lanes: this.state.roadLanes, oneWay: this.state.roadOneWay };
  }

  private cancelChain(): void {
    this.chainStart = null;
    this.preview = null;
    if (this.state.roadChainActive) this.setState({ roadChainActive: false });
  }

  private roadClick(screen: Vec2): void {
    const r = this.resolveEndpoint(screen);
    if (!this.chainStart) {
      this.chainStart = r.endpoint;
      this.setState({ roadChainActive: true });
      this.updatePreview();
      return;
    }
    const plan = this.sim.net.planRoad(this.chainStart, r.endpoint);
    if (!plan.ok) {
      const key = `err_${plan.error as BuildError}` as keyof Strings;
      this.toast(String(this.t[key] ?? plan.error), 'error');
      return;
    }
    this.pushHistory('');
    const res = this.sim.net.applyRoad(plan, {
      lanes: this.state.roadLanes,
      oneWay: this.state.roadOneWay,
      speedLimit: this.state.roadSpeed,
      quality: 1,
    });
    this.chainStart = { kind: 'node', nodeId: res.endNode };
    this.updatePreview();
  }

  private bulldoze(screen: Vec2): void {
    const hit = this.hitTest(screen);
    if (!hit) return;
    if (hit.kind === 'vehicle') this.removeVehicle(hit.id);
    else if (hit.kind === 'node') this.deleteNode(hit.id);
    else if (hit.kind === 'stop') this.deleteStop(hit.id);
    else if (hit.kind === 'road') this.deleteRoad(hit.id);
  }

  private bindInput(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    canvas.addEventListener('pointermove', (e) => this.onPointerMove(e));
    canvas.addEventListener('pointerup', (e) => this.onPointerUp(e));
    canvas.addEventListener('pointercancel', (e) => this.onPointerUp(e));
    canvas.addEventListener('pointerleave', () => {
      if (!this.drag) {
        this.cursor = null;
        this.preview = this.chainStart ? this.preview : null;
        this.setState({ hover: null });
      }
    });
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = Math.exp(-(e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY) * 0.0015);
        this.camera.zoomAt(this.local(e), factor);
        this.updatePreview();
      },
      { passive: false },
    );
    window.addEventListener('keydown', (e) => this.onKey(e, true));
    window.addEventListener('keyup', (e) => this.onKey(e, false));
  }

  private onPointerDown(e: PointerEvent): void {
    const p = this.local(e);
    this.canvas!.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.drag = { kind: 'pinch', start: p, last: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, moved: true, pinchDist: dist(a, b) };
      return;
    }
    if (e.button === 2 && this.state.tool === 'road' && this.chainStart) {
      this.cancelChain();
      return;
    }
    if (e.button === 0 && !this.space && this.state.tool === 'select') {
      const hit = this.hitTest(p, false);
      if (hit?.kind === 'node') {
        this.drag = { kind: 'node', start: p, last: p, moved: false, nodeId: hit.id };
        return;
      }
    }
    this.drag = { kind: 'pan', start: p, last: p, moved: false };
    this.setState({ following: e.button === 0 ? this.state.following : null });
  }

  private onPointerMove(e: PointerEvent): void {
    const p = this.local(e);
    this.shift = e.shiftKey;
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, p);
    const drag = this.drag;
    if (drag?.kind === 'pinch' && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const centre = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const d = dist(a, b);
      this.camera.panBy(centre.x - drag.last.x, centre.y - drag.last.y);
      if (drag.pinchDist) this.camera.zoomAt(centre, d / drag.pinchDist);
      drag.last = centre;
      drag.pinchDist = d;
      return;
    }
    if (drag) {
      if (!drag.moved && dist(p, drag.start) > 4) drag.moved = true;
      if (drag.kind === 'pan' && drag.moved) {
        this.camera.panBy(p.x - drag.last.x, p.y - drag.last.y);
        if (this.state.following !== null) this.setState({ following: null });
      } else if (drag.kind === 'node' && drag.moved && drag.nodeId !== undefined) {
        let w = this.camera.toWorld(p);
        if (this.state.gridSnap) w = { x: Math.round(w.x / GRID) * GRID, y: Math.round(w.y / GRID) * GRID };
        const ok = this.sim.net.canMoveNode(drag.nodeId, w);
        if (ok) {
          if (!drag.historyPushed) {
            this.pushHistory(`move:${drag.nodeId}:${performance.now()}`);
            drag.historyPushed = true;
          }
          this.sim.net.moveNode(drag.nodeId, w);
        }
        this.moveGhost = { nodeId: drag.nodeId, pos: w, ok };
      }
      drag.last = p;
    }
    this.cursor = p;
    if (!drag || drag.kind !== 'pan' || !drag.moved) {
      const hover = this.state.tool === 'road' ? null : this.hitTest(p, this.state.tool !== 'select' || true);
      if (JSON.stringify(hover) !== JSON.stringify(this.state.hover)) this.setState({ hover });
    }
    this.updatePreview();
    this.canvas!.style.cursor =
      drag?.kind === 'pan' && drag.moved ? 'grabbing' : this.state.tool === 'road' ? 'crosshair' : this.state.hover ? (this.state.hover.kind === 'node' && this.state.tool === 'select' ? 'move' : 'pointer') : 'default';
  }

  private onPointerUp(e: PointerEvent): void {
    const p = this.local(e);
    this.pointers.delete(e.pointerId);
    const drag = this.drag;
    this.drag = null;
    if (drag?.kind === 'pinch') return;
    if (drag?.kind === 'node') {
      if (this.moveGhost && !this.moveGhost.ok) this.toast(this.t.moveBlocked, 'error');
      this.moveGhost = null;
      if (!drag.moved) this.select({ kind: 'node', id: drag.nodeId! });
      return;
    }
    if (drag && drag.moved) return;
    if (e.button !== 0) return;
    if (this.state.tool === 'road') this.roadClick(p);
    else if (this.state.tool === 'bulldoze') this.bulldoze(p);
    else if (this.state.tool === 'transit') this.transitClick(p);
    else this.select(this.hitTest(p));
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    this.shift = e.shiftKey;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
    if (e.code === 'Space') {
      this.space = down;
      if (down && !e.repeat) {
        e.preventDefault();
        this.toggleRunning();
      }
      return;
    }
    if (!down) return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (ctrl && e.code === 'KeyY') {
      e.preventDefault();
      this.redo();
      return;
    }
    if (ctrl) return;
    switch (e.code) {
      case 'Escape':
        if (this.chainStart) this.cancelChain();
        else if (this.state.transitDraft.length) this.cancelDraft();
        else if (this.state.help || this.state.menu || this.state.panel) this.setState({ help: false, menu: false, panel: null });
        else if (this.state.tool !== 'select') this.setTool('select');
        else this.setState({ selection: null, following: null });
        break;
      case 'KeyV':
      case 'Digit1':
        this.setTool('select');
        break;
      case 'KeyR':
      case 'Digit2':
        this.setTool('road');
        break;
      case 'KeyX':
      case 'Digit4':
        this.setTool('bulldoze');
        break;
      case 'KeyB':
      case 'Digit3':
        this.setTool('transit');
        break;
      case 'KeyZ':
        this.setOverlay('zones');
        break;
      case 'Enter':
        if (this.state.tool === 'transit' && this.state.transitDraft.length >= 2) this.createLine();
        break;
      case 'Delete':
      case 'Backspace':
        this.deleteSelection();
        break;
      case 'KeyF':
        this.fit();
        break;
      case 'KeyT':
        this.setOverlay('traffic');
        break;
      case 'KeyQ':
        this.setOverlay('quality');
        break;
      case 'KeyN':
        this.toggleLabels();
        break;
      case 'Equal':
      case 'NumpadAdd':
        this.zoom(1.25);
        break;
      case 'Minus':
      case 'NumpadSubtract':
        this.zoom(0.8);
        break;
      case 'Slash':
        this.setState({ help: !this.state.help });
        break;
    }
  }
}
