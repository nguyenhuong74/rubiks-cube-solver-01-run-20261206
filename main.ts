// Rubik's Cube solver for make.fun rubiks-cube-solver-01-run-20261206.
//
// A from-scratch two-phase (Kociemba) solver. A 3D facelet model derives the
// six face turns; from them come a cubie model, Kociemba coordinates, move
// tables and breadth-first pruning tables (all built at runtime, nothing
// copied in). Phase 1 reduces the cube to the subgroup <U, D, R2, L2, F2, B2>;
// phase 2 finishes inside it. The cube is solved from four viewpoints (the
// cube as given, two whole-cube rotations that put another axis vertical, and
// the inverse cube, whose solutions invert back) and the shortest solution
// wins. Every budget is a node count, never the wall clock, so two runs on
// the same set write byte-identical answers.
//
// Node 22, no dependencies, no network. Reads /input/<id>/cube.txt (or
// $MAKEFUN_INPUT_DIR) and writes /output/<id>/solution.txt (or
// $MAKEFUN_OUTPUT_DIR).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FACES = 'URFDLB';

// ---------------------------------------------------------------------------
// 3D facelet geometry. A facelet is (face, row, col) as seen from outside the
// cube, U up for the side faces, F at the bottom of U's picture and at the
// top of D's. Coordinates: x to the R, y to the U, z to the F.
// ---------------------------------------------------------------------------
const NORMALS = [
  [0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1],
];

function faceletXYZ(face, row, col) {
  switch (face) {
    case 0: return [col - 1, 1, row - 1]; // U: top row is the B side
    case 1: return [1, 1 - row, 1 - col]; // R: left column is the F side
    case 2: return [col - 1, 1 - row, 1]; // F
    case 3: return [col - 1, -1, 1 - row]; // D: top row is the F side
    case 4: return [-1, 1 - row, col - 1]; // L: left column is the B side
    default: return [1 - col, 1 - row, -1]; // B: left column is the R side
  }
}

const FL_POS = new Array(54);
const FL_NOR = new Array(54);
for (let f = 0; f < 6; f++) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const i = f * 9 + r * 3 + c;
      FL_POS[i] = faceletXYZ(f, r, c);
      FL_NOR[i] = NORMALS[f];
    }
  }
}
const key3 = (v) => (v[0] + 1) * 9 + (v[1] + 1) * 3 + (v[2] + 1);
const FL_AT = new Map();
for (let i = 0; i < 54; i++) FL_AT.set(key3(FL_POS[i]) * 27 + key3(FL_NOR[i]), i);

// Quarter turns, clockwise as seen looking at the face from outside. Each is
// a 90-degree rotation of the face's layer about the face axis.
const QUARTER = [
  { axis: (p) => p[1] === 1, rot: (x, y, z) => [-z, y, x] }, // U
  { axis: (p) => p[0] === 1, rot: (x, y, z) => [x, z, -y] }, // R
  { axis: (p) => p[2] === 1, rot: (x, y, z) => [y, -x, z] }, // F
  { axis: (p) => p[1] === -1, rot: (x, y, z) => [z, y, -x] }, // D
  { axis: (p) => p[0] === -1, rot: (x, y, z) => [x, -z, y] }, // L
  { axis: (p) => p[2] === -1, rot: (x, y, z) => [-y, x, z] }, // B
];

// FL_PERM[f][i]: the facelet the sticker at i moves to under a clockwise
// quarter turn of face f.
const FL_PERM = [];
for (let f = 0; f < 6; f++) {
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) {
    const p = FL_POS[i];
    const n = FL_NOR[i];
    if (!QUARTER[f].axis(p)) { perm[i] = i; continue; }
    const p2 = QUARTER[f].rot(p[0], p[1], p[2]);
    const n2 = QUARTER[f].rot(n[0], n[1], n[2]);
    perm[i] = FL_AT.get(key3(p2) * 27 + key3(n2));
  }
  FL_PERM.push(perm);
}

