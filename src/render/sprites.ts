import type { VehicleKind } from '../engine/vehicle';

/** Top-down vehicle artwork, drawn with canvas paths and cached as bitmaps per size bucket. */

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function roundRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function shade(hex: string, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) & 255;
  let g = (n >> 8) & 255;
  let b = n & 255;
  if (amount >= 0) {
    r += (255 - r) * amount;
    g += (255 - g) * amount;
    b += (255 - b) * amount;
  } else {
    r *= 1 + amount;
    g *= 1 + amount;
    b *= 1 + amount;
  }
  return `rgb(${r | 0},${g | 0},${b | 0})`;
}

const GLASS = '#1c2733';
const GLASS_HI = 'rgba(160,200,230,0.35)';

/** Draws a vehicle centred at the origin, facing +x, in metres. */
export function drawVehicleBody(ctx: Ctx, kind: VehicleKind, color: string, L: number, W: number): void {
  const x0 = -L / 2;
  const y0 = -W / 2;
  const body = ctx.createLinearGradient(0, y0, 0, y0 + W);
  body.addColorStop(0, shade(color, -0.25));
  body.addColorStop(0.5, shade(color, 0.12));
  body.addColorStop(1, shade(color, -0.25));

  if (kind === 'bus') {
    roundRect(ctx, x0, y0, L, W, 0.5);
    ctx.fillStyle = body;
    ctx.fill();
    // Window band along both sides.
    ctx.fillStyle = GLASS;
    ctx.fillRect(x0 + 0.8, y0 + 0.08, L - 1.4, 0.32);
    ctx.fillRect(x0 + 0.8, y0 + W - 0.4, L - 1.4, 0.32);
    ctx.fillRect(x0 + L - 0.55, y0 + 0.25, 0.42, W - 0.5);
    // Roof with AC units.
    ctx.fillStyle = shade(color, 0.35);
    roundRect(ctx, x0 + 0.5, y0 + 0.5, L - 1.2, W - 1, 0.3);
    ctx.fill();
    ctx.fillStyle = '#c9ced4';
    ctx.fillRect(x0 + L * 0.25, -0.5, 1.6, 1.0);
    ctx.fillRect(x0 + L * 0.6, -0.5, 1.6, 1.0);
    ctx.fillStyle = '#9aa2ab';
    ctx.fillRect(x0 + L * 0.25 + 0.2, -0.3, 1.2, 0.6);
    ctx.fillRect(x0 + L * 0.6 + 0.2, -0.3, 1.2, 0.6);
    lights(ctx, L, W, 0.25);
    return;
  }

  if (kind === 'truck') {
    const cab = 2.3;
    // Cargo box.
    ctx.fillStyle = '#e9ecef';
    roundRect(ctx, x0, y0, L - cab - 0.15, W, 0.2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.12)';
    ctx.lineWidth = 0.06;
    for (let x = x0 + 1; x < x0 + L - cab - 0.5; x += 1) {
      ctx.beginPath();
      ctx.moveTo(x, y0 + 0.1);
      ctx.lineTo(x, y0 + W - 0.1);
      ctx.stroke();
    }
    ctx.fillStyle = shade(color, -0.1);
    ctx.fillRect(x0 + 0.3, -0.12, L - cab - 1, 0.24);
    // Cab.
    roundRect(ctx, x0 + L - cab, y0 + 0.05, cab, W - 0.1, 0.45);
    ctx.fillStyle = body;
    ctx.fill();
    ctx.fillStyle = GLASS;
    roundRect(ctx, x0 + L - 0.75, y0 + 0.25, 0.5, W - 0.5, 0.15);
    ctx.fill();
    mirrors(ctx, x0 + L - 0.9, W, color);
    lights(ctx, L, W, 0.3);
    return;
  }

  // Cars and vans.
  const boxy = kind === 'van' || kind === 'ambulance';
  const r = boxy ? 0.45 : kind === 'compact' ? 0.75 : 0.65;
  roundRect(ctx, x0, y0, L, W, r);
  ctx.fillStyle = body;
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.25)';
  ctx.lineWidth = 0.05;
  ctx.stroke();

  const front = boxy ? 0.55 : 1.05; // bonnet length
  const shield = boxy ? 0.75 : 0.85;
  const rearGlass = boxy ? 0.25 : 0.55;
  const tail = boxy ? 0.15 : 0.55;
  const inset = 0.17;
  // Windscreen.
  ctx.fillStyle = GLASS;
  ctx.beginPath();
  const ws = x0 + L - front;
  ctx.moveTo(ws, y0 + inset);
  ctx.lineTo(ws - shield, y0 + inset + 0.18);
  ctx.lineTo(ws - shield, y0 + W - inset - 0.18);
  ctx.lineTo(ws, y0 + W - inset);
  ctx.closePath();
  ctx.fill();
  // Rear window.
  ctx.beginPath();
  const rw = x0 + tail;
  ctx.moveTo(rw, y0 + inset + 0.15);
  ctx.lineTo(rw + rearGlass, y0 + inset + 0.22);
  ctx.lineTo(rw + rearGlass, y0 + W - inset - 0.22);
  ctx.lineTo(rw, y0 + W - inset - 0.15);
  ctx.closePath();
  ctx.fill();
  // Side windows.
  ctx.fillStyle = 'rgba(28,39,51,0.85)';
  const sideStart = rw + rearGlass + 0.1;
  const sideEnd = ws - shield - 0.05;
  ctx.fillRect(sideStart, y0 + 0.06, sideEnd - sideStart, 0.14);
  ctx.fillRect(sideStart, y0 + W - 0.2, sideEnd - sideStart, 0.14);
  // Roof.
  const roof = ctx.createLinearGradient(0, y0, 0, y0 + W);
  roof.addColorStop(0, shade(color, -0.05));
  roof.addColorStop(0.5, shade(color, 0.28));
  roof.addColorStop(1, shade(color, -0.05));
  ctx.fillStyle = roof;
  roundRect(ctx, sideStart - 0.05, y0 + 0.28, sideEnd - sideStart + 0.1, W - 0.56, 0.2);
  ctx.fill();
  // Glass highlight.
  ctx.fillStyle = GLASS_HI;
  ctx.beginPath();
  ctx.moveTo(ws - 0.1, y0 + inset + 0.15);
  ctx.lineTo(ws - shield * 0.6, y0 + inset + 0.25);
  ctx.lineTo(ws - shield * 0.75, y0 + W * 0.45);
  ctx.lineTo(ws - 0.2, y0 + W * 0.4);
  ctx.closePath();
  ctx.fill();
  // Bonnet crease.
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 0.05;
  ctx.beginPath();
  ctx.moveTo(ws + 0.1, -W * 0.2);
  ctx.lineTo(x0 + L - 0.15, -W * 0.15);
  ctx.moveTo(ws + 0.1, W * 0.2);
  ctx.lineTo(x0 + L - 0.15, W * 0.15);
  ctx.stroke();

  if (kind === 'taxi') {
    ctx.fillStyle = '#222';
    roundRect(ctx, -0.35, -0.45, 0.6, 0.9, 0.1);
    ctx.fill();
    ctx.fillStyle = '#fff6c2';
    ctx.fillRect(-0.28, -0.38, 0.46, 0.76);
    ctx.fillStyle = '#222';
    for (let i = 0; i < 3; i++) ctx.fillRect(-0.28 + i * 0.16, -0.38 + (i % 2) * 0.19, 0.08, 0.19);
  }
  if (kind === 'ambulance') {
    // Red stripes along the sides, a cross on the roof and a light bar over the cab.
    ctx.fillStyle = '#d7262d';
    ctx.fillRect(-L / 2 + 0.2, -W / 2 + 0.05, L - 0.6, 0.22);
    ctx.fillRect(-L / 2 + 0.2, W / 2 - 0.27, L - 0.6, 0.22);
    ctx.fillRect(-0.9, -0.15, 1.1, 0.3);
    ctx.fillRect(-0.5, -0.55, 0.3, 1.1);
    ctx.fillStyle = '#2a5bd7';
    ctx.fillRect(L / 2 - 1.75, -W / 2 + 0.3, 0.3, W / 2 - 0.3);
    ctx.fillStyle = '#e5484d';
    ctx.fillRect(L / 2 - 1.75, 0, 0.3, W / 2 - 0.3);
  }
  if (kind === 'suv') {
    ctx.strokeStyle = 'rgba(20,20,20,0.55)';
    ctx.lineWidth = 0.08;
    ctx.beginPath();
    ctx.moveTo(sideStart + 0.1, y0 + 0.42);
    ctx.lineTo(sideEnd - 0.1, y0 + 0.42);
    ctx.moveTo(sideStart + 0.1, y0 + W - 0.42);
    ctx.lineTo(sideEnd - 0.1, y0 + W - 0.42);
    ctx.stroke();
  }
  mirrors(ctx, ws - shield * 0.2, W, color);
  lights(ctx, L, W, 0.22);
}

