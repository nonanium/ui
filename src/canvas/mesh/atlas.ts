import type { MultiPolygon, Ring } from "polygon-clipping";
import type { MeshEngine } from "./engine.js";
import {
  pressedShape,
  regionContains,
  ringArea,
  type Region,
  type RegionFrame,
  type RegionShape,
} from "./regions.js";
import type { MeshRelations } from "./runtime.js";
import { traceAround } from "./territory.js";

// A link between two communities or two regions; `strength` runs from 0 to 1.
export type MeshGroupLink = {
  source: string;
  target: string;
  strength: number;
};

// How the communities in each node's `community` relate to each other.
export type MeshOverview = {
  links: readonly MeshGroupLink[];
  regions?: {
    // The region of each community; those left out stand on their own.
    membership: Readonly<Record<string, string>>;
    labels?: Readonly<Record<string, string>>;
    links?: readonly MeshGroupLink[];
  };
};

// `count` is the strength; regions are numbered downwards from -1, apart from the communities.
export type AtlasLink = { a: number; b: number; count: number };

// Communities and regions draw about this many links each, at least one, and the rest only while hovered.
const MAIN_LINKS = 2;
// Typical community width on screen (px) below which the map shows regions instead of communities.
const REGIONS_ENTER = 56;
const REGIONS_EXIT = 72;
// How far a region reaches past its communities, in community gaps.
const REACH = 0.6;
// Half the widest space a region closes between its communities: in gaps, plus a share of their typical width.
const CLOSE = 1;
const CLOSE_WIDTH = 0.4;

type Territory = {
  parts: { shape: RegionShape; x: number; y: number }[];
  region: Region;
};

const mainLinks = (links: readonly AtlasLink[]) => {
  const drawn = new Map<number, number>();
  const keep = new Set<AtlasLink>();
  for (const link of links.slice().sort((a, b) => b.count - a.count)) {
    const a = drawn.get(link.a) ?? 0,
      b = drawn.get(link.b) ?? 0;
    if (a && b && (a >= MAIN_LINKS || b >= MAIN_LINKS)) continue;
    keep.add(link);
    drawn.set(link.a, a + 1);
    drawn.set(link.b, b + 1);
  }
  return links.filter((link) => keep.has(link));
};

const territoryId = (region: number) => -1 - region;

// Links between communities, and the regions they form, ready to place and draw.
export class MeshAtlas {
  readonly relations: MeshRelations;
  // Region names by index; undefined falls back to a count.
  readonly labels: (string | undefined)[];
  readonly names: string[];
  private region: Int32Array;
  private links: { all: AtlasLink[]; main: AtlasLink[] };
  private regionLinks: { all: AtlasLink[]; main: AtlasLink[] };
  private chosen: { far: boolean; hot?: Region; links: AtlasLink[] } | null =
    null;
  private territories = new Map<number, Territory>();
  private nextBuild = 0;
  private reach = 0;
  private width = { geometry: -1, songs: 0, value: 0 };
  // True while a region's outline waits for the layout to slow down.
  stale = false;

  // `groups` names the community of every group index.
  constructor(overview: MeshOverview, groups: readonly (string | undefined)[]) {
    const index = new Map<string, number>();
    groups.forEach((id, g) => id !== undefined && index.set(id, g));
    const resolve = (
      links: readonly MeshGroupLink[],
      find: (id: string) => number | undefined,
    ) => {
      const pairs = new Map<string, AtlasLink>();
      for (const { source, target, strength } of links) {
        const a = find(source),
          b = find(target);
        if (a === undefined || b === undefined || a === b || !(strength > 0))
          continue;
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        const pair = pairs.get(key);
        const count = Math.min(1, strength);
        if (pair) pair.count = Math.max(pair.count, count);
        else pairs.set(key, { a, b, count });
      }
      const all = [...pairs.values()];
      return { all, main: mainLinks(all) };
    };
    const names = new Map<string, number>();
    const { membership = {}, labels, links = [] } = overview.regions ?? {};
    this.region = Int32Array.from(groups, (id) => {
      if (id === undefined || !Object.hasOwn(membership, id)) return -1;
      const name = membership[id];
      if (!names.has(name)) names.set(name, names.size);
      return names.get(name)!;
    });
    this.names = [...names.keys()];
    this.labels = this.names.map((name) => labels?.[name]);
    this.links = resolve(overview.links, (id) => index.get(id));
    this.regionLinks = resolve(links, (id) => {
      const region = names.get(id);
      return region === undefined ? undefined : territoryId(region);
    });
    const { all } = this.links;
    const between = this.regionLinks.all;
    this.relations = {
      linkA: Int32Array.from(all, ({ a }) => a),
      linkB: Int32Array.from(all, ({ b }) => b),
      linkStrength: Float64Array.from(all, ({ count }) => count),
      region: this.region,
      regionA: Int32Array.from(between, ({ a }) => territoryId(a)),
      regionB: Int32Array.from(between, ({ b }) => territoryId(b)),
      regionStrength: Float64Array.from(between, ({ count }) => count),
    };
  }