// ---------------------------------------------------------------------------
// Cubie model. Corner slots (x, y, z), all coordinates nonzero, in the order
// URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB. Edge slots in the order UR, UF,
// UL, UB, DR, DF, DL, DB, FR, FL, BL, BR.
// ---------------------------------------------------------------------------
const CORNER_POS = [
  [1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1],
  [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1],
];
const EDGE_POS = [
  [1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1],
  [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1],
  [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1],
];

// A corner slot's three facelets in cyclic order as seen from outside the
// corner, starting with the U/D facelet. The order [y, x, z] runs clockwise
// where x*y*z is +1, [y, z, x] elsewhere.
function cornerSlots(p) {
  const [sx, sy, sz] = p;
  const fy = FL_AT.get(key3(p) * 27 + key3([0, sy, 0]));
  const fx = FL_AT.get(key3(p) * 27 + key3([sx, 0, 0]));
  const fz = FL_AT.get(key3(p) * 27 + key3([0, 0, sz]));
  return sx * sy * sz === 1 ? [fy, fx, fz] : [fy, fz, fx];
}
// An edge slot's two facelets, primary first: the U/D facelet for U/D-layer
// edges, the F/B facelet for middle-layer edges.
function edgeSlots(p) {
  const [sx, sy, sz] = p;
  if (sy !== 0) {
    return [
      FL_AT.get(key3(p) * 27 + key3([0, sy, 0])),
      FL_AT.get(key3(p) * 27 + key3(sx !== 0 ? [sx, 0, 0] : [0, 0, sz])),
    ];
  }
  return [
    FL_AT.get(key3(p) * 27 + key3([0, 0, sz])),
    FL_AT.get(key3(p) * 27 + key3([sx, 0, 0])),
  ];
}
const CORNER_SLOTS = CORNER_POS.map(cornerSlots);
const EDGE_SLOTS = EDGE_POS.map(edgeSlots);

// Home colour codes, in each slot's cyclic order, starting with the U/D
// (corner) or primary (edge) colour.
function cornerCode(p) {
  const [sx, sy, sz] = p;
  const y = sy === 1 ? 'U' : 'D';
  const x = sx === 1 ? 'R' : 'L';
  const z = sz === 1 ? 'F' : 'B';
  return sx * sy * sz === 1 ? y + x + z : y + z + x;
}
function edgeCode(p) {
  const [sx, sy, sz] = p;
  if (sy !== 0) return (sy === 1 ? 'U' : 'D') + (sx === 1 ? 'R' : sx === -1 ? 'L' : sz === 1 ? 'F' : 'B');
  return (sz === 1 ? 'F' : 'B') + (sx === 1 ? 'R' : 'L');
}
const CORNER_CODES = CORNER_POS.map(cornerCode);
const EDGE_CODES = EDGE_POS.map(edgeCode);
const CORNER_BY_CODE = new Map(CORNER_CODES.map((c, i) => [c, i]));
const EDGE_BY_COLORS = new Map();
for (let i = 0; i < 12; i++) {
  EDGE_BY_COLORS.set(EDGE_CODES[i], i);
  EDGE_BY_COLORS.set(EDGE_CODES[i][1] + EDGE_CODES[i][0], i);
}

const SOLVED_FACELETS = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';

// A cubie state: cp/co (8 corners), ep/eo (12 edges). cp[i] is the cubie in
// slot i; co[i] its twist; ep/eo likewise for edges.
function solvedState() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}
function cloneState(st) {
  return { cp: st.cp.slice(), co: st.co.slice(), ep: st.ep.slice(), eo: st.eo.slice() };
}
function isSolved(st) {
  for (let i = 0; i < 8; i++) if (st.cp[i] !== i || st.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (st.ep[i] !== i || st.eo[i] !== 0) return false;
  return true;
}

// Parse a 54-letter facelet string into a cubie state, or null when it
// names no cube a 3x3x3 can be in.
function parseFacelets(s) {
  if (typeof s !== 'string' || s.length !== 54) return null;
  const cp = new Array(8);
  const co = new Array(8);
  for (let i = 0; i < 8; i++) {
    const sl = CORNER_SLOTS[i];
    const L = [s[sl[0]], s[sl[1]], s[sl[2]]];
    let k = -1;
    for (let j = 0; j < 3; j++) if (L[j] === 'U' || L[j] === 'D') k = j;
    if (k < 0) return null;
    const code = L[k] + L[(k + 1) % 3] + L[(k + 2) % 3];
    const piece = CORNER_BY_CODE.get(code);
    if (piece === undefined) return null;
    cp[i] = piece;
    co[i] = k;
  }
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 12; i++) {
    const sl = EDGE_SLOTS[i];
    const a = s[sl[0]];
    const b = s[sl[1]];
    const piece = EDGE_BY_COLORS.get(a + b);
    if (piece === undefined) return null;
    ep[i] = piece;
    eo[i] = a === EDGE_CODES[piece][0] ? 0 : 1;
  }
  return { cp, co, ep, eo };
}

