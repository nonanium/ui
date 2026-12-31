import type { MeshLayout } from "./simulation.js";

const GOLDEN = Math.PI * (3 - Math.sqrt(5));
const ANGLES = 24;
// Songs arriving together from one community travel as a block from this size.
const BLOCK_MEMBERS = 6;

type Box = { x: number; y: number; rx: number; ry: number };

export type MeshTransitionInput = {
  x: Float64Array;
  y: Float64Array;
  radius: Float64Array;
  group: Int32Array;
  members: readonly number[][];
  // Each node's community before the update, or -1.
  before: Int32Array;
  // Nodes without a position of their own yet.
  fresh: Uint8Array;
  pinned: Uint8Array;
  // Ungrouped nodes that the layout hangs outside their closest match.
  hanging: Uint8Array;
  // Nodes still travelling from the previous update.
  travelling?: Uint8Array;
  links: { source: Int32Array; target: Int32Array; weight: Float64Array };
  // Ends of links that changed between nodes that stayed on the map.
  changed: Iterable<number>;
  layout: MeshLayout;
  padding: number;
};

export type MeshTransition = {
  x: Float64Array;
  y: Float64Array;
  // Nodes that travel on their own and join their community's outline on arrival.
  solo: Uint8Array;
  // Nodes that settle once everything has arrived; the rest stay exactly where they are.
  wake: number[];
};

const separation = (a: Box, b: Box) =>
  Math.max(
    Math.abs(a.x - b.x) - a.rx - b.rx,
    Math.abs(a.y - b.y) - a.ry - b.ry,
  );

// Distance from a box's centre to its inscribed ellipse along a unit direction.
const reach = ({ rx, ry }: Box, ux: number, uy: number) =>
  (rx * ry) / (Math.hypot(ry * ux, rx * uy) || 1);

