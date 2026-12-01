import { LANE_WIDTH } from '../engine/constants';
import { type Geometry, roadHalfWidth } from '../engine/geometry';
import { type Vec2, add, angleOf, clamp, convexHull, dist, fromAngle, lerp, normalizeAngle, rightNormal, scale, sub } from '../engine/math';
import type { RoadPlan } from '../engine/network';
import { dominantZone } from '../engine/demand';
import { hash01 } from '../engine/random';
import type { Simulation } from '../engine/simulation';
import type { Vehicle } from '../engine/vehicle';
import { lineRoute, stopMarkers } from './transit';
import type { Camera } from './camera';
import { type Decor, buildDecor } from './decor';
import { coneSprite, glowSprite, grassTexture, pavementTexture, tintedGlow, treeSprite } from './effects';
import { type StaticScene, buildScene } from './scene';
import { vehicleSprite } from './sprites';

export type Overlay = 'none' | 'traffic' | 'quality' | 'zones';
export type Selection = { kind: 'road' | 'node' | 'vehicle' | 'stop' | 'line'; id: number } | null;

export const ZONE_COLORS = { homes: '#5fbf6a', work: '#4a8fe8', shops: '#f0a43a' } as const;

export interface RenderOptions {
  selection: Selection;
  hover: Selection;
  overlay: Overlay;
  labels: boolean;
  editing: boolean;
  /** Road being drawn. */
  preview: { plan: RoadPlan; lanes: number; oneWay: boolean } | null;
  /** Junction being dragged. */
  moveGhost: { nodeId: number; pos: Vec2; ok: boolean } | null;
  snap: Vec2 | null;
  deleteMode: boolean;
  transit: { draft: number[]; show: boolean; line: number | null };
  markers: { x: number; y: number; label: string }[];
}

const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** 0 at night, 1 in full daylight. */
export function daylight(hour: number): number {
  return smooth(5.2, 7.4, hour) * (1 - smooth(18.2, 20.4, hour));
}

/** Strength of the warm light around sunrise and sunset. */
function warmth(hour: number): number {
  const g = (c: number) => Math.exp(-((hour - c) * (hour - c)) / 1.2);
  return Math.max(g(6.6), g(19.2));
}

interface Drop {
  x: number;
  y: number;
  len: number;
  speed: number;
}

interface Splash {
  x: number;
  y: number;
  age: number;
}

interface LightSpot {
  kind: 'head' | 'brake' | 'tail' | 'amber' | 'lamp' | 'signal' | 'window';
  x: number;
  y: number;
  angle: number;
  color?: string;
  size?: number;
}