  // The number standing for a community's region in links.
  territoryOf(g: number) {
    return territoryId(this.region[g]);
  }

  get hasRegions() {
    return this.names.length > 1;
  }

  // Width of the community a typical song is in, in world units.
  communityWidth(frames: readonly RegionFrame[], geometry: number) {
    // Hiding songs changes the communities without moving anything.
    const songs = frames.reduce((sum, { region }) => sum + region.count, 0);
    if (this.width.geometry === geometry && this.width.songs === songs)
      return this.width.value;
    const widths = frames
      .map(({ region: { shape, count } }) => ({
        width: Math.max(shape.right - shape.left, shape.bottom - shape.top),
        count,
      }))
      .sort((a, b) => a.width - b.width);
    let rest = songs / 2;
    const value = widths.find(({ count }) => (rest -= count) <= 0)?.width ?? 0;
    this.width = { geometry, songs, value };
    return value;
  }

  // Whether communities are too small on screen to tell apart.
  farAt(zoom: number, width: number, far: boolean) {
    return (
      this.hasRegions &&
      width > 0 &&
      width * zoom < (far ? REGIONS_EXIT : REGIONS_ENTER)
    );
  }

  // The zoom at which communities show again after opening a region.
  detailZoom() {
    return (REGIONS_EXIT * 1.1) / (this.width.value || 1);
  }

  // The links to draw; a hovered community or region also shows its weaker ones.
  visibleLinks(far: boolean, hot?: Region) {
    const { chosen } = this;
    if (chosen && chosen.far === far && chosen.hot === hot) return chosen.links;
    const touches = ({ a, b }: AtlasLink) =>
      !!hot &&
      (hot.territory === undefined
        ? hot.groups.includes(a) || hot.groups.includes(b)
        : territoryId(hot.territory) === a || territoryId(hot.territory) === b);
    const pick = (
      { all, main }: { all: AtlasLink[]; main: AtlasLink[] },
      keep: (link: AtlasLink) => boolean = () => true,
    ) => {
      const shown = new Set(main);
      return all.filter((l) => keep(l) && (shown.has(l) || touches(l)));
    };
    // Between two regions their own link stands for those of their communities.
    const apart = ({ a, b }: AtlasLink) =>
      this.region[a] >= 0 &&
      this.region[b] >= 0 &&
      this.region[a] !== this.region[b];
    const alone = ({ a, b }: AtlasLink) =>
      this.region[a] < 0 || this.region[b] < 0;
    const links = [
      ...(this.hasRegions ? pick(this.regionLinks) : []),
      ...(far
        ? pick(this.links, alone)
        : pick(
            this.links,
            (link) => !this.hasRegions || !apart(link) || touches(link),
          )),
    ];
    this.chosen = { far, hot, links };
    return links;
  }

