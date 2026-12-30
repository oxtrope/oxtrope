// The towns of the heavy 3D scene: a voxel world made from a seed, its light and its meshes, in plain typed arrays
// (no three.js, so a test can run it alone). Same spec, same bytes.

/** Cells from the ground's bottom to the sky, in every town at every size. */
export const TOWN_HEIGHT = 119;
/** Streets run every `LOT` cells, `STREET` wide; what is between them is one lot. */
const LOT = 48;
const STREET = 5;
const WATER_LEVEL = 32;
const FLOOR = 4;

export interface TownSpec {
  readonly name: string;
  readonly seed: number;
  /** Cells along x and z. */
  readonly width: number;
  readonly depth: number;
  /** The share of dry lots with a house. */
  readonly houses: number;
  /** Billboards: each has a geometry and a painted canvas of its own. */
  readonly signs: number;
}

/**
 * Three smaller towns and the large one. At `size` 1 their meshes are about as large as those of a real film's scenes;
 * `size` scales the ground's sides, so it is squared in the number of quads.
 */
export const townSpecs = (size: number): readonly TownSpec[] => {
  const spec = (name: string, seed: number, width: number, depth: number, houses: number, signs: number): TownSpec => ({
    name, seed, width: Math.max(LOT + 8, Math.round(width * size)), depth: Math.max(LOT + 8, Math.round(depth * size)),
    houses, signs: Math.max(4, Math.round(signs * size * size)),
  });
  return [
    spec("harbour", 11, 290, 250, 0.4, 30),
    spec("market", 23, 250, 220, 0.4, 20),
    spec("valley", 37, 710, 590, 0.4, 80),
    spec("city", 53, 2406, 881, 0.24, 240),
  ];
};

export interface Car {
  readonly alongX: boolean;
  /** The lane's fixed coordinate, and where on it the car is at frame 0. */
  readonly lane: number;
  readonly start: number;
  /** Cells a frame, signed. */
  readonly speed: number;
  readonly hue: number;
}

export interface Sign {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly seed: number;
}

export interface Town {
  readonly spec: TownSpec;
  /** One block id a cell, column by column: `(z * width + x) * TOWN_HEIGHT + y`. */
  readonly cells: Uint16Array;
  /** Sky light, 0–15, two cells a byte. */
  readonly light: Uint8Array;
  /** The street or ground level of each column. */
  readonly ground: Uint8Array;
  readonly cars: readonly Car[];
  readonly signs: readonly Sign[];
}

// ---- blocks ----

const AIR = 0, STONE = 1, DIRT = 2, GRASS = 3, ROAD = 4, LINE = 5, CONCRETE = 6, BRICK = 7, PLASTER = 8, PLANKS = 9,
  ROOF = 10, TRUNK = 11, SAND = 12, GLASS = 13, LEAVES = 14, WATER = 15;
/** What a block is drawn as: nothing, a solid, a cut-out or water. */
const SOLID = 1, CUTOUT = 2, LIQUID = 3;
const KIND = Uint8Array.of(0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, CUTOUT, CUTOUT, LIQUID);
/** Linear colour of each block, three a block. */
const TINT = Float32Array.of(
  0, 0, 0, 0.35, 0.35, 0.37, 0.3, 0.2, 0.12, 0.2, 0.42, 0.12, 0.08, 0.08, 0.09, 0.75, 0.72, 0.6, 0.5, 0.5, 0.48,
  0.45, 0.16, 0.1, 0.72, 0.64, 0.5, 0.4, 0.26, 0.13, 0.22, 0.12, 0.1, 0.2, 0.13, 0.07, 0.65, 0.58, 0.38, 0.5, 0.65, 0.75,
  0.12, 0.34, 0.08, 0.08, 0.24, 0.4,
);

/** A seeded generator of numbers in [0, 1) (mulberry32). */
export const random = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
};

