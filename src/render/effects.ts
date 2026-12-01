/** Pre-rendered sprites for lights, trees and the ground texture. */

type Canvas = HTMLCanvasElement;

function canvas(w: number, h: number): Canvas {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

let glow: Canvas | null = null;
/** A soft white radial blob, 128 px, transparent at the edge. */
export function glowSprite(): Canvas {
  if (glow) return glow;
  glow = canvas(128, 128);
  const ctx = glow.getContext('2d')!;
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.25, 'rgba(255,255,255,0.65)');
  g.addColorStop(0.6, 'rgba(255,255,255,0.18)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  return glow;
}

let cone: Canvas | null = null;
/** A headlight beam pointing right, origin at the left middle. 256x128. */
export function coneSprite(): Canvas {
  if (cone) return cone;
  cone = canvas(256, 128);
  const ctx = cone.getContext('2d')!;
  const g = ctx.createRadialGradient(0, 64, 0, 0, 64, 256);
  g.addColorStop(0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.35, 'rgba(255,255,255,0.45)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.moveTo(0, 56);
  ctx.lineTo(256, 0);
  ctx.lineTo(256, 128);
  ctx.lineTo(0, 72);
  ctx.closePath();
  ctx.fill();
  return cone;
}

const tinted = new Map<string, Canvas>();
/** The glow sprite tinted with a colour. */
export function tintedGlow(color: string): Canvas {
  let c = tinted.get(color);
  if (c) return c;
  c = canvas(128, 128);
  const ctx = c.getContext('2d')!;
  ctx.drawImage(glowSprite(), 0, 0);
  ctx.globalCompositeOperation = 'source-in';
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 128, 128);
  tinted.set(color, c);
  return c;
}

const TREE_COLORS = [
  ['#3f7d3a', '#5d9c4c', '#2f6230'],
  ['#4a8a3f', '#6aab55', '#386b33'],
  ['#356d45', '#4f8f5c', '#28553a'],
  ['#5c8a32', '#7cab47', '#476b27'],
];
const trees: Canvas[] = [];
/** Tree canopy sprites (64 px for a canopy of radius 1). */
export function treeSprite(variant: number): Canvas {
  if (trees[variant]) return trees[variant];
  const c = canvas(96, 96);
  const ctx = c.getContext('2d')!;
  const [mid, light, dark] = TREE_COLORS[variant % TREE_COLORS.length];
  const blobs = 7;
  // Deterministic little clusters of leaves.
  for (let i = 0; i < blobs; i++) {
    const a = (i / blobs) * Math.PI * 2 + variant;
    const r = i === 0 ? 0 : 14;
    const x = 48 + Math.cos(a) * r;
    const y = 48 + Math.sin(a) * r;
    const g = ctx.createRadialGradient(x - 6, y - 6, 2, x, y, 22);
    g.addColorStop(0, light);
    g.addColorStop(0.6, mid);
    g.addColorStop(1, dark);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, i === 0 ? 24 : 18, 0, Math.PI * 2);
    ctx.fill();
  }
  trees[variant] = c;
  return c;
}

let grass: Canvas | null = null;
/** Tileable speckled grass texture. */
export function grassTexture(): Canvas {
  if (grass) return grass;
  const size = 256;
  grass = canvas(size, size);
  const ctx = grass.getContext('2d')!;
  ctx.fillStyle = '#7fa35e';
  ctx.fillRect(0, 0, size, size);
  let seed = 1234567;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  // Large soft patches.
  for (let i = 0; i < 40; i++) {
    const x = rnd() * size;
    const y = rnd() * size;
    const r = 20 + rnd() * 50;
    const light = rnd() > 0.5;
    for (const dx of [-size, 0, size])
      for (const dy of [-size, 0, size]) {
        const g = ctx.createRadialGradient(x + dx, y + dy, 0, x + dx, y + dy, r);
        g.addColorStop(0, light ? 'rgba(160,190,110,0.18)' : 'rgba(70,110,60,0.18)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x + dx - r, y + dy - r, r * 2, r * 2);
      }
  }
  // Speckles.
  for (let i = 0; i < 2600; i++) {
    const x = rnd() * size;
    const y = rnd() * size;
    ctx.fillStyle = rnd() > 0.5 ? 'rgba(60,95,45,0.35)' : 'rgba(175,200,120,0.3)';
    ctx.fillRect(x, y, 1 + rnd() * 1.5, 1 + rnd() * 1.5);
  }
  return grass;
}

let pavement: Canvas | null = null;
/** Tileable pale paving texture for city blocks. */
export function pavementTexture(): Canvas {
  if (pavement) return pavement;
  const size = 128;
  pavement = canvas(size, size);
  const ctx = pavement.getContext('2d')!;
  ctx.fillStyle = '#c9c6bd';
  ctx.fillRect(0, 0, size, size);
  let seed = 99;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let i = 0; i < 900; i++) {
    ctx.fillStyle = rnd() > 0.5 ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.08)';
    ctx.fillRect(rnd() * size, rnd() * size, 1.5, 1.5);
  }
  return pavement;
}