export class Renderer {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly light: HTMLCanvasElement;
  private readonly lctx: CanvasRenderingContext2D;
  private scene: StaticScene | null = null;
  private decor: Decor | null = null;
  private decorRevision = -1;
  private dpr = 1;
  private drops: Drop[] = [];
  private splashes: Splash[] = [];
  private lastTime = 0;
  private grassPattern: CanvasPattern | null = null;
  private pavePattern: CanvasPattern | null = null;
  private lights: LightSpot[] = [];
  private zoomCache = 1;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d', { alpha: false })!;
    this.light = document.createElement('canvas');
    this.lctx = this.light.getContext('2d')!;
  }

  resize(width: number, height: number, dpr: number): void {
    this.dpr = dpr;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    // The light map is soft, so half resolution is indistinguishable and four times cheaper.
    this.light.width = Math.ceil(this.canvas.width / 2);
    this.light.height = Math.ceil(this.canvas.height / 2);
  }

  /** Drops cached map artwork, e.g. after loading a new city. */
  invalidate(): void {
    this.scene = null;
    this.decorRevision = -1;
  }

  private ensureScene(sim: Simulation): StaticScene {
    const g = sim.geometry;
    if (!this.scene || this.scene.revision !== g.revision) this.scene = buildScene(g);
    // Decorations are costlier; rebuild them lazily when the map settles.
    if (this.decorRevision !== g.revision) {
      this.decor = buildDecor(sim.net, g);
      this.decorRevision = g.revision;
    }
    return this.scene;
  }

  private worldTransform(cam: Camera): void {
    const k = this.dpr * cam.zoom;
    this.ctx.setTransform(k, 0, 0, k, this.dpr * (cam.width / 2 - cam.x * cam.zoom), this.dpr * (cam.height / 2 - cam.y * cam.zoom));
  }

  private screenTransform(): void {
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  render(sim: Simulation, cam: Camera, alpha: number, opts: RenderOptions, now: number): void {
    const realDt = this.lastTime ? clamp((now - this.lastTime) / 1000, 0, 0.1) : 0;
    this.lastTime = now;
    const ctx = this.ctx;
    const scene = this.ensureScene(sim);
    const decor = this.decor!;
    const g = sim.geometry;
    const hour = sim.timeOfDay;
    const day = daylight(hour);
    const dark = 1 - day;
    const rain = sim.weather.intensity;
    const view = cam.viewport(30);
    const px = cam.zoom * this.dpr; // device pixels per metre
    this.zoomCache = cam.zoom;
    this.lights = [];

    // Sun: rises in the east (+x) at 6, south (+y) at noon, sets in the west at 18.
    const sunAngle = ((hour - 6) / 12) * Math.PI;
    const elevation = Math.max(0.12, Math.sin(clamp((hour - 6) / 12, 0, 1) * Math.PI));
    const shadowDir = fromAngle(sunAngle + Math.PI);
    const shadowLen = Math.min(2.6, 0.55 / Math.tan(elevation * 1.1));
    const shadowAlpha = 0.3 * day * (1 - rain * 0.6);

    // ---------------------------------------------------------- ground
    this.screenTransform();
    ctx.fillStyle = '#7fa35e';
    ctx.fillRect(0, 0, cam.width, cam.height);
    this.worldTransform(cam);
    if (!this.grassPattern) this.grassPattern = ctx.createPattern(grassTexture(), 'repeat');
    if (!this.pavePattern) this.pavePattern = ctx.createPattern(pavementTexture(), 'repeat');
    this.grassPattern?.setTransform(new DOMMatrix().scale(0.3));
    this.pavePattern?.setTransform(new DOMMatrix().scale(0.12));
    ctx.fillStyle = this.grassPattern ?? '#7fa35e';
    ctx.fillRect(view.minX, view.minY, view.maxX - view.minX, view.maxY - view.minY);

    // City blocks.
    for (const b of decor.blocks) {
      if (!polyVisible(b.poly, view)) continue;
      ctx.beginPath();
      polyPath(ctx, b.poly);
      ctx.fillStyle = b.park ? 'rgba(98,150,80,0.55)' : (this.pavePattern ?? '#c9c6bd');
      ctx.fill();
      if (!b.park) {
        ctx.strokeStyle = 'rgba(0,0,0,0.08)';
        ctx.lineWidth = 0.3;
        ctx.stroke();
      }
      if (b.courtyard) {
        ctx.beginPath();
        polyPath(ctx, b.courtyard);
        ctx.fillStyle = '#86a964';
        ctx.fill();
        ctx.strokeStyle = 'rgba(70,90,50,0.35)';
        ctx.lineWidth = 0.6;
        ctx.stroke();
      }
    }

    // Building and tree shadows.
    if (shadowAlpha > 0.01) {
      ctx.fillStyle = `rgba(20,30,20,${shadowAlpha})`;
      ctx.beginPath();
      for (const b of decor.buildings) {
        if (!polyVisible(b.poly, view)) continue;
        const off = scale(shadowDir, b.height * shadowLen * 0.5);
        shadowPath(ctx, b.poly, off);
      }
      ctx.fill();
      ctx.beginPath();
      for (const t of decor.trees) {
        if (t.x < view.minX || t.x > view.maxX || t.y < view.minY || t.y > view.maxY) continue;
        const o = scale(shadowDir, t.r * shadowLen * 0.9);
        ctx.moveTo(t.x + o.x + t.r, t.y + o.y);
        ctx.arc(t.x + o.x, t.y + o.y, t.r, 0, Math.PI * 2);
      }
      ctx.fill();
    }

    // ---------------------------------------------------------- roads
    ctx.fillStyle = mix('#b8b9b4', '#8f9396', rain * 0.5);
    ctx.fill(scene.sidewalk);
    ctx.fillStyle = '#8b8d89';
    ctx.fill(scene.curb);
    ctx.fillStyle = mix('#41454b', '#2b2f35', rain * 0.8);
    ctx.fill(scene.asphalt);

    this.drawWear(sim, scene, view, px);
    if (rain > 0.02) {
      // Wet sheen.
      ctx.fillStyle = `rgba(120,150,190,${0.1 * rain})`;
      ctx.fill(scene.asphalt);
    }

    // Markings.
    const paint = `rgba(240,240,232,${0.88 - rain * 0.2})`;
    if (px > 1.2) {
      ctx.lineCap = 'butt';
      ctx.strokeStyle = 'rgba(232,197,71,0.9)';
      ctx.lineWidth = 0.15;
      ctx.stroke(scene.centreSolid);
      ctx.setLineDash([3, 4]);
      ctx.stroke(scene.centreDashed);
      ctx.strokeStyle = paint;
      ctx.setLineDash([3, 6]);
      ctx.lineWidth = 0.14;
      ctx.stroke(scene.laneDashed);
      ctx.setLineDash([]);
      ctx.lineWidth = 0.15;
      if (px > 2.5) ctx.stroke(scene.edges);
      ctx.fillStyle = paint;
      ctx.fill(scene.stopLines);
      if (px > 2) {
        ctx.fill(scene.zebras);
        ctx.fill(scene.arrows);
      }
      ctx.fill(scene.oneWay);
    } else {
      ctx.strokeStyle = 'rgba(232,197,71,0.6)';
      ctx.lineWidth = 0.6 / cam.zoom;
      ctx.stroke(scene.centreSolid);
      ctx.stroke(scene.centreDashed);
      ctx.fillStyle = paint;
      ctx.fill(scene.oneWay);
    }

    // Bus lanes, roundabout islands and give-way markings.
    ctx.fillStyle = `rgba(178,52,44,${0.55 - rain * 0.15})`;
    ctx.fill(scene.busLanes);
    if (px > 4) {
      ctx.fillStyle = 'rgba(245,240,230,0.85)';
      ctx.font = 'bold 1.6px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const m of scene.busMarks) {
        if (m.x < view.minX || m.x > view.maxX || m.y < view.minY || m.y > view.maxY) continue;
        ctx.save();
        ctx.translate(m.x, m.y);
        ctx.rotate(m.angle + Math.PI / 2);
        ctx.fillText('BUS', 0, 0);
        ctx.restore();
      }
    }
    for (const isl of scene.islands) {
      ctx.fillStyle = '#8b8d89';
      ctx.beginPath();
      ctx.arc(isl.x, isl.y, isl.island + 0.35, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = mix('#7fae5f', '#5f8a48', rain * 0.5);
      ctx.beginPath();
      ctx.arc(isl.x, isl.y, isl.island, 0, Math.PI * 2);
      ctx.fill();
      if (px > 1.2) {
        ctx.strokeStyle = paint;
        ctx.lineWidth = 0.15;
        ctx.setLineDash([2, 2.5]);
        ctx.beginPath();
        ctx.arc(isl.x, isl.y, isl.outer - 0.35, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      const tree = treeSprite(Math.floor(hash01(Math.round(isl.x * 7 + isl.y * 3)) * 4));
      const size = Math.min(isl.island * 1.3, 9);
      ctx.drawImage(tree, isl.x - size / 2, isl.y - size / 2, size, size);
    }
    if (px > 2) {
      ctx.fillStyle = paint;
      ctx.fill(scene.giveWay);
    }

    this.drawOverlay(sim, scene, opts.overlay);
    this.drawRoadworks(sim, g, px, now);
    this.drawSelection(sim, scene, opts);

    // Signal bars on the stop lines (readable at any zoom).
    for (const head of scene.signals) {
      const color = sim.signals.colorFor(head.approach);
      if (!color) continue;
      const [a, b] = head.approach.stopLine;
      ctx.strokeStyle = color === 'green' ? '#33d17a' : color === 'yellow' ? '#f6c744' : '#e5484d';
      ctx.lineWidth = px > 2 ? 0.45 : 1.4;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    // ---------------------------------------------------------- vehicles
    const stops = sim.net.stops.size ? stopMarkers(sim) : [];
    this.drawStopBays(stops, px);
    this.drawVehicles(sim, cam, alpha, view, px, now, shadowDir, shadowAlpha, dark, opts);
    this.drawPedestrians(sim, alpha, view, px);

    // ---------------------------------------------------------- trees, buildings, street furniture
    for (const t of decor.trees) {
      if (t.x < view.minX || t.x > view.maxX || t.y < view.minY || t.y > view.maxY) continue;
      const s = treeSprite(t.variant);
      const size = t.r * 2.6;
      ctx.drawImage(s, t.x - size / 2, t.y - size / 2, size, size);
    }
    this.drawBuildings(decor, view, dark, now);
    this.drawStreetFurniture(sim, scene, view, px, dark);
    this.drawStopSigns(sim, stops, px, opts);

    // ---------------------------------------------------------- night and dusk
    if (dark > 0.02) this.drawLighting(cam, dark);
    const warm = warmth(hour) * (1 - rain * 0.7);
    if (warm > 0.02) {
      this.screenTransform();
      ctx.fillStyle = `rgba(255,140,60,${0.12 * warm})`;
      ctx.fillRect(0, 0, cam.width, cam.height);
    }
    if (rain > 0.01) this.drawRain(cam, rain, realDt);

    // ---------------------------------------------------------- labels and editor overlays
    if (opts.labels) this.drawLabels(sim, scene, cam, dark);
    this.worldTransform(cam);
    if (opts.transit.show) this.drawLines(sim, stops, cam, opts);
    this.drawEditorOverlays(sim, cam, opts);
    this.drawMarkers(cam, opts, now);
  }

  // ================================================================== transit, people, markers

  private drawStopBays(stops: ReturnType<typeof stopMarkers>, px: number): void {
    if (px < 1.5) return;
    const ctx = this.ctx;
    // A yellow box marking on the kerbside lane where buses stop.
    ctx.strokeStyle = 'rgba(242,193,78,0.85)';
    ctx.lineWidth = 0.18;
    for (const m of stops) {
      if (!m.kerb) continue;
      ctx.save();
      ctx.translate(m.kerb.x, m.kerb.y);
      ctx.rotate(m.heading);
      ctx.beginPath();
      ctx.rect(-12, -1.3, 13, 2.6);
      for (let x = -12; x < 1; x += 1.3) {
        ctx.moveTo(x, 1.3);
        ctx.lineTo(x + 0.65, -1.3);
      }
      ctx.stroke();
      ctx.restore();
    }
  }

  private drawStopSigns(sim: Simulation, stops: ReturnType<typeof stopMarkers>, px: number, opts: RenderOptions): void {
    const ctx = this.ctx;
    const unit = 1 / Math.max(this.zoomCache, 0.01);
    const selected = opts.selection?.kind === 'stop' ? opts.selection.id : -1;
    const hovered = opts.hover?.kind === 'stop' ? opts.hover.id : -1;
    for (const m of stops) {
      const r = Math.max(1.3, 6 * unit);
      const inDraft = opts.transit.draft.includes(m.stop.id);
      ctx.fillStyle = m.place ? '#1f6fd1' : '#9aa0a6';
      ctx.strokeStyle = m.stop.id === selected || inDraft ? '#ffd23f' : m.stop.id === hovered ? '#bfe3ff' : '#fff';
      ctx.lineWidth = Math.max(0.3, (m.stop.id === selected || inDraft ? 2.5 : 1.5) * unit);
      ctx.beginPath();
      ctx.roundRect(m.x - r, m.y - r, r * 2, r * 2, r * 0.35);
      ctx.fill();
      ctx.stroke();
      if (px > 2) {
        // A tiny bus.
        ctx.fillStyle = '#fff';
        ctx.fillRect(m.x - r * 0.55, m.y - r * 0.45, r * 1.1, r * 0.75);
        ctx.fillStyle = '#1f6fd1';
        ctx.fillRect(m.x - r * 0.42, m.y - r * 0.32, r * 0.84, r * 0.28);
        ctx.fillStyle = '#fff';
        ctx.fillRect(m.x - r * 0.4, m.y + r * 0.32, r * 0.22, r * 0.18);
        ctx.fillRect(m.x + r * 0.18, m.y + r * 0.32, r * 0.22, r * 0.18);
      }
      // Lines serving the stop, as coloured dots.
      let k = 0;
      for (const line of sim.net.lines.values()) {
        if (!line.stops.includes(m.stop.id)) continue;
        ctx.fillStyle = line.color;
        ctx.beginPath();
        ctx.arc(m.x - r + k * r * 0.7 + r * 0.35, m.y + r * 1.45, r * 0.32, 0, Math.PI * 2);
        ctx.fill();
        k++;
      }
    }
  }

  private drawLines(sim: Simulation, stops: ReturnType<typeof stopMarkers>, cam: Camera, opts: RenderOptions): void {
    const ctx = this.ctx;
    const unit = 1 / cam.zoom;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const line of sim.net.lines.values()) {
      const focus = opts.transit.line === null || opts.transit.line === line.id;
      ctx.globalAlpha = focus ? 0.85 : 0.25;
      ctx.strokeStyle = line.color;
      ctx.lineWidth = Math.max(1, 4 * unit);
      for (const leg of lineRoute(sim, line)) {
        if (leg.length < 2) continue;
        ctx.beginPath();
        leg.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    // The line being drawn.
    const draft = opts.transit.draft.map((id) => stops.find((m) => m.stop.id === id)).filter(Boolean) as ReturnType<typeof stopMarkers>;
    if (draft.length) {
      ctx.strokeStyle = '#ffd23f';
      ctx.lineWidth = 3 * unit;
      ctx.setLineDash([8 * unit, 6 * unit]);
      ctx.beginPath();
      draft.forEach((m, i) => (i ? ctx.lineTo(m.x, m.y) : ctx.moveTo(m.x, m.y)));
      ctx.stroke();
      ctx.setLineDash([]);
      this.screenTransform();
      ctx.font = '700 11px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      draft.forEach((m, i) => {
        const p = cam.toScreen(m);
        ctx.fillStyle = '#ffd23f';
        ctx.beginPath();
        ctx.arc(p.x + 12, p.y - 12, 8, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#1b1f27';
        ctx.fillText(String(i + 1), p.x + 12, p.y - 11.5);
      });
      this.worldTransform(cam);
    }
    ctx.lineCap = 'butt';
  }

  private drawPedestrians(sim: Simulation, alpha: number, view: ReturnType<Camera['viewport']>, px: number): void {
    if (px < 1.2) return;
    const ctx = this.ctx;
    for (const p of sim.pedestrians.list) {
      const x = lerp(p.px, p.x, alpha);
      const y = lerp(p.py, p.y, alpha);
      if (x < view.minX || x > view.maxX || y < view.minY || y > view.maxY) continue;
      const walking = p.phase !== 'wait';
      const swing = walking ? Math.sin((p.t / 0.7) * Math.PI) * 0.12 : 0;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(p.heading);
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      ctx.beginPath();
      ctx.ellipse(0.08, 0.08, 0.32, 0.4, 0, 0, Math.PI * 2);
      ctx.fill();
      // Shoulders, then the head.
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.ellipse(swing, 0, 0.2, 0.34, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#3b2a20';
      ctx.beginPath();
      ctx.arc(0.02, 0, 0.14, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  private drawMarkers(cam: Camera, opts: RenderOptions, now: number): void {
    if (!opts.markers.length) return;
    const ctx = this.ctx;
    this.screenTransform();
    const pulse = (now % 1400) / 1400;
    ctx.font = '700 12px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const m of opts.markers) {
      const p = cam.toScreen(m);
      ctx.strokeStyle = `rgba(229,72,77,${0.9 * (1 - pulse)})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 16 + pulse * 22, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#e5484d';
      ctx.beginPath();
      ctx.arc(p.x, p.y, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(m.label, p.x, p.y + 0.5);
    }
    this.worldTransform(cam);
  }

  // ================================================================== pieces

  private drawWear(sim: Simulation, scene: StaticScene, view: ReturnType<Camera['viewport']>, px: number): void {
    if (px < 1.5) return;
    const ctx = this.ctx;
    const patches = new Path2D();
    const holes = new Path2D();
    const cracks = new Path2D();
    for (const w of scene.wear) {
      if (w.x < view.minX || w.x > view.maxX || w.y < view.minY || w.y > view.maxY) continue;
      const road = sim.net.roads.get(w.roadId);
      if (!road) continue;
      const damage = 1 - road.quality;
      if (w.threshold > damage * 1.15) continue;
      const d = fromAngle(w.angle);
      const n = rightNormal(w.angle);
      if (w.kind === 0) {
        const a = add({ x: w.x, y: w.y }, scale(d, -w.size));
        const b = add({ x: w.x, y: w.y }, scale(n, w.size * 0.4));
        const c = add({ x: w.x, y: w.y }, scale(d, w.size * 0.9));
        const e = add(c, scale(n, -w.size * 0.5));
        cracks.moveTo(a.x, a.y);
        cracks.lineTo(b.x, b.y);
        cracks.lineTo(c.x, c.y);
        cracks.lineTo(e.x, e.y);
      } else if (w.kind === 1) {
        const s = w.size * 1.3;
        patches.moveTo(w.x - s, w.y - s * 0.6);
        patches.rect(w.x - s, w.y - s * 0.6, s * 2, s * 1.2);
      } else {
        holes.moveTo(w.x + w.size * 0.45, w.y);
        holes.ellipse(w.x, w.y, w.size * 0.45, w.size * 0.3, w.angle, 0, Math.PI * 2);
      }
    }
    ctx.fillStyle = 'rgba(90,92,96,0.55)';
    ctx.fill(patches);
    ctx.fillStyle = 'rgba(18,18,20,0.75)';
    ctx.fill(holes);
    ctx.strokeStyle = 'rgba(20,20,22,0.7)';
    ctx.lineWidth = 0.08;
    ctx.stroke(cracks);
  }

  private drawOverlay(sim: Simulation, scene: StaticScene, overlay: string): void {
    if (overlay === 'none') return;
    const ctx = this.ctx;
    const zones = overlay === 'zones' ? sim.zoneMap() : null;
    for (const [id, shape] of scene.roadShapes) {
      const road = sim.net.roads.get(id);
      if (!road) continue;
      if (zones) {
        const mix = zones.get(id);
        if (!mix) continue;
        ctx.fillStyle = ZONE_COLORS[dominantZone(mix)];
        ctx.globalAlpha = 0.35 + 0.4 * Math.max(mix.homes, mix.work, mix.shops);
        ctx.fill(shape);
        ctx.globalAlpha = 1;
        continue;
      }
      let value: number;
      if (overlay === 'traffic') {
        value = Math.max(sim.congestion(id, 0), road.oneWay ? 0 : sim.congestion(id, 1));
        value = clamp(value * 1.6, 0, 1);
      } else value = 1 - road.quality;
      const hue = 130 - value * 130;
      const light = overlay === 'traffic' && value > 0.85 ? 32 : 48;
      ctx.fillStyle = `hsla(${hue},85%,${light}%,0.62)`;
      ctx.fill(shape);
    }
  }

  private drawRoadworks(sim: Simulation, g: Geometry, px: number, now: number): void {
    if (!sim.repairing.size) return;
    const ctx = this.ctx;
    for (const id of sim.repairing) {
      const rg = g.roads.get(id);
      if (!rg) continue;
      const n = rightNormal(rg.angle);
      const d = fromAngle(rg.angle);
      // Striped work zone along the right edge of the road.
      const w = Math.min(LANE_WIDTH * 0.6, rg.halfWidth);
      const start = add(add(rg.pA, scale(d, rg.length * 0.2)), scale(n, rg.halfWidth - w));
      const len = rg.length * 0.6;
      ctx.save();
      ctx.translate(start.x, start.y);
      ctx.rotate(rg.angle);
      ctx.fillStyle = 'rgba(255,170,40,0.35)';
      ctx.fillRect(0, 0, len, w);
      if (px > 2) {
        for (let s = 0; s <= len; s += 4) {
          ctx.fillStyle = '#ff7a1a';
          ctx.beginPath();
          ctx.arc(s, -0.2, 0.32, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#fff';
          ctx.beginPath();
          ctx.arc(s, -0.2, 0.14, 0, Math.PI * 2);
          ctx.fill();
        }
        // Flashing beacon.
        if (Math.floor(now / 400) % 2 === 0) this.lights.push({ kind: 'amber', x: start.x, y: start.y, angle: 0, size: 3 });
      }
      ctx.restore();
    }
  }

  private drawSelection(sim: Simulation, scene: StaticScene, opts: RenderOptions): void {
    const ctx = this.ctx;
    const outline = (sel: Selection, color: string, width: number) => {
      if (!sel) return;
      let shape: Path2D | undefined;
      if (sel.kind === 'road') shape = scene.roadShapes.get(sel.id);
      if (sel.kind === 'node') shape = scene.junctionShapes.get(sel.id);
      if (!shape) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke(shape);
      ctx.fillStyle = color.replace(/[\d.]+\)$/, '0.12)');
      ctx.fill(shape);
    };
    if (opts.hover && (opts.hover.kind !== opts.selection?.kind || opts.hover.id !== opts.selection?.id)) {
      outline(opts.hover, opts.deleteMode ? 'rgba(255,80,80,0.9)' : 'rgba(120,200,255,0.75)', 0.6);
    }
    outline(opts.selection, 'rgba(70,180,255,1)', 0.9);
    void sim;
  }

  private drawVehicles(
    sim: Simulation,
    cam: Camera,
    alpha: number,
    view: ReturnType<Camera['viewport']>,
    px: number,
    now: number,
    shadowDir: Vec2,
    shadowAlpha: number,
    dark: number,
    opts: RenderOptions,
  ): void {
    const ctx = this.ctx;
    const blinkOn = Math.floor(now / 380) % 2 === 0;
    const selected = opts.selection?.kind === 'vehicle' ? opts.selection.id : -1;
    const hovered = opts.hover?.kind === 'vehicle' ? opts.hover.id : -1;
    const simple = px < 3;

    // Planned path of the selected vehicle.
    const sv = sim.vehicles.find((v) => v.id === selected);
    if (sv) this.drawRoute(sv, sim);

    for (const v of sim.vehicles) {
      const x = lerp(v.px, v.x, alpha);
      const y = lerp(v.py, v.y, alpha);
      if (x < view.minX || x > view.maxX || y < view.minY || y > view.maxY) continue;
      const h = v.pheading + normalizeAngle(v.heading - v.pheading) * alpha;
      const L = v.length;
      const W = v.width;
      ctx.save();
      ctx.translate(x, y);
      if (shadowAlpha > 0.01) {
        ctx.fillStyle = `rgba(0,0,0,${shadowAlpha * 0.75})`;
        const o = scale(shadowDir, 0.45 * (v.kind === 'bus' || v.kind === 'truck' ? 2 : 1));
        ctx.save();
        ctx.translate(o.x, o.y);
        ctx.rotate(h);
        roundRectPath(ctx, -L / 2 + 0.1, -W / 2 + 0.1, L - 0.2, W - 0.2, 0.5);
        ctx.fill();
        ctx.restore();
      }
      ctx.rotate(h);
      if (v.id === selected || v.id === hovered) {
        ctx.strokeStyle = v.id === selected ? 'rgba(70,180,255,1)' : opts.deleteMode ? 'rgba(255,80,80,0.95)' : 'rgba(140,210,255,0.8)';
        ctx.lineWidth = Math.max(0.3, 2 / cam.zoom);
        ctx.strokeRect(-L / 2 - 0.6, -W / 2 - 0.6, L + 1.2, W + 1.2);
      }
      if (simple) {
        ctx.fillStyle = v.color;
        ctx.fillRect(-L / 2, -W / 2, L, W);
        ctx.fillStyle = 'rgba(0,0,0,0.35)';
        ctx.fillRect(L / 2 - L * 0.42, -W / 2 + 0.15, L * 0.18, W - 0.3);
      } else {
        const sp = vehicleSprite(v.kind, v.color, L, W, px);
        ctx.drawImage(sp.image, -L / 2 - sp.pad, -W / 2 - sp.pad, L + sp.pad * 2, W + sp.pad * 2);
      }

      // Dynamic lights.
      const braking = v.braking || (v.v < 0.2 && !v.disabled);
      const hazard = v.disabled !== null;
      if (braking && !hazard) {
        ctx.fillStyle = '#ff2a2a';
        ctx.fillRect(-L / 2 - 0.02, -W / 2 + 0.1, 0.16, 0.45);
        ctx.fillRect(-L / 2 - 0.02, W / 2 - 0.55, 0.16, 0.45);
      }
      const left = hazard || v.blinker === -1;
      const right = hazard || v.blinker === 1;
      if (blinkOn && (left || right)) {
        ctx.fillStyle = '#ffb02e';
        if (left) {
          ctx.fillRect(L / 2 - 0.35, -W / 2 - 0.05, 0.3, 0.22);
          ctx.fillRect(-L / 2, -W / 2 - 0.05, 0.3, 0.22);
        }
        if (right) {
          ctx.fillRect(L / 2 - 0.35, W / 2 - 0.17, 0.3, 0.22);
          ctx.fillRect(-L / 2, W / 2 - 0.17, 0.3, 0.22);
        }
      }
      if (v.disabled) this.drawIncident(v, L, W, now);
      const flashing = v.siren || v.emergency?.state === 'onScene';
      if (flashing) {
        const phase = Math.floor(now / 160) % 2;
        ctx.fillStyle = phase ? '#3b82ff' : '#ff3b3b';
        ctx.fillRect(L / 2 - 1.75, phase ? -W / 2 + 0.3 : 0, 0.3, W / 2 - 0.3);
      }
      if (v.service && px > 6) {
        // Line number on the roof.
        const line = sim.net.lines.get(v.service.line);
        if (line) {
          ctx.fillStyle = '#fff';
          ctx.font = 'bold 1.3px Inter, system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.rotate(Math.PI / 2);
          ctx.fillText(line.name, 0, 0);
        }
      }
      ctx.restore();
      if (flashing) {
        const phase = Math.floor(now / 160) % 2;
        this.lights.push({ kind: 'signal', x, y, angle: h, color: phase ? '#3b82ff' : '#ff3b3b' });
      }

      // Lights for the night pass.
      if (dark > 0.02) {
        const f = fromAngle(h);
        const n = rightNormal(h);
        const front = add({ x, y }, scale(f, L / 2));
        const back = add({ x, y }, scale(f, -L / 2));
        if (!v.disabled) this.lights.push({ kind: 'head', x: front.x, y: front.y, angle: h });
        if (braking || px > 2) this.lights.push({ kind: braking ? 'brake' : 'tail', x: back.x, y: back.y, angle: h });
        if (blinkOn && (left || right)) this.lights.push({ kind: 'amber', x: hazard ? x : right ? x + n.x * W * 0.5 : x - n.x * W * 0.5, y: hazard ? y : right ? y + n.y * W * 0.5 : y - n.y * W * 0.5, angle: h, size: hazard ? 4 : 2 });
      } else if (blinkOn && hazard) {
        this.lights.push({ kind: 'amber', x, y, angle: h, size: 3 });
      }
    }
  }

  private drawIncident(v: Vehicle, L: number, W: number, now: number): void {
    const ctx = this.ctx;
    // Warning triangle placed behind the vehicle.
    const tx = -L / 2 - 4;
    ctx.fillStyle = '#e5484d';
    ctx.beginPath();
    ctx.moveTo(tx, -0.55);
    ctx.lineTo(tx + 0.95, 0);
    ctx.lineTo(tx, 0.55);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(tx + 0.18, -0.3);
    ctx.lineTo(tx + 0.68, 0);
    ctx.lineTo(tx + 0.18, 0.3);
    ctx.closePath();
    ctx.fill();
    if (v.disabled?.kind === 'accident') {
      // Glass and debris.
      for (let i = 0; i < 14; i++) {
        const a = hash01(v.id * 31 + i) * Math.PI * 2;
        const r = 0.6 + hash01(v.id * 17 + i) * 1.8;
        const x = L / 2 + Math.cos(a) * r * 0.8;
        const y = Math.sin(a) * r;
        ctx.fillStyle = i % 3 === 0 ? 'rgba(200,225,240,0.9)' : 'rgba(60,60,60,0.85)';
        ctx.fillRect(x, y, 0.18, 0.14);
      }
      // Smoke puff.
      const t = (now / 1000) % 3;
      ctx.fillStyle = `rgba(200,200,200,${0.35 * (1 - t / 3)})`;
      ctx.beginPath();
      ctx.arc(L / 2 - 0.6 + t * 0.6, -t * 0.4, 0.6 + t * 0.7, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Raised bonnet.
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      ctx.fillRect(L / 2 - 1.2, -W / 2 + 0.2, 0.25, W - 0.4);
    }
  }

  private drawRoute(v: Vehicle, sim?: Simulation): void {
    const ctx = this.ctx;
    if (sim && v.target) {
      // The whole way to the destination, then a flag there.
      const lane = v.connector ? v.connector.to : v.lane;
      const groups = lane.road.id === v.target.roadId && lane.dir === v.target.dir ? [] : sim.router.path({ roadId: lane.road.id, dir: lane.dir }, v.target, sim.conditions);
      const pts: Vec2[] = [{ x: v.x, y: v.y }];
      if (v.connector) pts.push(lane.start);
      pts.push(lane.end);
      for (const g of groups) pts.push(g[0].start, g[0].end);
      pts[pts.length - 1] = { x: v.target.x, y: v.target.y };
      ctx.strokeStyle = 'rgba(70,180,255,0.45)';
      ctx.lineWidth = 1.2;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
      const t = v.target;
      ctx.fillStyle = '#1f6fd1';
      ctx.beginPath();
      ctx.arc(t.x, t.y, 1.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 0.5;
      ctx.stroke();
    }
    // From the vehicle to a little way past its next junction.
    const turn = v.connector ?? v.next;
    const pts: Vec2[] = v.connector ? [] : [{ x: v.x, y: v.y }, v.lane.end];
    if (turn) {
      pts.push(...turn.path.points);
      pts.push(add(turn.to.start, scale(fromAngle(turn.to.heading), Math.min(25, turn.to.length))));
    }
    ctx.strokeStyle = 'rgba(70,180,255,0.9)';
    ctx.lineWidth = 0.6;
    ctx.setLineDash([1.6, 1.2]);
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.stroke();
    ctx.setLineDash([]);
  }

  private drawBuildings(decor: Decor, view: ReturnType<Camera['viewport']>, dark: number, now: number): void {
    const ctx = this.ctx;
    void now;
    for (const b of decor.buildings) {
      if (!polyVisible(b.poly, view)) continue;
      ctx.beginPath();
      polyPath(ctx, b.poly);
      ctx.fillStyle = b.roof;
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,0.25)';
      ctx.lineWidth = 0.25;
      ctx.stroke();
      // Parapet highlight.
      ctx.beginPath();
      const c = centroid(b.poly);
      polyPath(ctx, b.poly.map((p) => add(c, scale(sub(p, c), 0.88))));
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.lineWidth = 0.35;
      ctx.stroke();
      for (const d of b.details) {
        ctx.beginPath();
        polyPath(ctx, d);
        ctx.fillStyle = 'rgba(210,212,215,0.9)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.2)';
        ctx.lineWidth = 0.1;
        ctx.stroke();
      }
      if (dark > 0.3 && this.dpr * this.zoomCache > 1) {
        // Some windows are lit at night: a warm glow spilling from the building.
        const h = hash01(Math.round(c.x * 13 + c.y * 7));
        if (h < 0.55) this.lights.push({ kind: 'window', x: c.x, y: c.y, angle: 0, size: Math.sqrt(polyAreaAbs(b.poly)) * 0.9 });
      }
    }
  }

  private drawStreetFurniture(sim: Simulation, scene: StaticScene, view: ReturnType<Camera['viewport']>, px: number, dark: number): void {
    const ctx = this.ctx;
    const inView = (x: number, y: number) => x >= view.minX && x <= view.maxX && y >= view.minY && y <= view.maxY;
    // Lamp posts.
    if (px > 2) {
      ctx.fillStyle = '#3a3d42';
      for (const l of scene.lamps) {
        if (!inView(l.x, l.y)) continue;
        ctx.beginPath();
        ctx.arc(l.x, l.y, 0.22, 0, Math.PI * 2);
        ctx.fill();
        const arm = add(l, fromAngle(l.angle, 1.4));
        ctx.strokeStyle = '#3a3d42';
        ctx.lineWidth = 0.12;
        ctx.beginPath();
        ctx.moveTo(l.x, l.y);
        ctx.lineTo(arm.x, arm.y);
        ctx.stroke();
        ctx.fillStyle = dark > 0.3 ? '#fff2c4' : '#c9ccd0';
        ctx.beginPath();
        ctx.ellipse(arm.x, arm.y, 0.35, 0.2, l.angle, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#3a3d42';
      }
    }
    if (dark > 0.02) for (const l of scene.lamps) if (inView(l.x, l.y)) this.lights.push({ kind: 'lamp', ...add(l, fromAngle(l.angle, 1.4)), angle: 0 });

    // Traffic signal heads.
    for (const head of scene.signals) {
      if (!inView(head.x, head.y)) continue;
      const color = sim.signals.colorFor(head.approach);
      if (!color) continue;
      const active = color === 'green' ? '#3ef08a' : color === 'yellow' ? '#ffd23f' : '#ff4b4b';
      if (px > 2.2) {
        ctx.save();
        ctx.translate(head.x, head.y);
        ctx.rotate(head.angle);
        ctx.fillStyle = '#1d2024';
        roundRectPath(ctx, -0.45, -1.15, 0.9, 2.3, 0.25);
        ctx.fill();
        const bulbs: [string, string][] = [
          ['red', '#ff4b4b'],
          ['yellow', '#ffd23f'],
          ['green', '#3ef08a'],
        ];
        bulbs.forEach(([name, col], i) => {
          ctx.fillStyle = name === color ? col : 'rgba(255,255,255,0.08)';
          ctx.beginPath();
          ctx.arc(0, -0.72 + i * 0.72, 0.27, 0, Math.PI * 2);
          ctx.fill();
        });
        ctx.restore();
      }
      this.lights.push({ kind: 'signal', x: head.x, y: head.y, angle: 0, color: active });
    }

    // Speed limit signs.
    if (px > 5) {
      for (const s of scene.signs) {
        if (!inView(s.x, s.y)) continue;
        const road = sim.net.roads.get(s.roadId);
        if (!road) continue;
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.arc(s.x, s.y, 0.85, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#d7262d';
        ctx.lineWidth = 0.22;
        ctx.stroke();
        ctx.save();
        ctx.translate(s.x, s.y);
        ctx.scale(0.05, 0.05);
        ctx.fillStyle = '#111';
        ctx.font = 'bold 18px Inter, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(Math.round(road.speedLimit)), 0, 1);
        ctx.restore();
      }
    }
    // Dead ends of one-way streets: cars leave the map here.
    for (const p of scene.deadEndNoExit) {
      if (!inView(p.x, p.y)) continue;
      ctx.fillStyle = 'rgba(30,90,200,0.85)';
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillRect(p.x - 1.1, p.y - 0.25, 2.2, 0.5);
    }
  }

  private drawLighting(cam: Camera, dark: number): void {
    const l = this.lctx;
    const w = this.light.width;
    const h = this.light.height;
    l.setTransform(1, 0, 0, 1, 0, 0);
    l.globalCompositeOperation = 'source-over';
    l.clearRect(0, 0, w, h);
    l.fillStyle = `rgba(6,10,28,${0.78 * dark})`;
    l.fillRect(0, 0, w, h);
    const half = this.dpr / 2;
    const k = half * cam.zoom;
    l.setTransform(k, 0, 0, k, half * (cam.width / 2 - cam.x * cam.zoom), half * (cam.height / 2 - cam.y * cam.zoom));
    l.globalCompositeOperation = 'destination-out';
    const glow = glowSprite();
    const cone = coneSprite();
    for (const s of this.lights) {
      switch (s.kind) {
        case 'head': {
          l.save();
          l.translate(s.x, s.y);
          l.rotate(s.angle);
          l.globalAlpha = 0.6;
          l.drawImage(cone, 0, -6, 24, 12);
          l.restore();
          break;
        }
        case 'lamp':
          l.globalAlpha = 0.7;
          l.drawImage(glow, s.x - 11, s.y - 11, 22, 22);
          break;
        case 'window':
          l.globalAlpha = 0.22;
          l.drawImage(glow, s.x - s.size! * 0.8, s.y - s.size! * 0.8, s.size! * 1.6, s.size! * 1.6);
          break;
        case 'signal':
          l.globalAlpha = 0.8;
          l.drawImage(glow, s.x - 3, s.y - 3, 6, 6);
          break;
        default:
          l.globalAlpha = 0.5;
          l.drawImage(glow, s.x - 2, s.y - 2, 4, 4);
      }
    }
    l.globalAlpha = 1;
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this.light, 0, 0, this.canvas.width, this.canvas.height);

    // Additive glows on top.
    this.worldTransform(cam);
    ctx.globalCompositeOperation = 'lighter';
    const warmLamp = tintedGlow('#ffb35c');
    const red = tintedGlow('#ff2020');
    const amber = tintedGlow('#ff9a1f');
    const warmWin = tintedGlow('#ffc36b');
    for (const s of this.lights) {
      switch (s.kind) {
        case 'lamp':
          ctx.globalAlpha = 0.35 * dark;
          ctx.drawImage(warmLamp, s.x - 9, s.y - 9, 18, 18);
          break;
        case 'head':
          if (cam.zoom < 2.5) break;
          ctx.save();
          ctx.translate(s.x, s.y);
          ctx.rotate(s.angle);
          ctx.globalAlpha = 0.14 * dark;
          ctx.drawImage(cone, 0, -5, 20, 10);
          ctx.restore();
          break;
        case 'brake':
          ctx.globalAlpha = 0.8 * Math.max(dark, 0.4);
          ctx.drawImage(red, s.x - 2.2, s.y - 2.2, 4.4, 4.4);
          break;
        case 'tail':
          ctx.globalAlpha = 0.45 * dark;
          ctx.drawImage(red, s.x - 1.4, s.y - 1.4, 2.8, 2.8);
          break;
        case 'amber':
          ctx.globalAlpha = 0.8;
          ctx.drawImage(amber, s.x - (s.size ?? 2), s.y - (s.size ?? 2), (s.size ?? 2) * 2, (s.size ?? 2) * 2);
          break;
        case 'signal':
          ctx.globalAlpha = 0.6 * dark + 0.15;
          ctx.drawImage(tintedGlow(s.color!), s.x - 3.5, s.y - 3.5, 7, 7);
          break;
        case 'window':
          ctx.globalAlpha = 0.22 * dark;
          ctx.drawImage(warmWin, s.x - s.size!, s.y - s.size!, s.size! * 2, s.size! * 2);
          break;
      }
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    this.lights = [];
  }

  private drawRain(cam: Camera, intensity: number, dt: number): void {
    const ctx = this.ctx;
    this.screenTransform();
    ctx.fillStyle = `rgba(40,55,80,${0.18 * intensity})`;
    ctx.fillRect(0, 0, cam.width, cam.height);
    const target = Math.floor((cam.width * cam.height) / 2600 * intensity);
    while (this.drops.length < target) {
      this.drops.push({ x: Math.random() * (cam.width + 200) - 100, y: Math.random() * cam.height, len: 10 + Math.random() * 14, speed: 700 + Math.random() * 500 });
    }
    if (this.drops.length > target) this.drops.length = target;
    ctx.strokeStyle = 'rgba(200,215,235,0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const d of this.drops) {
      d.y += d.speed * dt;
      d.x -= d.speed * dt * 0.18;
      if (d.y > cam.height) {
        d.y = -d.len;
        d.x = Math.random() * (cam.width + 200) - 100;
      }
      ctx.moveTo(d.x, d.y);
      ctx.lineTo(d.x - d.len * 0.18, d.y + d.len);
    }
    ctx.stroke();
    // Splashes.
    const spawn = Math.floor(target * 0.04 * Math.min(dt * 60, 3));
    for (let i = 0; i < spawn; i++) this.splashes.push({ x: Math.random() * cam.width, y: Math.random() * cam.height, age: 0 });
    ctx.strokeStyle = 'rgba(210,225,245,0.4)';
    ctx.beginPath();
    for (const s of this.splashes) {
      s.age += dt;
      const r = 1 + s.age * 14;
      ctx.moveTo(s.x + r, s.y);
      ctx.ellipse(s.x, s.y, r, r * 0.5, 0, 0, Math.PI * 2);
    }
    ctx.stroke();
    this.splashes = this.splashes.filter((s) => s.age < 0.35);
  }

  private drawLabels(sim: Simulation, scene: StaticScene, cam: Camera, dark: number): void {
    if (cam.zoom < 1.4) return;
    const ctx = this.ctx;
    this.screenTransform();
    ctx.font = '600 12px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const seen = new Set<string>();
    for (const l of scene.labels) {
      const road = sim.net.roads.get(l.roadId);
      if (!road) continue;
      const p = cam.toScreen(l);
      if (p.x < -100 || p.y < -50 || p.x > cam.width + 100 || p.y > cam.height + 50) continue;
      const text = road.name;
      const width = ctx.measureText(text).width;
      if (l.length * cam.zoom < width + 30) continue;
      // Avoid repeating a name on every block at low zoom.
      const key = `${text}|${Math.round(p.x / 160)}|${Math.round(p.y / 160)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(l.angle);
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = dark > 0.5 ? 'rgba(10,14,25,0.85)' : 'rgba(40,44,50,0.75)';
      ctx.strokeText(text, 0, 0);
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.fillText(text, 0, 0);
      ctx.restore();
    }
  }

  private drawEditorOverlays(sim: Simulation, cam: Camera, opts: RenderOptions): void {
    const ctx = this.ctx;
    const unit = 1 / cam.zoom; // one CSS pixel in metres
    if (opts.editing) {
      for (const n of sim.net.nodes.values()) {
        const hovered = opts.hover?.kind === 'node' && opts.hover.id === n.id;
        ctx.beginPath();
        ctx.arc(n.x, n.y, (hovered ? 6 : 4) * unit, 0, Math.PI * 2);
        ctx.fillStyle = hovered ? '#4ab4ff' : 'rgba(255,255,255,0.9)';
        ctx.fill();
        ctx.lineWidth = 1.5 * unit;
        ctx.strokeStyle = 'rgba(20,60,110,0.9)';
        ctx.stroke();
      }
    }
    if (opts.preview) {
      const { plan, lanes, oneWay } = opts.preview;
      const hw = (oneWay ? lanes : lanes * 2) * LANE_WIDTH * 0.5;
      const a = plan.start;
      const b = plan.end;
      const ang = angleOf(sub(b, a));
      const n = rightNormal(ang);
      const ok = plan.ok;
      ctx.fillStyle = ok ? 'rgba(74,180,255,0.35)' : 'rgba(255,80,80,0.35)';
      ctx.strokeStyle = ok ? 'rgba(74,180,255,0.95)' : 'rgba(255,80,80,0.95)';
      ctx.lineWidth = 2 * unit;
      ctx.beginPath();
      const c1 = add(a, scale(n, -hw));
      const c2 = add(b, scale(n, -hw));
      const c3 = add(b, scale(n, hw));
      const c4 = add(a, scale(n, hw));
      ctx.moveTo(c1.x, c1.y);
      ctx.lineTo(c2.x, c2.y);
      ctx.lineTo(c3.x, c3.y);
      ctx.lineTo(c4.x, c4.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([6 * unit, 5 * unit]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (oneWay) {
        const mid = scale(add(a, b), 0.5);
        const f = fromAngle(ang);
        const tip = add(mid, scale(f, 3));
        ctx.beginPath();
        ctx.moveTo(tip.x, tip.y);
        ctx.lineTo(mid.x - f.x * 1 + n.x * 1.6, mid.y - f.y * 1 + n.y * 1.6);
        ctx.lineTo(mid.x - f.x * 1 - n.x * 1.6, mid.y - f.y * 1 - n.y * 1.6);
        ctx.closePath();
        ctx.fillStyle = ok ? 'rgba(74,180,255,0.95)' : 'rgba(255,80,80,0.95)';
        ctx.fill();
      }
      // New junctions created along the way.
      for (const s of plan.stops) {
        ctx.beginPath();
        ctx.arc(s.point.x, s.point.y, 5 * unit, 0, Math.PI * 2);
        ctx.fillStyle = s.endpoint.kind === 'node' ? '#ffffff' : '#ffd23f';
        ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.6)';
        ctx.lineWidth = 1.5 * unit;
        ctx.stroke();
      }
      // Length label.
      this.screenTransform();
      const mid = cam.toScreen(scale(add(a, b), 0.5));
      const text = `${Math.round(dist(a, b))} m`;
      ctx.font = '600 12px Inter, system-ui, sans-serif';
      const w = ctx.measureText(text).width + 12;
      ctx.fillStyle = 'rgba(15,20,30,0.85)';
      roundRectPath(ctx, mid.x - w / 2, mid.y - 26, w, 20, 6);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, mid.x, mid.y - 16);
      this.worldTransform(cam);
    }
    if (opts.moveGhost) {
      const { pos, ok, nodeId } = opts.moveGhost;
      ctx.strokeStyle = ok ? 'rgba(74,180,255,0.9)' : 'rgba(255,80,80,0.9)';
      ctx.lineWidth = 2 * unit;
      ctx.setLineDash([6 * unit, 5 * unit]);
      for (const r of sim.net.roadsAt(nodeId)) {
        const o = sim.net.pos(sim.net.other(r, nodeId));
        ctx.lineWidth = roadHalfWidth(r) * 2;
        ctx.strokeStyle = ok ? 'rgba(74,180,255,0.3)' : 'rgba(255,80,80,0.3)';
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(pos.x, pos.y);
        ctx.lineTo(o.x, o.y);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, 6 * unit, 0, Math.PI * 2);
      ctx.fillStyle = ok ? '#4ab4ff' : '#ff5050';
      ctx.fill();
    }
    if (opts.snap) {
      ctx.beginPath();
      ctx.arc(opts.snap.x, opts.snap.y, 7 * unit, 0, Math.PI * 2);
      ctx.strokeStyle = '#ffd23f';
      ctx.lineWidth = 2 * unit;
      ctx.stroke();
    }
  }
}

// ====================================================================== helpers

function polyPath(ctx: CanvasRenderingContext2D, poly: Vec2[]): void {
  poly.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.closePath();
}

function shadowPath(ctx: CanvasRenderingContext2D, poly: Vec2[], off: Vec2): void {
  // The shadow of a convex prism is the hull of its footprint and the footprint moved along the
  // shadow vector. Hulls all wind the same way, so overlapping shadows merge instead of cancelling.
  const hull = convexHull([...poly, ...poly.map((p) => ({ x: p.x + off.x, y: p.y + off.y }))]);
  hull.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.closePath();
}

function polyVisible(poly: Vec2[], view: { minX: number; minY: number; maxX: number; maxY: number }): boolean {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of poly) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return !(maxX < view.minX || minX > view.maxX || maxY < view.minY || minY > view.maxY);
}

function centroid(poly: Vec2[]): Vec2 {
  let x = 0;
  let y = 0;
  for (const p of poly) {
    x += p.x;
    y += p.y;
  }
  return { x: x / poly.length, y: y / poly.length };
}

function polyAreaAbs(poly: Vec2[]): number {
  let s = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s / 2);
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function mix(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ch = (shift: number) => Math.round(((pa >> shift) & 255) * (1 - t) + ((pb >> shift) & 255) * t);
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}