const hash = (a: number, b: number): number => {
  let h = Math.imul(a, 0x27d4eb2d) ^ Math.imul(b, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  return ((h ^ (h >>> 13)) >>> 0) / 2 ** 32;
};

/** Smooth noise in [0, 1) over a lattice of `step` cells. */
const noise = (seed: number, x: number, z: number, step: number): number => {
  const cx = Math.floor(x / step), cz = Math.floor(z / step);
  const ease = (t: number): number => t * t * (3 - 2 * t);
  const fx = ease(x / step - cx), fz = ease(z / step - cz);
  const at = (i: number, j: number): number => hash(seed + cx + i, (cz + j) * 7919 + seed);
  const near = at(0, 0) + (at(1, 0) - at(0, 0)) * fx;
  const far = at(0, 1) + (at(1, 1) - at(0, 1)) * fx;
  return near + (far - near) * fz;
};

// ---- the world ----

export function buildTown(spec: TownSpec): Town {
  const { seed, width, depth } = spec;
  const cells = new Uint16Array(width * depth * TOWN_HEIGHT);
  const ground = new Uint8Array(width * depth);
  const next = random(seed);

  // The ground: hills with a river through them, streets on top.
  for (let z = 0; z < depth; z++)
    for (let x = 0; x < width; x++) {
      const column = z * width + x;
      const at = column * TOWN_HEIGHT;
      let level = 34 + Math.floor(9 * noise(seed, x, z, 90) + 3 * noise(seed + 1, x, z, 17));
      const river = Math.abs(z - depth * (0.5 + 0.12 * Math.sin(x / 70 + seed)));
      if (river < 16) level = Math.min(level, 24 + Math.floor(river * 0.7));
      const street = x % LOT < STREET || z % LOT < STREET;
      if (street) level = Math.max(level, WATER_LEVEL + 2);
      cells.fill(STONE, at, at + level - 3);
      cells.fill(level < WATER_LEVEL + 1 ? SAND : DIRT, at + level - 3, at + level);
      cells[at + level] = street ? ((x % LOT === 2 || z % LOT === 2) && (x + z) % 6 < 3 ? LINE : ROAD) : level < WATER_LEVEL + 1 ? SAND : GRASS;
      if (level < WATER_LEVEL) cells.fill(WATER, at + level + 1, at + WATER_LEVEL + 1);
      ground[column] = level;
    }

  const set = (x: number, y: number, z: number, block: number): void => {
    cells[(z * width + x) * TOWN_HEIGHT + y] = block;
  };
  const signs: Sign[] = [];
  const sign = (x: number, y: number, z: number): void => {
    if (signs.length < spec.signs) signs.push({ x, y, z, seed: seed * 1000 + signs.length });
  };
  const house = (x0: number, z0: number, w: number, d: number, base: number): void => {
    const floors = 2 + Math.floor(next() ** 2 * 11);
    const wall = [CONCRETE, BRICK, PLASTER][Math.floor(next() * 3)] ?? BRICK;
    const top = Math.min(base + floors * FLOOR, TOWN_HEIGHT - 4);
    for (let z = z0; z < z0 + d; z++)
      for (let x = x0; x < x0 + w; x++) {
        const at = (z * width + x) * TOWN_HEIGHT;
        const edge = x === x0 || x === x0 + w - 1 || z === z0 || z === z0 + d - 1;
        for (let y = (ground[z * width + x] ?? 0) + 1; y <= top; y++) {
          const storey = (y - base) % FLOOR;
          const window = storey === 2 && (x - x0) % 4 !== 0 && (z - z0) % 4 !== 0;
          const windowWall = storey === 2 && ((x - x0) % 4 === 2 || (z - z0) % 4 === 2);
          cells[at + y] = y === top ? ROOF : y <= base ? CONCRETE : edge ? (window || windowWall ? GLASS : wall)
            : storey === 0 ? PLANKS : AIR;
        }
      }
    sign(x0 + w / 2, Math.max(base + 5, top - 6), z0 + d + 1);
  };
  const tree = (x: number, z: number): void => {
    const base = ground[z * width + x] ?? 0;
    if (base <= WATER_LEVEL) return;
    const trunk = 4 + Math.floor(next() * 5);
    for (let y = 1; y <= trunk; y++) set(x, base + y, z, TRUNK);
    for (let dy = -2; dy <= 3; dy++) {
      const r = dy < 2 ? 3 : 1;
      for (let dz = -r; dz <= r; dz++)
        for (let dx = -r; dx <= r; dx++) {
          const at = ((z + dz) * width + x + dx) * TOWN_HEIGHT + base + trunk + dy;
          if (dx * dx + dz * dz <= r * r + 1 && next() < 0.75 && cells[at] === AIR) cells[at] = LEAVES;
        }
    }
  };

  // The lots: a house with a garden, or a park.
  for (let lz = STREET; lz + LOT - STREET < depth; lz += LOT)
    for (let lx = STREET; lx + LOT - STREET < width; lx += LOT) {
      const w = 16 + Math.floor(next() * 18), d = 16 + Math.floor(next() * 18);
      const x0 = lx + 3 + Math.floor(next() * (LOT - STREET - w - 6)), z0 = lz + 3 + Math.floor(next() * (LOT - STREET - d - 6));
      let lowest = 255, highest = 0;
      for (const [x, z] of [[x0, z0], [x0 + w, z0], [x0, z0 + d], [x0 + w, z0 + d]] as const) {
        const g = ground[z * width + x] ?? 0;
        lowest = Math.min(lowest, g);
        highest = Math.max(highest, g);
      }
      const built = lowest > WATER_LEVEL && next() < spec.houses;
      if (built) house(x0, z0, w, d, highest + 1);
      else sign(lx + 20, highest + 12, lz);
      for (let i = built ? 4 : 8; i > 0; i--) {
        const x = lx + 4 + Math.floor(next() * (LOT - STREET - 8)), z = lz + 4 + Math.floor(next() * (LOT - STREET - 8));
        if (!built || x < x0 - 1 || x > x0 + w || z < z0 - 1 || z > z0 + d) tree(x, z);
      }
    }

  const cars: Car[] = [];
  for (let n = Math.floor((width * depth) / CELLS_A_CAR); n > 0; n--) {
    const alongX = next() < 0.5;
    const across = alongX ? depth : width;
    const back = next() < 0.5;
    cars.push({
      alongX, lane: Math.floor(next() * Math.floor(across / LOT)) * LOT + (back ? 1.2 : 3.8),
      start: next() * (alongX ? width : depth), speed: (back ? -1 : 1) * (0.15 + 0.3 * next()), hue: next(),
    });
  }
  return { spec, cells, light: skyLight(cells), ground, cars, signs };
}

/** Ground cells for one car. */
const CELLS_A_CAR = 90;

/** Full light down to the first block of a column, less under leaves, little under a roof. */
function skyLight(cells: Uint16Array): Uint8Array {
  const light = new Uint8Array((cells.length + 1) >> 1);
  for (let at = 0; at < cells.length; at += TOWN_HEIGHT) {
    let level = 15;
    for (let i = at + TOWN_HEIGHT - 1; i >= at; i--) {
      const kind = KIND[cells[i] ?? 0];
      if (kind === SOLID) level = 4;
      else if (kind !== 0 && level > 5) level--;
      light[i >> 1] = (light[i >> 1] ?? 0) | (level << ((i & 1) * 4));
    }
  }
  return light;
}

/** The sky light of cell `i`, 0–1. */
export const lightOf = (light: Uint8Array, i: number): number => (((light[i >> 1] ?? 0) >> ((i & 1) * 4)) & 15) / 15;

// ---- the meshes ----

/** Vertex attributes in the order they are kept: name and numbers a vertex. */
export const ATTRIBUTES = [["position", 3], ["normal", 3], ["uv", 2], ["color", 3], ["light", 4]] as const;
export const BUCKETS = ["solid", "cutout", "water"] as const;

export interface Bucket {
  readonly kind: (typeof BUCKETS)[number];
  readonly quads: number;
  /** One array for each of `ATTRIBUTES`, four vertices a quad. */
  readonly attributes: readonly Float32Array<ArrayBuffer>[];
  /** Two triangles a quad. */
  readonly index: Uint32Array<ArrayBuffer>;
}

/** The attributes the mesher writes; the normals follow from the corners. */
const GROWN = ATTRIBUTES.filter(([name]) => name !== "normal");

/** The normal of each quad, at its four corners: the cross product of two sides, which are cell edges, so it is exact. */
const normalsOf = (position: Float32Array): Float32Array<ArrayBuffer> => {
  const normal = new Float32Array(position.length);
  const side = (at: number, corner: number, axis: number): number => (position[at + corner * 3 + axis] ?? 0) - (position[at + axis] ?? 0);
  for (let at = 0; at < position.length; at += 12)
    for (let axis = 0; axis < 3; axis++) {
      const a = (axis + 1) % 3, b = (axis + 2) % 3;
      const n = side(at, 1, a) * side(at, 3, b) - side(at, 1, b) * side(at, 3, a);
      for (let c = 0; c < 4; c++) normal[at + c * 3 + axis] = n;
    }
  return normal;
};

/** Quads in one piece of a growing bucket. */
const PIECE = 1 << 17;

/**
 * A bucket while its size is not known: pieces of every attribute but the normals, joined at the end. `meshTown` holds
 * the pieces until all buckets are joined, so a cold run's peak is both together and does not hang on V8's collections.
 */
class Growing {
  quads = 0;
  readonly pieces: Float32Array[][] = GROWN.map(() => []);
  now: Float32Array[] = [];

  /** The number of the next quad in the newest pieces (`now`). */
  open(): number {
    const at = this.quads++ % PIECE;
    if (at === 0) {
      this.now = GROWN.map(([, n]) => new Float32Array(PIECE * 4 * n));
      this.now.forEach((piece, a) => this.pieces[a]?.push(piece));
    }
    return at;
  }

  finish(kind: Bucket["kind"]): Bucket {
    const joined = new Map<string, Float32Array<ArrayBuffer>>(GROWN.map(([name, n], a) => {
      const all = new Float32Array(this.quads * 4 * n);
      this.pieces[a]?.forEach((piece, i) => {
        const at = i * PIECE * 4 * n;
        all.set(piece.subarray(0, all.length - at), at);
      });
      return [name, all];
    }));
    const none = new Float32Array(0);
    joined.set("normal", normalsOf(joined.get("position") ?? none));
    const attributes = ATTRIBUTES.map(([name]) => joined.get(name) ?? none);
    const index = new Uint32Array(this.quads * 6);
    for (let q = 0, i = 0; q < this.quads; q++) {
      const v = q * 4;
      index[i++] = v;
      index[i++] = v + 1;
      index[i++] = v + 2;
      index[i++] = v;
      index[i++] = v + 2;
      index[i++] = v + 3;
    }
    return { kind, quads: this.quads, attributes, index };
  }
}

/** Each face of a cell: its normal, then its corners counter-clockwise seen from outside. */
const FACES: readonly (readonly [readonly [number, number, number], readonly (readonly [number, number, number])[]])[] = [
  [[1, 0, 0], [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]]],
  [[-1, 0, 0], [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]]],
  [[0, 1, 0], [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]]],
  [[0, -1, 0], [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]]],
  [[0, 0, 1], [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]]],
  [[0, 0, -1], [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]]],
];
const CORNER_UV = [0, 0, 1, 0, 1, 1, 0, 1] as const;
/** Tiles a side of the atlas (./index.tsx paints it): tile = block id. */
export const TILES = 4;

