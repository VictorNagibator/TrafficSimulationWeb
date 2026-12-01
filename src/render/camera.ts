import type { Vec2 } from '../engine/math';

export const MIN_ZOOM = 0.35;
export const MAX_ZOOM = 40;

/** Maps world metres to CSS pixels. */
export class Camera {
  /** World point at the centre of the screen. */
  x = 0;
  y = 0;
  /** CSS pixels per metre. */
  zoom = 2.2;
  width = 1;
  height = 1;

  toScreen(p: Vec2): Vec2 {
    return { x: (p.x - this.x) * this.zoom + this.width / 2, y: (p.y - this.y) * this.zoom + this.height / 2 };
  }

  toWorld(p: Vec2): Vec2 {
    return { x: (p.x - this.width / 2) / this.zoom + this.x, y: (p.y - this.height / 2) / this.zoom + this.y };
  }

  /** Zooms keeping the world point under `screen` fixed. */
  zoomAt(screen: Vec2, factor: number): void {
    const before = this.toWorld(screen);
    this.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.zoom * factor));
    const after = this.toWorld(screen);
    this.x += before.x - after.x;
    this.y += before.y - after.y;
  }

  panBy(dxScreen: number, dyScreen: number): void {
    this.x -= dxScreen / this.zoom;
    this.y -= dyScreen / this.zoom;
  }

  fit(bounds: { minX: number; minY: number; maxX: number; maxY: number }, padding = 80): void {
    const w = Math.max(bounds.maxX - bounds.minX, 40);
    const h = Math.max(bounds.maxY - bounds.minY, 40);
    this.x = (bounds.minX + bounds.maxX) / 2;
    this.y = (bounds.minY + bounds.maxY) / 2;
    const zx = (this.width - padding * 2) / w;
    const zy = (this.height - padding * 2) / h;
    this.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min(zx, zy)));
  }

  /** Visible world rectangle, with a margin in metres. */
  viewport(margin = 0): { minX: number; minY: number; maxX: number; maxY: number } {
    const a = this.toWorld({ x: 0, y: 0 });
    const b = this.toWorld({ x: this.width, y: this.height });
    return { minX: a.x - margin, minY: a.y - margin, maxX: b.x + margin, maxY: b.y + margin };
  }
}
