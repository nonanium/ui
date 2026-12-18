// Freshly placed nodes pop in one after another while the rest of the map is still being placed.
const POP_MS = 280;
// The whole graph pops within about this long, however fast placement is.
const PACE_MS = 700;
const MAX_STAGGER_MS = 9;

// Overshoots slightly before settling at full size.
const easeOutBack = (t: number) => {
  const c = 1.7;
  return 1 + (c + 1) * (t - 1) ** 3 + c * (t - 1) ** 2;
};

export class MeshReveal {
  placement = -1;
  active = false;
  // 1 for nodes that are hidden or not out yet; replaces `hidden` while active.
  veil = new Uint8Array(0);
  private at = new Float64Array(0);
  private consumed = 0;
  private pending = 0;
  private next = 0;
  private stagger = 0;
  private end = 0;
  private still = false;
  private veiled = -1;

  // With reduced motion, nodes appear as they are placed, without staggering or popping.
  start(placement: number, n: number, now: number, still: boolean) {
    this.placement = placement;
    this.at = new Float64Array(n).fill(Infinity);
    this.veil = new Uint8Array(n).fill(1);
    this.consumed = 0;
    this.pending = n;
    this.next = now;
    this.end = now;
    this.veiled = -1;
    this.still = still;
    this.stagger = this.still
      ? 0
      : Math.min(MAX_STAGGER_MS, PACE_MS / Math.max(1, n));
    this.active = n > 0;
  }

  stop() {
    this.active = false;
  }

  // Schedules nodes the layout has placed since the last call, each a little after the previous one.
  add(revealed: readonly number[], now: number) {
    for (; this.consumed < revealed.length; this.consumed++)
      this.schedule(revealed[this.consumed], now);
  }

  // Anything placement did not report appears straight away.
  finish(now: number) {
    for (let i = 0; i < this.at.length && this.pending; i++)
      this.schedule(i, now);
  }

  private schedule(i: number, now: number) {
    if (i >= this.at.length || this.at[i] !== Infinity) return;
    const at = Math.max(this.next, now);
    this.at[i] = at;
    this.next = at + this.stagger;
    this.end = Math.max(this.end, at + (this.still ? 0 : POP_MS));
    this.pending--;
  }

  // Refreshes the veil; returns true when it changed, which invalidates derived geometry.
  update(now: number, hidden: Uint8Array) {
    if (!this.active) return false;
    if (!this.pending && now >= this.end) {
      this.active = false;
      return true;
    }
    let veiled = 0;
    for (let i = 0; i < this.at.length; i++) {
      const value = hidden[i] || this.at[i] > now ? 1 : 0;
      this.veil[i] = value;
      veiled += value;
    }
    const changed = veiled !== this.veiled;
    this.veiled = veiled;
    return changed;
  }

  // 0 before a node pops, then an overshooting ease up to 1.
  scale(i: number, now: number) {
    if (!this.active) return 1;
    const t = now - this.at[i];
    if (t < 0) return 0;
    if (this.still || t >= POP_MS) return 1;
    return Math.max(0, easeOutBack(t / POP_MS));
  }

  placed(i: number) {
    return !this.active || this.at[i] !== Infinity;
  }
}