// A cubie state back to its 54-letter facelet string.
function toFacelets(st) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i]; // centres never move
  for (let i = 0; i < 8; i++) {
    const code = CORNER_CODES[st.cp[i]];
    const sl = CORNER_SLOTS[i];
    for (let k = 0; k < 3; k++) out[sl[k]] = code[(k - st.co[i] + 3) % 3];
  }
  for (let i = 0; i < 12; i++) {
    const code = EDGE_CODES[st.ep[i]];
    const sl = EDGE_SLOTS[i];
    out[sl[0]] = st.eo[i] === 0 ? code[0] : code[1];
    out[sl[1]] = st.eo[i] === 0 ? code[1] : code[0];
  }
  return out.join('');
}

// Compose a move state m onto st in place: st <- st * m (m applied after st).
function applyMove(st, m) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let to = 0; to < 8; to++) {
    const from = m.cp[to];
    cp[to] = st.cp[from];
    co[to] = (st.co[from] + m.co[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    const from = m.ep[to];
    ep[to] = st.ep[from];
    eo[to] = (st.eo[from] + m.eo[to]) % 2;
  }
  st.cp = cp; st.co = co; st.ep = ep; st.eo = eo;
  return st;
}

// The six basic quarter turns, derived by applying each face's facelet
// permutation to the solved cube and parsing the result.
const BASIC = [];
for (let f = 0; f < 6; f++) {
  const perm = FL_PERM[f];
  const s = new Array(54);
  for (let i = 0; i < 54; i++) s[perm[i]] = SOLVED_FACELETS[i];
  const st = parseFacelets(s.join(''));
  if (st === null) throw new Error('failed to derive basic move ' + FACES[f]);
  BASIC.push(st);
}

// The 18 moves: move number face*3 + power (0 quarter, 1 half, 2 counter).
const MOVES = [];
for (let f = 0; f < 6; f++) {
  const q = BASIC[f];
  const h = cloneState(solvedState()); applyMove(h, q); applyMove(h, q);
  const c = cloneState(solvedState()); applyMove(c, q); applyMove(c, q); applyMove(c, q);
  MOVES.push(q, h, c);
}
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---------------------------------------------------------------------------
// Coordinates. flip: edge orientations (11 bits; parity fixes the 12th).
// twist: corner orientations (7 base-3 digits; sum mod 3 fixes the 8th).
// slice: which 4 of the 12 edge slots hold middle-layer edges (495).
// cpPerm: corner permutation (8!, Lehmer code). epPerm: permutation of the 8
// U/D-layer edges (8!). slicePerm: permutation of the 4 middle edges (4!).
// ---------------------------------------------------------------------------
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const COMB = [];
for (let n = 0; n <= 12; n++) {
  COMB[n] = [];
  for (let k = 0; k <= 4; k++) COMB[n][k] = k === 0 || k === n ? 1 : k > n ? 0 : COMB[n - 1][k - 1] + COMB[n - 1][k];
}

function flipEncode(eo) {
  let v = 0;
  for (let i = 0; i < 11; i++) v = (v << 1) | eo[i];
  return v;
}
function flipDecode(v, eo) {
  let s = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = (v >> (10 - i)) & 1; s += eo[i]; }
  eo[11] = s & 1;
}
function twistEncode(co) {
  let v = 0;
  for (let i = 0; i < 7; i++) v = v * 3 + co[i];
  return v;
}
function twistDecode(v, co) {
  let s = 0;
  for (let i = 6; i >= 0; i--) { co[i] = v % 3; v = (v / 3) | 0; s += co[i]; }
  co[7] = (3 - (s % 3)) % 3;
}
// Slice index from the 12-bit mask of middle-edge slots: the combinadic rank,
// reversed so the solved mask (middle edges on slots 8..11) has index 0.
function sliceEncode(mask) {
  let idx = 0, k = 0;
  for (let p = 0; p < 12; p++) if ((mask >> p) & 1) { idx += COMB[p][k + 1]; k++; }
  return 494 - idx;
}
function sliceDecode(s) {
  let r = 494 - s;
  let mask = 0;
  for (let k = 3; k >= 0; k--) {
    let p = k;
    while (p + 1 < 12 && COMB[p + 1][k + 1] <= r) p++;
    r -= COMB[p][k + 1];
    mask |= 1 << p;
  }
  return mask;
}
function permEncode(a) {
  let idx = 0;
  for (let i = 0; i < a.length; i++) {
    let c = 0;
    for (let j = i + 1; j < a.length; j++) if (a[j] < a[i]) c++;
    idx += c * FACT[a.length - 1 - i];
  }
  return idx;
}
function permDecode(idx, n, a) {
  const used = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    let c = (idx / f) | 0;
    idx -= c * f;
    let v = -1;
    for (let j = 0; j < n; j++) {
      if (!used[j]) { if (c === 0) { v = j; break; } c--; }
    }
    a[i] = v; used[v] = true;
  }
}

