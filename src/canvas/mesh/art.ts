// Node decorations ported from Gamma: colour glows, radar charts and artwork discs.

const ARTWORK_ENTRIES = 384;
const ARTWORK_LOADS = 6;
const ARTWORK_SIZE = 256;
const ARTWORK_RETRY_MS = 60_000;

type Entry = { image?: ImageBitmap; failed?: number; loading?: boolean };

// LRU of square-cropped artwork bitmaps, loaded a few at a time.
export class MeshArtwork {
  private entries = new Map<string, Entry>();
  private loading = 0;
  private disposed = false;
  private onComplete: () => void;

  constructor(onComplete: () => void) {
    this.onComplete = onComplete;
  }

  get(url: string) {
    const entry = this.entries.get(url);
    if (entry) {
      // Re-inserting keeps the map in least-recently-used order.
      this.entries.delete(url);
      this.entries.set(url, entry);
      if (entry.image) return entry.image;
      if (
        entry.loading ||
        (entry.failed !== undefined &&
          performance.now() - entry.failed < ARTWORK_RETRY_MS)
      )
        return null;
    }
    if (this.loading >= ARTWORK_LOADS) return null;
    this.load(url);
    return null;
  }

  private async load(url: string) {
    const entry: Entry = { loading: true };
    this.entries.set(url, entry);
    this.loading++;
    try {
      const image = new Image();
      image.decoding = "async";
      image.src = url;
      await image.decode();
      const side = Math.min(image.naturalWidth, image.naturalHeight);
      const size = Math.min(side, ARTWORK_SIZE);
      entry.image = await createImageBitmap(
        image,
        (image.naturalWidth - side) / 2,
        (image.naturalHeight - side) / 2,
        side,
        side,
        { resizeWidth: size, resizeHeight: size, resizeQuality: "high" },
      );
    } catch {
      entry.failed = performance.now();
    }
    entry.loading = false;
    this.loading--;
    if (this.disposed) return entry.image?.close();
    for (const [key, old] of this.entries) {
      if (this.entries.size <= ARTWORK_ENTRIES) break;
      if (old.loading) continue;
      old.image?.close();
      this.entries.delete(key);
    }
    this.onComplete();
  }

  dispose() {
    this.disposed = true;
    for (const entry of this.entries.values()) entry.image?.close();
    this.entries.clear();
  }
}

// Same colour with alpha zero, for gradients that fade out.
const transparent = (rgba: string) => rgba.replace(/,[^,]*\)$/, ",0)");

// Soft halo in the node's colour behind the dot.
export function drawGlow(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string,
) {
  const outer = r * 2.4;
  const gradient = ctx.createRadialGradient(x, y, r * 0.9, x, y, outer);
  gradient.addColorStop(0, color);
  gradient.addColorStop(1, transparent(color));
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(x, y, outer, 0, Math.PI * 2);
  ctx.fill();
}

// Radar of 0..1 scores between radius `inner` and `outer`, with a faint frame and spokes.
export function drawRadar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  inner: number,
  outer: number,
  scores: readonly number[],
  color: string,
  lineWidth: number,
  alpha: number,
) {
  const k = scores.length;
  const point = (j: number, radius: number) => {
    const angle = -Math.PI / 2 + (j * Math.PI * 2) / k;
    return [x + Math.cos(angle) * radius, y + Math.sin(angle) * radius];
  };
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = "round";

  ctx.globalAlpha = 0.22 * alpha;
  ctx.beginPath();
  for (let j = 0; j < k; j++) {
    const [px, py] = point(j, outer);
    if (j) ctx.lineTo(px, py);
    else ctx.moveTo(px, py);
  }
  ctx.closePath();
  for (let j = 0; j < k; j++) {
    const [px, py] = point(j, outer);
    ctx.moveTo(x, y);
    ctx.lineTo(px, py);
  }
  ctx.stroke();

  ctx.beginPath();
  for (let j = 0; j < k; j++) {
    const value = Math.min(1, Math.max(0, scores[j] || 0));
    const [px, py] = point(j, inner + (outer - inner) * value);
    if (j) ctx.lineTo(px, py);
    else ctx.moveTo(px, py);
  }
  ctx.closePath();
  ctx.globalAlpha = 0.3 * alpha;
  ctx.fill();
  ctx.globalAlpha = 0.95 * alpha;
  ctx.stroke();
  ctx.globalAlpha = 1;
}