/**
 * The faces of every block that something shows through to, in buckets by how they are drawn. The outermost cells are not meshed:
 * they are the neighbours the others look at. Positions are centred on the ground's middle.
 */
export function meshTown(town: Town): Bucket[] {
  const { cells, light, spec: { width, depth } } = town;
  const step = (x: number, y: number, z: number): number => (z * width + x) * TOWN_HEIGHT + y;
  const faces = FACES.map(([n, corners]) => ({
    next: step(...n),
    corners: corners.map((c, i) => {
      // The two cells beside the corner in the layer the face looks at, and the one between them (corner shade).
      const [a, b] = [0, 1, 2].filter((axis) => n[axis] === 0).map((axis) => {
        const d = [0, 0, 0];
        d[axis] = (c[axis] ?? 0) * 2 - 1;
        return step(d[0] ?? 0, d[1] ?? 0, d[2] ?? 0);
      });
      return { x: c[0], y: c[1], z: c[2], a: a ?? 0, b: b ?? 0, u: CORNER_UV[i * 2] ?? 0, v: CORNER_UV[i * 2 + 1] ?? 0 };
    }),
  }));
  const growing = BUCKETS.map(() => new Growing());
  for (let z = 1; z < depth - 1; z++)
    for (let x = 1; x < width - 1; x++) {
      const column = step(x, 0, z);
      for (let y = 1; y < TOWN_HEIGHT - 1; y++) {
        const i = column + y;
        const block = cells[i] ?? 0;
        if (block === AIR) continue;
        const kind = KIND[block] ?? 0;
        for (const face of faces) {
          const front = i + face.next;
          const other = cells[front] ?? 0;
          const behind = KIND[other];
          if (behind === SOLID || (kind === LIQUID && other !== AIR) || (block === GLASS && other === GLASS)) continue;
          const bucket = growing[kind - 1];
          if (bucket === undefined) continue;
          const q = bucket.open();
          const [position, uv, color, lit] = bucket.now;
          if (position === undefined || uv === undefined || color === undefined || lit === undefined) continue;
          const sky = lightOf(light, front);
          const shade = 0.85 + 0.15 * hash(i, block);
          const glow = block === GLASS && hash(x >> 2, y * 31 + (z >> 2)) < 0.3 ? 1 : 0;
          for (let c = 0; c < 4; c++) {
            const corner = face.corners[c];
            if (corner === undefined) continue;
            const v = q * 4 + c;
            position[v * 3] = x + corner.x - width / 2;
            position[v * 3 + 1] = y + corner.y - WATER_LEVEL;
            position[v * 3 + 2] = z + corner.z - depth / 2;
            uv[v * 2] = ((block % TILES) + 0.02 + 0.96 * corner.u) / TILES;
            uv[v * 2 + 1] = (Math.floor(block / TILES) + 0.02 + 0.96 * corner.v) / TILES;
            const sideA = KIND[cells[front + corner.a] ?? 0] === SOLID ? 1 : 0;
            const sideB = KIND[cells[front + corner.b] ?? 0] === SOLID ? 1 : 0;
            const between = KIND[cells[front + corner.a + corner.b] ?? 0] === SOLID ? 1 : 0;
            const open = 1 - 0.18 * (sideA + sideB === 2 ? 3 : sideA + sideB + between);
            color[v * 3] = (TINT[block * 3] ?? 0) * shade;
            color[v * 3 + 1] = (TINT[block * 3 + 1] ?? 0) * shade;
            color[v * 3 + 2] = (TINT[block * 3 + 2] ?? 0) * shade;
            lit[v * 4] = sky;
            lit[v * 4 + 1] = glow;
            lit[v * 4 + 2] = open;
            lit[v * 4 + 3] = block === LEAVES ? hash(x, z) : 0;
          }
        }
      }
    }
  return BUCKETS.map((kind, i) => (growing[i] ?? new Growing()).finish(kind));
}

/** Where a car is at `frame`: cell coordinates, on the street's level. */
export const carAt = (town: Town, car: Car, frame: number): { x: number; y: number; z: number } => {
  const { width, depth } = town.spec;
  const length = (car.alongX ? width : depth) - 2;
  const along = (((car.start + car.speed * frame) % length) + length) % length + 1;
  const x = car.alongX ? along : car.lane, z = car.alongX ? car.lane : along;
  return { x, y: (town.ground[Math.floor(z) * width + Math.floor(x)] ?? 0) + 1, z };
};