function phase1Coords(st) {
  const flip = flipEncode(st.eo);
  const twist = twistEncode(st.co);
  let mask = 0;
  for (let i = 0; i < 12; i++) if (st.ep[i] >= 8) mask |= 1 << i;
  return { flip, twist, slice: sliceEncode(mask) };
}
// Phase-2 coordinates of a state already in the subgroup: corner permutation,
// U/D-edge permutation and middle-edge permutation.
function phase2Coords(st) {
  return {
    cp: permEncode(st.cp),
    ep: permEncode(st.ep.slice(0, 8)),
    sp: permEncode(st.ep.slice(8).map((v) => v - 8)),
  };
}

// ---------------------------------------------------------------------------
// Coordinate move tables, built at runtime from the cubie move tables.
// ---------------------------------------------------------------------------
function buildMoveTables() {
  const flipMove = new Uint16Array(2048 * 18);
  const twistMove = new Uint16Array(2187 * 18);
  const sliceMove = new Uint16Array(495 * 18);
  const eo = new Array(12), eo2 = new Array(12);
  for (let f = 0; f < 2048; f++) {
    flipDecode(f, eo);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      for (let to = 0; to < 12; to++) eo2[to] = (eo[mv.ep[to]] + mv.eo[to]) & 1;
      flipMove[f * 18 + m] = flipEncode(eo2);
    }
  }
  const co = new Array(8), co2 = new Array(8);
  for (let t = 0; t < 2187; t++) {
    twistDecode(t, co);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      for (let to = 0; to < 8; to++) co2[to] = (co[mv.cp[to]] + mv.co[to]) % 3;
      twistMove[t * 18 + m] = twistEncode(co2);
    }
  }
  for (let s = 0; s < 495; s++) {
    const mask = sliceDecode(s);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      let m2 = 0;
      for (let to = 0; to < 12; to++) if ((mask >> mv.ep[to]) & 1) m2 |= 1 << to;
      sliceMove[s * 18 + m] = sliceEncode(m2);
    }
  }
  // Phase-2 moves only: U, U2, U', D, D2, D', R2, L2, F2, B2.
  const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
  const cpMove2 = new Uint16Array(40320 * 10);
  const epMove2 = new Uint16Array(40320 * 10);
  const spMove2 = new Uint8Array(24 * 10);
  const a = new Array(8), a2 = new Array(8);
  for (let i = 0; i < 40320; i++) {
    permDecode(i, 8, a);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES[P2[k]];
      for (let to = 0; to < 8; to++) a2[to] = a[mv.cp[to]];
      cpMove2[i * 10 + k] = permEncode(a2);
      for (let to = 0; to < 8; to++) a2[to] = a[mv.ep[to]];
      epMove2[i * 10 + k] = permEncode(a2);
    }
  }
  const b = new Array(4), b2 = new Array(4);
  for (let i = 0; i < 24; i++) {
    permDecode(i, 4, b);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES[P2[k]];
      for (let to = 0; to < 4; to++) b2[to] = b[mv.ep[to + 8] - 8];
      spMove2[i * 10 + k] = permEncode(b2);
    }
  }
  return { flipMove, twistMove, sliceMove, cpMove2, epMove2, spMove2, P2 };
}