// Plans how a placed map becomes the next one: communities keep their place, nodes that changed community
// move over, split-off parts move beside the rest, and only communities in the way make room.
export function planMeshTransition({
  radius,
  group,
  members,
  before,
  fresh,
  pinned,
  hanging,
  travelling,
  links,
  changed,
  layout,
  padding,
  ...from
}: MeshTransitionInput): MeshTransition {
  const n = group.length;
  const x = from.x.slice();
  const y = from.y.slice();
  const solo = travelling?.slice() ?? new Uint8Array(n);
  const wake = new Set<number>();
  const gap = Math.max(12, layout.communityGap);
  const clearance = gap / 2;
  const spacing = layout.nodeSpacing;

  const boxOf = (
    list: Iterable<number>,
    xs: Float64Array = x,
    ys: Float64Array = y,
  ): Box | undefined => {
    let left = Infinity,
      right = -Infinity,
      top = Infinity,
      bottom = -Infinity;
    for (const i of list) {
      const r = radius[i] + padding;
      left = Math.min(left, xs[i] - r);
      right = Math.max(right, xs[i] + r);
      top = Math.min(top, ys[i] - r);
      bottom = Math.max(bottom, ys[i] + r);
    }
    return left === Infinity
      ? undefined
      : {
          x: (left + right) / 2,
          y: (top + bottom) / 2,
          rx: (right - left) / 2,
          ry: (bottom - top) / 2,
        };
  };
  const shift = (list: Iterable<number>, dx: number, dy: number) => {
    for (const i of list) {
      if (pinned[i]) continue;
      x[i] += dx;
      y[i] += dy;
    }
  };

  // Each community continues the old one it shares most nodes with; an old one has a single heir.
  const oldMembers: number[][] = [];
  before.forEach((old, i) => {
    if (old >= 0 && !fresh[i]) (oldMembers[old] ??= []).push(i);
  });
  const origin = new Int32Array(members.length).fill(-1);
  const home = new Int32Array(members.length).fill(-1);
  const heir = new Int32Array(oldMembers.length).fill(-1);
  const shares: { g: number; old: number; count: number }[] = [];
  const known = members.map((list, g) => {
    const counts = new Map<number, number>();
    for (const i of list)
      if (before[i] >= 0 && !fresh[i])
        counts.set(before[i], (counts.get(before[i]) ?? 0) + 1);
    let total = 0;
    let most = 0;
    for (const [old, count] of counts) {
      shares.push({ g, old, count });
      total += count;
      if (count > most) ((most = count), (home[g] = old));
    }
    return total;
  });
  shares.sort((a, b) => b.count - a.count || a.g - b.g || a.old - b.old);
  for (const { g, old, count } of shares) {
    // A few shared nodes don't make a large community the heir of a small one.
    if (origin[g] >= 0 || heir[old] >= 0 || count * 3 < known[g]) continue;
    origin[g] = old;
    heir[old] = g;
  }

  const { source, target, weight } = links;
  const start = new Int32Array(n + 1);
  for (let k = 0; k < source.length; k++) {
    start[source[k] + 1]++;
    start[target[k] + 1]++;
  }
  for (let i = 0; i < n; i++) start[i + 1] += start[i];
  const fill = start.slice(0, n);
  const linked = new Int32Array(source.length * 2);
  const strength = new Float64Array(source.length * 2);
  for (let k = 0; k < source.length; k++) {
    linked[fill[source[k]]] = target[k];
    strength[fill[source[k]]++] = weight[k];
    linked[fill[target[k]]] = source[k];
    strength[fill[target[k]]++] = weight[k];
  }

  const anchored = new Uint8Array(n);
  // Lands nodes among the ones they link to, starting with those that link to placed nodes.
  const land = (list: number[], g: number) => {
    const waiting = new Set(list);
    const offer = (i: number, next: Set<number>) => {
      for (let p = start[i]; p < start[i + 1]; p++) {
        const j = linked[p];
        if (anchored[j] && strength[p] > 0 && group[j] === g) {
          next.add(i);
          break;
        }
      }
    };
    let wave = new Set<number>();
    for (const i of list) offer(i, wave);
    while (wave.size) {
      for (const i of wave) {
        let sx = 0,
          sy = 0,
          sum = 0;
        for (let p = start[i]; p < start[i + 1]; p++) {
          const j = linked[p];
          if (group[j] !== g || !anchored[j] || !(strength[p] > 0)) continue;
          sx += x[j] * strength[p];
          sy += y[j] * strength[p];
          sum += strength[p];
        }
        const angle = i * GOLDEN;
        x[i] = sx / sum + Math.cos(angle) * spacing * 0.4;
        y[i] = sy / sum + Math.sin(angle) * spacing * 0.4;
        waiting.delete(i);
      }
      const next = new Set<number>();
      for (const i of wave) {
        anchored[i] = 1;
        for (let p = start[i]; p < start[i + 1]; p++)
          if (strength[p] > 0 && waiting.has(linked[p])) next.add(linked[p]);
      }
      wave = next;
    }
    if (!waiting.size) return;
    const box = boxOf(members[g].filter((i) => anchored[i]));
    let k = 0;
    for (const i of waiting) {
      const d = spacing * 0.6 * Math.sqrt(k + 0.5);
      x[i] = (box?.x ?? from.x[i]) + Math.cos(k * GOLDEN) * d;
      y[i] = (box?.y ?? from.y[i]) + Math.sin(k * GOLDEN) * d;
      anchored[i] = 1;
      k++;
    }
  };

  const oldBoxes = oldMembers.map((list) => boxOf(list, from.x, from.y));
  const boxes: (Box | undefined)[] = members.map(() => undefined);
  // Communities whose outline may need more room than before.
  const grown = new Set<number>();

  const wakeAround = (list: number[], g: number) => {
    for (const i of list) {
      wake.add(i);
      for (let p = start[i]; p < start[i + 1]; p++)
        if (group[linked[p]] === g) wake.add(linked[p]);
    }
  };
  const wakeAll = (g: number) => {
    for (const i of members[g]) wake.add(i);
  };
  // A community that takes in many nodes needs about this much room once it settles.
  const expand = (box: Box, count: number): Box => {
    const r = spacing * 0.6 * Math.sqrt(count) + padding;
    return { ...box, rx: Math.max(box.rx, r), ry: Math.max(box.ry, r) };
  };

  members.forEach((list, g) => {
    if (origin[g] < 0) return;
    const incoming: number[] = [];
    let staying = 0;
    for (const i of list) {
      if (pinned[i] || (!fresh[i] && before[i] === origin[g])) {
        anchored[i] = 1;
        staying++;
      } else incoming.push(i);
    }
    let box = boxOf(list.filter((i) => anchored[i]))!;
    if (incoming.length > Math.max(4, staying / 4)) {
      // A merged community draws up beside this one in its own shape.
      const blocks = new Map<number, number[]>();
      for (const i of incoming)
        if (before[i] >= 0 && !fresh[i]) {
          const block = blocks.get(before[i]);
          if (block) block.push(i);
          else blocks.set(before[i], [i]);
        }
      for (const block of blocks.values()) {
        // Strays from a community that carries on land one by one instead.
        if (
          block.length < BLOCK_MEMBERS ||
          block.length * 2 < oldMembers[before[block[0]]].length
        )
          continue;
        const own = boxOf(block)!;
        const dx = own.x - box.x,
          dy = own.y - box.y;
        const distance = Math.hypot(dx, dy);
        const ux = distance ? dx / distance : 1,
          uy = distance ? dy / distance : 0;
        const rest =
          reach(box, ux, uy) + reach(own, ux, uy) - 2 * padding + spacing / 2;
        if (distance > rest)
          shift(block, ux * (rest - distance), uy * (rest - distance));
        for (const i of block) {
          anchored[i] = 1;
          solo[i] = 1;
        }
        box = boxOf(list.filter((i) => anchored[i]))!;
      }
      const single = incoming.filter((i) => !anchored[i]);
      land(single, g);
      box = boxOf(list)!;
      if (single.length > staying / 4) box = expand(box, list.length);
      wakeAll(g);
      grown.add(g);
    } else {
      land(incoming, g);
      wakeAround(incoming, g);
      // A landing spot can lie a little outside the outline.
      if (incoming.length) {
        box = boxOf(list)!;
        grown.add(g);
      }
    }
    for (const i of incoming) if (!fresh[i]) solo[i] = 1;
    boxes[g] = box;
  });

  // The nearest place around `box` where it clears every other outline by `pad`, looking along (ux, uy) first.
  const freeSpot = (
    box: Box,
    ux: number,
    uy: number,
    pad: number,
    limit: number,
    skip = -1,
  ) => {
    const near = boxes.filter(
      (other, g): other is Box =>
        !!other && g !== skip && separation(box, other) < limit + pad,
    );
    const facing = Math.atan2(uy, ux);
    let best: { x: number; y: number } | undefined;
    let cost = Infinity;
    const step = Math.max(16, limit / 24);
    for (let d = 0; d <= limit && d < cost; d += step)
      for (let k = 0; k < (d ? ANGLES : 1); k++) {
        const turn = (k % 2 ? 1 : -1) * Math.ceil(k / 2);
        const price = d * (1 + Math.abs(turn) / ANGLES);
        if (price >= cost) continue;
        const angle = facing + (turn / ANGLES) * Math.PI * 2;
        const at = {
          ...box,
          x: box.x + Math.cos(angle) * d,
          y: box.y + Math.sin(angle) * d,
        };
        if (near.some((other) => separation(at, other) < pad)) continue;
        best = at;
        cost = price;
      }
    return best;
  };

  // Split-off and new communities, largest first since groups are numbered by size.
  members.forEach((list, g) => {
    if (origin[g] >= 0) return;
    const split = home[g] >= 0;
    const core = list.filter(
      (i) => !fresh[i] && (split ? before[i] === home[g] : true),
    );
    if (core.length) {
      let cx = 0,
        cy = 0;
      for (const i of core) {
        cx += x[i] / core.length;
        cy += y[i] / core.length;
      }
      let spread = 0;
      for (const i of core)
        spread += ((x[i] - cx) ** 2 + (y[i] - cy) ** 2) / core.length;
      // Parts that were scattered through the old community close ranks as they leave.
      const scale = Math.min(
        1,
        (spacing * 0.6 * Math.sqrt(core.length)) / (Math.sqrt(spread) || 1),
      );
      for (const i of core) {
        anchored[i] = 1;
        if (pinned[i]) continue;
        solo[i] = 1;
        x[i] = cx + (x[i] - cx) * scale;
        y[i] = cy + (y[i] - cy) * scale;
      }
    }
    for (const i of list) if (pinned[i]) anchored[i] = 1;
    const rest = list.filter((i) => !anchored[i]);
    for (const i of rest) if (!fresh[i]) solo[i] = 1;
    land(rest, g);
    wakeAll(g);
    grown.add(g);

    const box = boxOf(list)!;
    boxes[g] = box;
    if (list.some((i) => pinned[i])) return;
    const parent = split ? heir[home[g]] : -1;
    const other = parent >= 0 ? boxes[parent] : undefined;
    const dx = other ? box.x - other.x : box.x,
      dy = other ? box.y - other.y : box.y;
    const distance = Math.hypot(dx, dy);
    const ux = distance ? dx / distance : 1,
      uy = distance ? dy / distance : 0;
    const size = Math.max(box.rx, box.ry);
    const spot =
      freeSpot(
        box,
        ux,
        uy,
        clearance,
        2 * size + gap + (other ? 1.2 * Math.max(other.rx, other.ry) : 0),
        g,
      ) ??
      (other && {
        // Nothing free nearby: stand beside the rest and let the neighbours make room.
        x: other.x + ux * (reach(other, ux, uy) + reach(box, ux, uy) + gap),
        y: other.y + uy * (reach(other, ux, uy) + reach(box, ux, uy) + gap),
      });
    if (spot) shift(list, spot.x - box.x, spot.y - box.y);
    boxes[g] = boxOf(list);
  });

  // Communities in the way move aside whole. Pairs that were already close may stay as close.
  const fixed = members.map((list) => list.some((i) => pinned[i]));
  const allowed = (a: number, b: number) => {
    const old =
      origin[a] >= 0 && origin[b] >= 0
        ? separation(oldBoxes[origin[a]]!, oldBoxes[origin[b]]!)
        : Infinity;
    return Math.min(clearance, old);
  };
  const moves = new Uint8Array(members.length);
  const queue = [...grown];
  const push = (g: number, dx: number, dy: number) => {
    const box = boxes[g]!;
    shift(members[g], dx, dy);
    box.x += dx;
    box.y += dy;
    queue.push(g);
  };
  for (let q = 0; q < queue.length; q++) {
    const a = queue[q];
    for (let b = 0; b < members.length; b++) {
      const own = boxes[a],
        other = boxes[b];
      if (b === a || !own || !other) continue;
      const lacking = allowed(a, b) - separation(own, other);
      if (lacking <= 0.5) continue;
      const mover = fixed[b] ? a : b;
      if (fixed[mover] || moves[mover] >= 8) continue;
      moves[mover]++;
      const sign = mover === b ? 1 : -1;
      const dx = other.x - own.x,
        dy = other.y - own.y;
      const horizontal =
        Math.abs(dx) - own.rx - other.rx >= Math.abs(dy) - own.ry - other.ry;
      push(
        mover,
        horizontal ? (Math.sign(dx) || 1) * sign * lacking : 0,
        horizontal ? 0 : (Math.sign(dy) || 1) * sign * lacking,
      );
    }
  }

  // If the local pushes ran out, put the remaining movers beside the first free edge.
  const affected = new Set(queue);
  for (const a of affected) {
    const own = boxes[a]!;
    for (let b = 0; b < boxes.length; b++) {
      const other = boxes[b];
      if (!other || a === b || separation(own, other) >= allowed(a, b) - 0.5)
        continue;
      const g = fixed[a] ? b : a;
      if (fixed[g]) continue;
      const box = boxes[g]!;
      const edge = boxes
        .flatMap((blocker, k) =>
          blocker &&
          k !== g &&
          Math.abs(box.y - blocker.y) < box.ry + blocker.ry + clearance
            ? [
                {
                  left: blocker.x - blocker.rx - box.rx - clearance,
                  right: blocker.x + blocker.rx + box.rx + clearance,
                },
              ]
            : [],
        )
        .sort((a, b) => a.left - b.left);
      let x = box.x;
      for (const { left, right } of edge) if (x > left && x < right) x = right;
      shift(members[g], x - box.x, 0);
      box.x = x;
      affected.add(g);
    }
  }

  // Nodes left without a community step outside every outline.
  const disturbed = [...affected].flatMap((g) => boxes[g] ?? []);
  for (let i = 0; i < n; i++) {
    if (group[i] >= 0 || pinned[i]) continue;
    const left = !fresh[i] && before[i] >= 0;
    if (hanging[i]) {
      if (left) wake.add(i);
      continue;
    }
    const r = radius[i];
    const at = { x: x[i], y: y[i], rx: r, ry: r };
    if (!left && !disturbed.some((box) => separation(at, box) < 0)) continue;
    const old = left ? boxes[heir[before[i]]] : undefined;
    const dx = old ? at.x - old.x : at.x,
      dy = old ? at.y - old.y : at.y;
    const distance = Math.hypot(dx, dy);
    const spot = freeSpot(
      at,
      distance ? dx / distance : 1,
      distance ? dy / distance : 0,
      Math.min(clearance, spacing / 2),
      gap * 2 + (old ? 2 * Math.max(old.rx, old.ry) : 600),
    );
    if (spot) ((x[i] = spot.x), (y[i] = spot.y));
    solo[i] = 1;
  }

  // Without links to hold it, a woken node would drift towards the middle of the map.
  for (const i of changed)
    if (hanging[i] || group[i] >= 0 || start[i + 1] > start[i]) wake.add(i);
  return { x, y, solo, wake: [...wake] };
}