  // One outline around each region's communities, pieces far from the others included.
  outlines(
    frames: readonly RegionFrame[],
    gap: number,
    engine: Pick<MeshEngine, "settled">,
    now: number,
  ) {
    const reach = Math.max(18, gap * REACH);
    const close = gap * CLOSE + this.width.value * CLOSE_WIDTH;
    const lists = new Map<number, RegionFrame[]>();
    const alone: RegionFrame[] = [];
    if (this.reach !== reach) this.territories.clear();
    this.reach = reach;
    for (const frame of frames) {
      const region = this.region[frame.region.groups[0]];
      if (region < 0) {
        alone.push(frame);
        continue;
      }
      const list = lists.get(region);
      if (list) list.push(frame);
      else lists.set(region, [frame]);
    }
    for (const id of this.territories.keys())
      if (!lists.has(id)) this.territories.delete(id);
    this.stale = false;
    const wait = !engine.settled && now < this.nextBuild;
    const began = performance.now();
    let built = false;
    for (const [id, list] of lists) {
      const previous = this.territories.get(id);
      if (
        previous?.parts.length === list.length &&
        list.every(({ region: { shape }, dx, dy }, i) => {
          const part = previous.parts[i];
          return part.shape === shape && part.x === dx && part.y === dy;
        })
      )
        continue;
      if (previous && wait) {
        this.stale = true;
        continue;
      }
      built = true;
      this.territories.set(id, {
        parts: list.map(({ region: { shape }, dx, dy }) => ({
          shape,
          x: dx,
          y: dy,
        })),
        region: territory(id, list, reach, close),
      });
    }
    // While the map moves, outlines take up at most a fifth of the time.
    if (built) this.nextBuild = now + (performance.now() - began) * 4;
    return {
      alone,
      territories: [...lists.keys()].map<RegionFrame>((id) => ({
        region: this.territories.get(id)!.region,
        dx: 0,
        dy: 0,
      })),
    };
  }
}

function ringBounds(rings: Ring[]) {
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  for (const ring of rings)
    for (const [x, y] of ring) {
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  return { left, right, top, bottom };
}

function territory(
  id: number,
  list: RegionFrame[],
  reach: number,
  close: number,
): Region {
  const pieces: MultiPolygon = traceAround(
    list.map(({ region: { shape }, dx, dy }) =>
      shape.hull.map(({ x, y }) => ({ x: x + dx, y: y + dy })),
    ),
    reach,
    close,
  ).map((ring) => [ring]);
  const shapeOf = (contours: MultiPolygon, x: number, y: number) =>
    pressedShape(
      {
        hull: [],
        path: undefined!,
        x,
        y,
        ...ringBounds(contours.map(([ring]) => ring)),
      },
      contours,
    );
  const largest = pieces.reduce((a, b) =>
    Math.abs(ringArea(b[0])) > Math.abs(ringArea(a[0])) ? b : a,
  );
  const box = ringBounds([largest[0]]);
  const centres = list
    .map(({ region, dx, dy }) => ({
      x: region.shape.x + dx,
      y: region.shape.y + dy,
      count: region.count,
    }))
    .filter(
      ({ x, y }) =>
        x >= box.left && x <= box.right && y >= box.top && y <= box.bottom,
    );
  const total = centres.reduce((sum, { count }) => sum + count, 0) || 1;
  let x = centres.reduce((sum, c) => sum + c.x * c.count, 0) / total,
    y = centres.reduce((sum, c) => sum + c.y * c.count, 0) / total;
  let main = shapeOf([largest], x, y);
  if (!regionContains(main, x, y)) {
    // A curved region's centre can lie outside it, so its name goes on the community nearest to that.
    const nearest = centres
      .filter((c) => regionContains(main, c.x, c.y))
      .sort(
        (a, b) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y),
      )[0];
    if (nearest) ({ x, y } = nearest);
    main = { ...main, x, y };
  }
  const top = list.reduce((a, b) =>
    b.region.shape.top + b.dy < a.region.shape.top + a.dy &&
    regionContains(main, b.region.shape.x + b.dx, b.region.shape.y + b.dy)
      ? b
      : a,
  );
  return {
    groups: list.map(({ region }) => region.groups[0]),
    territory: id,
    shape: pieces.length > 1 ? shapeOf(pieces, x, y) : main,
    main,
    crown: {
      x: (top.region.shape.left + top.region.shape.right) / 2 + top.dx,
      y: top.region.shape.top + top.dy - reach,
    },
    count: list.reduce((sum, { region }) => sum + region.count, 0),
    x: 0,
    y: 0,
  };
}