// Breadth-first depth table over a coordinate pair: dist[a*N2+b] is the
// fewest moves taking that pair to (0, 0); 255 means unreachable (never
// happens for the pairs used here).
function buildPrune(size1, size2, moves, next1, next2) {
  const dist = new Uint8Array(size1 * size2).fill(255);
  const queue = new Int32Array(size1 * size2);
  let qh = 0, qt = 0;
  dist[0] = 0;
  queue[qt++] = 0;
  while (qh < qt) {
    const cur = queue[qh++];
    const d = dist[cur] + 1;
    const a = (cur / size2) | 0, b = cur % size2;
    for (let m = 0; m < moves; m++) {
      const n = next1[a * moves + m] * size2 + next2[b * moves + m];
      if (dist[n] === 255) { dist[n] = d; queue[qt++] = n; }
    }
  }
  return dist;
}

function buildPruneTables(T) {
  const flipSlice = buildPrune(2048, 495, 18, T.flipMove, T.sliceMove);
  const twistSlice = buildPrune(2187, 495, 18, T.twistMove, T.sliceMove);
  // flip+twist on its own: a third phase-1 lower bound that tightens the
  // search enough to pay for its own build.
  const flipTwist = buildPrune(2048, 2187, 18, T.flipMove, T.twistMove);
  const cornSlice = buildPrune(40320, 24, 10, T.cpMove2, T.spMove2);
  const edgeSlice = buildPrune(40320, 24, 10, T.epMove2, T.spMove2);
  return { flipSlice, twistSlice, flipTwist, cornSlice, edgeSlice };
}

// ---------------------------------------------------------------------------
// Two-phase search. All budgets are node counts, never wall-clock.
// ---------------------------------------------------------------------------
const OPP_FACE = [3, 4, 5, 0, 1, 2]; // opposite face: U<->D, R<->L, F<->B
const P2_FACE = [0, 0, 0, 3, 3, 3, 1, 4, 2, 5]; // face of each phase-2 slot
const MAX_PHASE1 = 12; // deepest phase 1 the search goes
const NODES_PER_VIEW = 6000000; // node budget per viewpoint, per cube
const NODES_PER_PHASE2 = 200000; // node budget per phase-2 call

class TwoPhase {
  constructor(T, P) {
    this.T = T;
    this.P = P;
    this.path1 = new Int8Array(MAX_PHASE1 + 1);
    this.path2 = new Int8Array(24);
    this.spent = 0;
    this.cap = 0;
    this.bestLen = 23;
    this.bestMoves = null;
    this.aborted = false;
    this.stopAtFirst = false;
    this.foundLen2 = 0;
    this.start = null;
  }

  phase1Bound(flip, twist, slice) {
    const P = this.P;
    let h = P.flipSlice[flip * 495 + slice];
    const t = P.twistSlice[twist * 495 + slice];
    if (t > h) h = t;
    const ft = P.flipTwist[flip * 2187 + twist];
    if (ft > h) h = ft;
    return h;
  }

  phase2Bound(cp, ep, sp) {
    const P = this.P;
    const c = P.cornSlice[cp * 24 + sp];
    const e = P.edgeSlice[ep * 24 + sp];
    return c > e ? c : e;
  }