function mirrors(ctx: Ctx, x: number, W: number, color: string): void {
  ctx.fillStyle = shade(color, -0.3);
  ctx.fillRect(x - 0.12, -W / 2 - 0.16, 0.2, 0.18);
  ctx.fillRect(x - 0.12, W / 2 - 0.02, 0.2, 0.18);
}

function lights(ctx: Ctx, L: number, W: number, size: number): void {
  // Headlights.
  ctx.fillStyle = '#fdf7d9';
  ctx.fillRect(L / 2 - 0.12, -W / 2 + 0.15, 0.1, size + 0.15);
  ctx.fillRect(L / 2 - 0.12, W / 2 - 0.3 - size, 0.1, size + 0.15);
  // Tail lights.
  ctx.fillStyle = '#7d1414';
  ctx.fillRect(-L / 2 + 0.02, -W / 2 + 0.12, 0.1, size + 0.15);
  ctx.fillRect(-L / 2 + 0.02, W / 2 - 0.27 - size, 0.1, size + 0.15);
}

type SpriteCanvas = HTMLCanvasElement | OffscreenCanvas;
const cache = new Map<string, SpriteCanvas>();

function makeCanvas(w: number, h: number): SpriteCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

const PAD = 0.4; // metres of padding around the sprite

/** Returns a cached bitmap of the vehicle at roughly `pxPerMetre` resolution. */
export function vehicleSprite(kind: VehicleKind, color: string, L: number, W: number, pxPerMetre: number): { image: SpriteCanvas; scale: number; pad: number } {
  const bucket = pxPerMetre <= 6 ? 6 : pxPerMetre <= 12 ? 12 : pxPerMetre <= 24 ? 24 : 48;
  const key = `${kind}|${color}|${L}|${W}|${bucket}`;
  let image = cache.get(key);
  if (!image) {
    image = makeCanvas(Math.ceil((L + PAD * 2) * bucket), Math.ceil((W + PAD * 2) * bucket));
    const ctx = image.getContext('2d') as Ctx;
    ctx.scale(bucket, bucket);
    ctx.translate(L / 2 + PAD, W / 2 + PAD);
    drawVehicleBody(ctx, kind, color, L, W);
    cache.set(key, image);
  }
  return { image, scale: bucket, pad: PAD };
}