  // Phase-2 IDA*: true when a solution of length <= maxDepth is found;
  // its length lands in this.foundLen2.
  searchP2(cp, ep, sp, depth, maxDepth, prevFace, counter) {
    if (counter.used > counter.cap) { counter.aborted = true; return false; }
    counter.used++;
    const h = this.phase2Bound(cp, ep, sp);
    if (depth + h > maxDepth) return false;
    if (h === 0) { this.foundLen2 = depth; return true; }
    if (depth === maxDepth) return false;
    const T = this.T;
    for (let k = 0; k < 10; k++) {
      const f = P2_FACE[k];
      if (f === prevFace) continue;
      if (prevFace >= 0 && OPP_FACE[f] === prevFace && f < prevFace) continue;
      this.path2[depth] = k;
      if (this.searchP2(T.cpMove2[cp * 10 + k], T.epMove2[ep * 10 + k], T.spMove2[sp * 10 + k], depth + 1, maxDepth, f, counter)) return true;
      if (counter.aborted) return false;
    }
    return false;
  }

  // Try phase 2 from the subgroup state reached by the phase-1 path so far.
  tryPhase2(depth1) {
    const limit = this.bestLen - 1 - depth1;
    if (limit < 0) return;
    const st = cloneState(this.start);
    for (let i = 0; i < depth1; i++) applyMove(st, MOVES[this.path1[i]]);
    const g = phase2Coords(st);
    const h2 = this.phase2Bound(g.cp, g.ep, g.sp);
    if (h2 > limit) return;
    const counter = { used: 0, cap: NODES_PER_PHASE2, aborted: false };
    let found = false;
    for (let d2 = h2; d2 <= limit && !found; d2++) {
      this.foundLen2 = 0;
      found = this.searchP2(g.cp, g.ep, g.sp, 0, d2, -1, counter);
      if (counter.aborted) break;
    }
    this.spent += counter.used;
    if (this.spent > this.cap) this.aborted = true;
    if (found) {
      const total = depth1 + this.foundLen2;
      const moves = [];
      for (let i = 0; i < depth1; i++) moves.push(this.path1[i]);
      for (let i = 0; i < this.foundLen2; i++) moves.push(this.T.P2[this.path2[i]]);
      this.bestLen = total;
      this.bestMoves = moves;
      if (this.stopAtFirst) this.aborted = true;
    }
  }

  // Phase-1 DFS: enumerate subgroup states reachable within maxDepth1.
  searchP1(flip, twist, slice, depth, maxDepth1, prevFace) {
    if (this.aborted) return;
    if (++this.spent > this.cap) { this.aborted = true; return; }
    const h = this.phase1Bound(flip, twist, slice);
    if (depth + h > maxDepth1) return;
    if (h === 0) {
      // In the subgroup: try phase 2, then stop extending phase 1 (any
      // trailing U/D turn belongs to phase 2).
      this.tryPhase2(depth);
      return;
    }
    if (depth === maxDepth1) return;
    // A longer phase 1 can only reach a total of depth + 2 or more; if that
    // cannot beat the best, stop this branch.
    if (depth + 1 >= this.bestLen) return;
    const T = this.T;
    for (let m = 0; m < 18; m++) {
      const f = (m / 3) | 0;
      if (f === prevFace) continue;
      if (prevFace >= 0 && OPP_FACE[f] === prevFace && f < prevFace) continue;
      this.path1[depth] = m;
      this.searchP1(T.flipMove[flip * 18 + m], T.twistMove[twist * 18 + m], T.sliceMove[slice * 18 + m], depth + 1, maxDepth1, f);
      if (this.aborted) return;
    }
  }

  // Improve on bestMoves (or find a first solution when bestMoves is null).
  // nodeCap is the node budget for this call; stopAtFirst ends the search at
  // the first solution found instead of the shortest within budget.
  solveView(st, nodeCap, bestMoves, stopAtFirst) {
    this.start = cloneState(st);
    this.spent = 0;
    this.cap = nodeCap;
    this.bestLen = bestMoves === null ? 23 : bestMoves.length;
    this.bestMoves = bestMoves;
    this.aborted = false;
    this.stopAtFirst = stopAtFirst;
    const c = phase1Coords(st);
    const h1 = this.phase1Bound(c.flip, c.twist, c.slice);
    for (let d1 = h1; d1 <= MAX_PHASE1 && !this.aborted; d1++) {
      this.searchP1(c.flip, c.twist, c.slice, 0, d1, -1);
    }
    return this.bestMoves;
  }
}

// ---------------------------------------------------------------------------
// Viewpoints. A solution for a rotated cube maps back to a solution for the
// original by relabelling its faces; a solution for the inverse cube maps
// back by reversing and inverting its moves.
// ---------------------------------------------------------------------------
function makeRotation(rot) {
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) {
    const p = rot(FL_POS[i][0], FL_POS[i][1], FL_POS[i][2]);
    const n = rot(FL_NOR[i][0], FL_NOR[i][1], FL_NOR[i][2]);
    perm[i] = FL_AT.get(key3(p) * 27 + key3(n));
  }
  const faceMap = new Array(6);
  for (let f = 0; f < 6; f++) {
    const n = rot(NORMALS[f][0], NORMALS[f][1], NORMALS[f][2]);
    faceMap[f] = NORMALS.findIndex((v) => v[0] === n[0] && v[1] === n[1] && v[2] === n[2]);
  }
  return { perm, faceMap };
}
const ROTATIONS = [
  makeRotation((x, y, z) => [x, y, z]), // as given: U/D vertical
  makeRotation((x, y, z) => [-y, x, z]), // R/L vertical
  makeRotation((x, y, z) => [x, z, -y]), // F/B vertical
];

function rotateFacelets(s, rot) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[rot.perm[i]] = FACES[rot.faceMap[FACES.indexOf(s[i])]];
  return out.join('');
}
function unrotateMoves(moves, rot) {
  // A move on rotated face f is a move on the original face whose image is f.
  return moves.map((m) => rot.faceMap.indexOf((m / 3) | 0) * 3 + (m % 3));
}

// The inverse of a cubie state: transpose the permutations, negate the
// orientations. A solution M for the inverse cube gives a solution for the
// cube itself as the reverse of M with every move inverted.
function invertState(st) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[st.cp[i]] = i; co[st.cp[i]] = (3 - st.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[st.ep[i]] = i; eo[st.ep[i]] = st.eo[i]; }
  return { cp, co, ep, eo };
}
function invertMoves(moves) {
  const out = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i];
    out.push(((m / 3) | 0) * 3 + (m % 3 === 0 ? 2 : m % 3 === 2 ? 0 : 1));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Driver: read every /input/<id>/cube.txt, solve, write /output/<id>/solution.txt.
// ---------------------------------------------------------------------------
function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const T = buildMoveTables();
  const P = buildPruneTables(T);
  const solver = new TwoPhase(T, P);
  for (const id of readdirSync(I).sort()) {
    const text = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
    const st = parseFacelets(text);
    if (st === null) throw new Error(`${id}/cube.txt names no cube`);
    let best = null;
    // Three whole-cube rotations, then the inverse cube.
    for (const rot of ROTATIONS) {
      const view = parseFacelets(rotateFacelets(text, rot));
      if (view === null) throw new Error(`${id}: rotation broke the cube`);
      const found = solver.solveView(view, NODES_PER_VIEW, best, false);
      if (found !== null && (best === null || found.length < best.length)) {
        best = unrotateMoves(found, rot);
      }
    }
    {
      const inv = parseFacelets(toFacelets(invertState(st)));
      if (inv === null) throw new Error(`${id}: inversion broke the cube`);
      const found = solver.solveView(inv, NODES_PER_VIEW, best, false);
      if (found !== null && (best === null || found.length < best.length)) {
        best = invertMoves(found);
      }
    }
    if (best === null) {
      // Fallback: a first-solution search, so no cube ever goes unanswered.
      best = solver.solveView(st, NODES_PER_VIEW, null, true);
      if (best === null) throw new Error(`${id}: no solution found`);
    }
    // Self-check: replay the solution on the scrambled cube.
    const check = cloneState(st);
    for (const m of best) applyMove(check, MOVES[m]);
    if (!isSolved(check)) throw new Error(`${id}: solution does not solve the cube`);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), best.map(moveName).join(' ') + '\n');
  }
}

main();
