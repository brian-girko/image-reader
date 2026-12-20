// Granite Docling V2 500M on hand-written WebGPU kernels, reading a docling-v2-pack/1 pack (run/pack.py).
//
//   const m = await Docling.load(device, "https://.../packs/r63/", { onProgress });
//   const page = await m.vision(pre, { route: "auto" });        // pre from preprocess.js
//   const { ids, map } = promptIds(m.vocab, pre, "<doclang>", page.fine);
//   const out = await m.generate(map, { maxNew: 8192, onTokens(ids) {} });
//
// Weights stay in their stored format on the GPU: int8 codes with one f32 scale per output row ("i8"), or the
// exact bf16 values ("bf16", the full model). The token table (4-bit with one fp16 scale per 32 values, int8, or
// bf16) is uploaded once and serves the input embedding and the tied output head. Activations are f32; the
// decoder's KV cache is fp16.
//
// Vision: tiles go through the encoder two at a time; both connector routes (64 and 256 tokens per tile) are
// computed in the same pass unless the route is forced, so the density router costs no second encoder pass.
// Decoder: the prompt is prefilled in chunks with a tiled matmul and causal flash attention; each generated
// token is then one chain of dispatches whose greedy argmax stays on the GPU, so 16 tokens are queued per submit.

const MMW = 64;   // matmul tile (rows and columns)

const HEAD = /* wgsl */ `
struct P { a: vec4<u32>, b: vec4<u32>, c: vec4<u32>, f: vec4<f32> }
@group(0) @binding(0) var<uniform> p: P;
fn erf_(x: f32) -> f32 {
  let a = abs(x);
  let t = 1.0 / (1.0 + 0.3275911 * a);
  let y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-a * a);
  return select(-y, y, x >= 0.0);
}
fn gelu_erf(x: f32) -> f32 { return 0.5 * x * (1.0 + erf_(x * 0.7071067811865476)); }
fn gelu_tanh(x: f32) -> f32 {
  let u = clamp(0.7978845608028654 * (x + 0.044715 * x * x * x), -15.0, 15.0);
  return 0.5 * x * (1.0 + tanh(u));
}
fn silu(x: f32) -> f32 { return x / (1.0 + exp(-x)); }
fn i8x4(w: u32) -> vec4<f32> {
  let i = bitcast<i32>(w);
  return vec4<f32>(vec4<i32>((i << 24u) >> 24u, (i << 16u) >> 24u, (i << 8u) >> 24u, i >> 24u));
}
fn bf2(w: u32) -> vec2<f32> { return vec2<f32>(bitcast<f32>(w << 16u), bitcast<f32>(w & 0xffff0000u)); }
`;

// Four consecutive weights W[n, k..k+3] of a matrix in format fmt (K is the row length).
const LOAD4 = {
  i8: (n, k, K) => `i8x4(W[${n} * (${K} / 4u) + (${k}) / 4u])`,
  bf16: (n, k, K) => `vec4<f32>(bf2(W[${n} * (${K} / 2u) + (${k}) / 2u]), bf2(W[${n} * (${K} / 2u) + (${k}) / 2u + 1u]))`,
};

const ACTS = ["", "y = gelu_tanh(y);", "y = gelu_erf(y);"];

// Y[r, n] (+)= epi(sum_k X[r, k] W[n, k]): 64 x 64 output tile per workgroup of 16 x 16 threads, each 4 x 4.
// a = (T, K, N, 0)  b = (x row offset, y row offset, 0, 0)  f.x = alpha (accumulate mode: Y += alpha * y)
const mmWGSL = (fmt, bias, act, acc) => HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> W: array<u32>;
@group(0) @binding(2) var<storage, read> S: array<f32>;
@group(0) @binding(3) var<storage, read> B: array<f32>;
@group(0) @binding(4) var<storage, read> X: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> Y: array<f32>;
var<workgroup> As: array<f32, 1024>;
var<workgroup> Bs: array<f32, 1024>;
@compute @workgroup_size(16, 16)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let T = p.a.x; let K = p.a.y; let N = p.a.z;
  let n0 = wg.x * 64u; let r0 = wg.y * 64u;
  let tx = lid.x; let ty = lid.y;
  let lr = li / 4u; let lq = li % 4u;
  let xr = (min(r0 + lr, T - 1u) + p.b.x) * (K / 4u);
  let wn = n0 + lr;
  var c0 = vec4<f32>(0.0); var c1 = vec4<f32>(0.0); var c2 = vec4<f32>(0.0); var c3 = vec4<f32>(0.0);
  for (var k0 = 0u; k0 < K; k0 += 16u) {
    let xv = X[xr + k0 / 4u + lq];
    let base = lq * 256u + lr;
    As[base] = xv.x; As[base + 64u] = xv.y; As[base + 128u] = xv.z; As[base + 192u] = xv.w;
    let wv = ${LOAD4[fmt]("wn", "k0 + lq * 4u", "K")};
    Bs[base] = wv.x; Bs[base + 64u] = wv.y; Bs[base + 128u] = wv.z; Bs[base + 192u] = wv.w;
    workgroupBarrier();
    for (var kk = 0u; kk < 16u; kk++) {
      let o = kk * 64u;
      let b = vec4<f32>(Bs[o + tx], Bs[o + tx + 16u], Bs[o + tx + 32u], Bs[o + tx + 48u]);
      c0 += As[o + ty] * b; c1 += As[o + ty + 16u] * b; c2 += As[o + ty + 32u] * b; c3 += As[o + ty + 48u] * b;
    }
    workgroupBarrier();
  }
  var cs = array<vec4<f32>, 4>(c0, c1, c2, c3);
  for (var i = 0u; i < 4u; i++) {
    let r = r0 + ty + 16u * i;
    if (r >= T) { continue; }
    let yo = (p.b.y + r) * N;
    for (var j = 0u; j < 4u; j++) {
      let n = n0 + tx + 16u * j;
      var y = cs[i][j];
      ${fmt === "i8" ? "y = y * S[n];" : "_ = S[0];"}
      ${bias ? "y = y + B[n];" : "_ = B[0];"}
      ${ACTS[act]}
      ${acc ? "Y[yo + n] = Y[yo + n] + p.f.x * y;" : "Y[yo + n] = y;"}
    }
  }
}`;

// One row: Y[n] (+)= epi(dot(X, W[n])). 8 rows per workgroup, 32 lanes per row.
// a = (N, K, 0, 0)  f.x = alpha. glu: rows n and n + N of a [2N, K] matrix, Y[n] = silu(gate) * up.
const mvWGSL = (fmt, bias, acc, glu) => HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> W: array<u32>;
@group(0) @binding(2) var<storage, read> S: array<f32>;
@group(0) @binding(3) var<storage, read> B: array<f32>;
@group(0) @binding(4) var<storage, read> X: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> Y: array<f32>;
var<workgroup> red: array<f32, ${glu ? 512 : 256}>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let N = p.a.x; let K = p.a.y;
  let row = li / 32u; let lane = li % 32u;
  let n = (wg.x + wg.y * 65535u) * 8u + row;
  let nn = min(n, N - 1u);
  var a = 0.0; var g = 0.0;
  for (var q = lane; q < K / 4u; q += 32u) {
    let x = X[q];
    a += dot(${LOAD4[fmt]("nn", "q * 4u", "K")}, x);
    ${glu ? `g += dot(${LOAD4[fmt]("(nn + N)", "q * 4u", "K")}, x);` : ""}
  }
  red[li] = a;
  ${glu ? "red[256u + li] = g;" : ""}
  workgroupBarrier();
  for (var s = 16u; s > 0u; s >>= 1u) {
    if (lane < s) {
      red[li] += red[li + s];
      ${glu ? "red[256u + li] += red[256u + li + s];" : ""}
    }
    workgroupBarrier();
  }
  if (lane == 0u && n < N) {
    var y = red[li];
    ${fmt === "i8" ? "y = y * S[n];" : "_ = S[0];"}
    ${bias ? "y = y + B[n];" : "_ = B[0];"}
    ${glu ? `var u = red[256u + li];${fmt === "i8" ? " u = u * S[n + N];" : ""} y = silu(y) * u;` : ""}
    ${acc ? "Y[n] = Y[n] + p.f.x * y;" : "Y[n] = p.f.x * y;"}
  }
}`;

// Output head over a 4-bit table: Y[v] = alpha * sum_g scale[v, g] * sum_{c<32} X[32 g + c] (code - 8). a = (V, H)
const HEAD4 = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> TB: array<u32>;
@group(0) @binding(2) var<storage, read> TS: array<u32>;
@group(0) @binding(3) var<storage, read> X: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> Y: array<f32>;
var<workgroup> red: array<f32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let V = p.a.x; let H = p.a.y; let G = H / 32u;
  let row = li / 32u; let lane = li % 32u;
  let v = (wg.x + wg.y * 65535u) * 8u + row;
  let vv = min(v, V - 1u);
  var a = 0.0;
  for (var g = lane; g < G; g += 32u) {
    let si = vv * G + g;
    let sc = unpack2x16float(TS[si / 2u])[si % 2u];
    var s = 0.0;
    for (var q = 0u; q < 4u; q++) {
      let w = TB[vv * (H / 8u) + g * 4u + q];
      let x0 = X[g * 8u + q * 2u]; let x1 = X[g * 8u + q * 2u + 1u];
      let lo = vec4<f32>(f32(w & 15u), f32((w >> 4u) & 15u), f32((w >> 8u) & 15u), f32((w >> 12u) & 15u)) - 8.0;
      let hi = vec4<f32>(f32((w >> 16u) & 15u), f32((w >> 20u) & 15u), f32((w >> 24u) & 15u), f32(w >> 28u)) - 8.0;
      s += dot(lo, x0) + dot(hi, x1);
    }
    a += s * sc;
  }
  red[li] = a;
  workgroupBarrier();
  for (var s = 16u; s > 0u; s >>= 1u) {
    if (lane < s) { red[li] += red[li + s]; }
    workgroupBarrier();
  }
  if (lane == 0u && v < V) { Y[v] = red[li] * p.f.x; }
}`;

// Greedy argmax over V logits, in two stages; the second appends the token to OUT and advances the state
// ST = [position of the current token, current token, tokens out, 0]. a = (V, partials)
const ARGMAX1 = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> L: array<f32>;
@group(0) @binding(2) var<storage, read_write> PART: array<vec2<u32>>;
var<workgroup> bv: array<f32, 256>;
var<workgroup> bi: array<u32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let V = p.a.x; let per = (V + p.a.y - 1u) / p.a.y;
  let lo = wg.x * per; let hi = min(lo + per, V);
  var m = -3.0e38; var mi = 0xffffffffu;
  for (var v = lo + li; v < hi; v += 256u) { let x = L[v]; if (x > m) { m = x; mi = v; } }
  bv[li] = m; bi[li] = mi;
  workgroupBarrier();
  for (var s = 128u; s > 0u; s >>= 1u) {
    if (li < s) {
      let x = bv[li + s]; let xi = bi[li + s];
      if (x > bv[li] || (x == bv[li] && xi < bi[li])) { bv[li] = x; bi[li] = xi; }
    }
    workgroupBarrier();
  }
  if (li == 0u) { PART[wg.x] = vec2<u32>(bitcast<u32>(bv[0]), bi[0]); }
}`;
const ARGMAX2 = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> PART: array<vec2<u32>>;
@group(0) @binding(2) var<storage, read_write> ST: array<u32>;
@group(0) @binding(3) var<storage, read_write> OUT: array<u32>;
var<workgroup> bv: array<f32, 256>;
var<workgroup> bi: array<u32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) li: u32) {
  let n = p.a.y;
  var m = -3.0e38; var mi = 0xffffffffu;
  for (var i = li; i < n; i += 256u) {
    let pr = PART[i];
    let x = bitcast<f32>(pr.x); let xi = pr.y;
    if (x > m || (x == m && xi < mi)) { m = x; mi = xi; }
  }
  bv[li] = m; bi[li] = mi;
  workgroupBarrier();
  for (var s = 128u; s > 0u; s >>= 1u) {
    if (li < s) {
      let x = bv[li + s]; let xi = bi[li + s];
      if (x > bv[li] || (x == bv[li] && xi < bi[li])) { bv[li] = x; bi[li] = xi; }
    }
    workgroupBarrier();
  }
  if (li == 0u) {
    let k = ST[2];
    if (k < p.a.z) { OUT[k] = bi[0]; }
    ST[1] = bi[0]; ST[2] = k + 1u; ST[0] = ST[0] + 1u;
  }
}`;

// Row norm, one workgroup per row. a = (D, rows, flags, 0) flags: 1 LayerNorm (else RMS), 2 bias, 4 GELU (erf)
// after. b = (x row offset, y row offset)  f.x = eps
const NORM = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> G: array<f32>;
@group(0) @binding(2) var<storage, read> Bb: array<f32>;
@group(0) @binding(3) var<storage, read> X: array<f32>;
@group(0) @binding(4) var<storage, read_write> Y: array<f32>;
var<workgroup> red: array<f32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let D = p.a.x; let fl = p.a.z;
  let row = min(wg.x + wg.y * 65535u, p.a.y - 1u);
  let xo = (p.b.x + row) * D; let yo = (p.b.y + row) * D;
  var mean = 0.0;
  if ((fl & 1u) != 0u) {
    var s = 0.0;
    for (var k = li; k < D; k += 256u) { s += X[xo + k]; }
    red[li] = s;
    workgroupBarrier();
    for (var st = 128u; st > 0u; st >>= 1u) { if (li < st) { red[li] += red[li + st]; } workgroupBarrier(); }
    mean = red[0] / f32(D);
    workgroupBarrier();
  }
  var v = 0.0;
  for (var k = li; k < D; k += 256u) { let e = X[xo + k] - mean; v += e * e; }
  red[li] = v;
  workgroupBarrier();
  for (var st = 128u; st > 0u; st >>= 1u) { if (li < st) { red[li] += red[li + st]; } workgroupBarrier(); }
  let r = inverseSqrt(red[0] / f32(D) + p.f.x);
  for (var k = li; k < D; k += 256u) {
    var y = (X[xo + k] - mean) * r * G[k];
    if ((fl & 2u) != 0u) { y += Bb[k]; }
    if ((fl & 4u) != 0u) { y = gelu_erf(y); }
    Y[yo + k] = y;
  }
}`;

// Flash attention for many queries, head dim 64. One workgroup of 64 threads per (64 queries, query head); keys
// in blocks of 16 through workgroup memory, online softmax.
// a = (Tq, q stride in floats, q column offset, kv group)  b = (k col offset, v col offset, kv stride, 0)
// c = (pos0, tile length or 0 for causal, 0, 0)  f.x = score scale
// kv "f32": K and V are columns of the fused f32 qkv buffer (vision); "f16": the fp16 cache, stride in words.
const attnWGSL = (kv) => HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> Q: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> KB: array<${kv === "f32" ? "vec4<f32>" : "u32"}>;
@group(0) @binding(3) var<storage, read> VB: array<${kv === "f32" ? "vec4<f32>" : "u32"}>;
@group(0) @binding(4) var<storage, read_write> O: array<vec4<f32>>;
var<workgroup> Ks: array<vec4<f32>, 256>;
var<workgroup> Vs: array<vec4<f32>, 256>;
fn loadK(key: u32, h: u32, e: u32) -> vec4<f32> {
  ${kv === "f32" ? "return KB[(key * p.b.z + p.b.x) / 4u + h * 16u + e];"
    : "let w = key * p.b.z + h * 32u + e * 2u; return vec4<f32>(unpack2x16float(KB[w]), unpack2x16float(KB[w + 1u]));"}
}
fn loadV(key: u32, h: u32, e: u32) -> vec4<f32> {
  ${kv === "f32" ? "return VB[(key * p.b.z + p.b.y) / 4u + h * 16u + e];"
    : "let w = key * p.b.z + h * 32u + e * 2u; return vec4<f32>(unpack2x16float(VB[w]), unpack2x16float(VB[w + 1u]));"}
}
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let Tq = p.a.x; let h = wg.y; let kvh = h / p.a.w;
  let i = wg.x * 64u + li;
  let ic = min(i, Tq - 1u);
  var kStart = 0u; var kEnd = 0u; var qpos = 0xffffffffu;
  if (p.c.y != 0u) {
    kStart = (wg.x * 64u) / p.c.y * p.c.y; kEnd = kStart + p.c.y;
  } else {
    qpos = p.c.x + ic; kEnd = p.c.x + min(wg.x * 64u + 63u, Tq - 1u) + 1u;
  }
  let qo = (ic * p.a.y + p.a.z) / 4u + h * 16u;
  var q: array<vec4<f32>, 16>;
  for (var e = 0u; e < 16u; e++) { q[e] = Q[qo + e] * p.f.x; }
  var acc: array<vec4<f32>, 16>;
  for (var e = 0u; e < 16u; e++) { acc[e] = vec4<f32>(0.0); }
  var m = -1.0e30; var l = 0.0;
  for (var kb = kStart; kb < kEnd; kb += 16u) {
    for (var r = 0u; r < 4u; r++) {
      let idx = li + 64u * r;
      let key = kb + idx / 16u;
      let e = idx % 16u;
      if (key < kEnd) { Ks[idx] = loadK(key, kvh, e); Vs[idx] = loadV(key, kvh, e); }
      else { Ks[idx] = vec4<f32>(0.0); Vs[idx] = vec4<f32>(0.0); }
    }
    workgroupBarrier();
    var s: array<f32, 16>;
    var bm = -1.0e30;
    for (var j = 0u; j < 16u; j++) {
      let key = kb + j;
      var sc = 0.0;
      for (var e = 0u; e < 16u; e++) { sc += dot(q[e], Ks[j * 16u + e]); }
      if (key >= kEnd || key > qpos) { sc = -1.0e30; }
      s[j] = sc; bm = max(bm, sc);
    }
    let mn = max(m, bm);
    let corr = exp(m - mn);
    l *= corr;
    for (var e = 0u; e < 16u; e++) { acc[e] *= corr; }
    for (var j = 0u; j < 16u; j++) {
      let pj = select(0.0, exp(s[j] - mn), s[j] > -1.0e29);
      l += pj;
      for (var e = 0u; e < 16u; e++) { acc[e] += pj * Vs[j * 16u + e]; }
    }
    m = mn;
    workgroupBarrier();
  }
  if (i < Tq) {
    let oo = (i * p.c.z + h) * 16u;
    let inv = 1.0 / l;
    for (var e = 0u; e < 16u; e++) { O[oo + e] = acc[e] * inv; }
  }
}`;

// Decode attention, one query over the fp16 cache, split over chunks of 256 keys, then combined.
// a = (heads, kv group, kv stride words, max chunks)  f.x = scale. Keys 0..ST[0].
const DATTN1 = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> ST: array<u32>;
@group(0) @binding(2) var<storage, read> Q: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> KB: array<u32>;
@group(0) @binding(4) var<storage, read> VB: array<u32>;
@group(0) @binding(5) var<storage, read_write> PML: array<vec2<f32>>;
@group(0) @binding(6) var<storage, read_write> PA: array<f32>;
var<workgroup> sc: array<f32, 256>;
var<workgroup> red: array<f32, 64>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let c = wg.x; let h = wg.y; let kvh = h / p.a.y; let ks = p.a.z;
  let nk = ST[0] + 1u;
  var mx = -1.0e30;
  for (var r = 0u; r < 4u; r++) {
    let key = c * 256u + li + 64u * r;
    var s = -1.0e30;
    if (key < nk) {
      var a = 0.0;
      let w = key * ks + kvh * 32u;
      for (var e = 0u; e < 16u; e++) {
        a += dot(Q[h * 16u + e], vec4<f32>(unpack2x16float(KB[w + e * 2u]), unpack2x16float(KB[w + e * 2u + 1u])));
      }
      s = a * p.f.x;
    }
    sc[li + 64u * r] = s;
    mx = max(mx, s);
  }
  red[li] = mx;
  workgroupBarrier();
  for (var st = 32u; st > 0u; st >>= 1u) { if (li < st) { red[li] = max(red[li], red[li + st]); } workgroupBarrier(); }
  let m = red[0];
  workgroupBarrier();
  var sum = 0.0;
  for (var r = 0u; r < 4u; r++) {
    let j = li + 64u * r;
    let pj = select(0.0, exp(sc[j] - m), sc[j] > -1.0e29);
    sc[j] = pj; sum += pj;
  }
  red[li] = sum;
  workgroupBarrier();
  for (var st = 32u; st > 0u; st >>= 1u) { if (li < st) { red[li] += red[li + st]; } workgroupBarrier(); }
  let l = red[0];
  var acc = 0.0;
  let half = li % 2u;
  for (var j = 0u; j < 256u; j++) {
    let key = c * 256u + j;
    if (key < nk) { acc += sc[j] * unpack2x16float(VB[key * ks + kvh * 32u + li / 2u])[half]; }
  }
  let slot = h * p.a.w + c;
  if (li == 0u) { PML[slot] = vec2<f32>(m, l); }
  PA[slot * 64u + li] = acc;
}`;
const DATTN2 = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> ST: array<u32>;
@group(0) @binding(2) var<storage, read> PML: array<vec2<f32>>;
@group(0) @binding(3) var<storage, read> PA: array<f32>;
@group(0) @binding(4) var<storage, read_write> O: array<f32>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let h = wg.x; let nc = ST[0] / 256u + 1u; let base = h * p.a.w;
  var M = -1.0e30;
  for (var c = 0u; c < nc; c++) { M = max(M, PML[base + c].x); }
  var L = 0.0; var A = 0.0;
  for (var c = 0u; c < nc; c++) {
    let ml = PML[base + c];
    let w = exp(ml.x - M);
    L += ml.y * w; A += PA[(base + c) * 64u + li] * w;
  }
  O[h * 64u + li] = A / L;
}`;

// RoPE on q in place and on k, then k and v into the fp16 cache. Row t of the fused qkv buffer
// [T, (Hq + 2 Hkv) * 64] sits at position pos0 + t, or ST[0] when b.y = 1.
// a = (T, Hq, Hkv, 0)  b = (pos0, use ST, cache stride words, 0)
const ROPEKV = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> QKV: array<f32>;
@group(0) @binding(2) var<storage, read_write> KC: array<u32>;
@group(0) @binding(3) var<storage, read_write> VC: array<u32>;
@group(0) @binding(4) var<storage, read> CS: array<f32>;
@group(0) @binding(5) var<storage, read> ST: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let Hq = p.a.y; let Hkv = p.a.z;
  let per = (Hq + 2u * Hkv) * 32u;
  let i = gid.x + gid.y * 65535u * 64u;
  if (i >= p.a.x * per) { return; }
  let t = i / per; let u = i % per;
  var pos = p.b.x + t;
  if (p.b.y != 0u) { pos = ST[0]; }
  let stride = (Hq + 2u * Hkv) * 64u;
  let ro = t * stride;
  let cso = pos * 64u;
  if (u < Hq * 32u) {
    let h = u / 32u; let d = u % 32u;
    let a = ro + h * 64u + d;
    let x0 = QKV[a]; let x1 = QKV[a + 32u];
    let c = CS[cso + d]; let s = CS[cso + 32u + d];
    QKV[a] = x0 * c - x1 * s;
    QKV[a + 32u] = x1 * c + x0 * s;
    return;
  }
  let w = u - Hq * 32u;
  if (w < Hkv * 32u) {
    let h = w / 32u; let j = (w % 32u) * 2u;
    let kb = ro + Hq * 64u + h * 64u;
    var o: array<f32, 2>;
    for (var z = 0u; z < 2u; z++) {
      let d = j + z;
      if (d < 32u) { o[z] = QKV[kb + d] * CS[cso + d] - QKV[kb + d + 32u] * CS[cso + 32u + d]; }
      else { o[z] = QKV[kb + d] * CS[cso + d - 32u] + QKV[kb + d - 32u] * CS[cso + d]; }
    }
    KC[pos * p.b.z + h * 32u + j / 2u] = pack2x16float(vec2<f32>(o[0], o[1]));
    return;
  }
  let v = w - Hkv * 32u;
  let h = v / 32u; let j = (v % 32u) * 2u;
  let vb = ro + (Hq + Hkv) * 64u + h * 64u;
  VC[pos * p.b.z + h * 32u + j / 2u] = pack2x16float(vec2<f32>(QKV[vb + j], QKV[vb + j + 1u]));
}`;

// Decoder input rows: Y[t] = alpha * (image feature row, or token table row). MAP[t] = id, or 0x80000000 | image row.
// a = (T, H, map offset, use ST)  f.x = alpha. Table formats: t4 (codes, fp16 scale per 32), i8 (codes, f32 row
// scale), bf16.
const embedWGSL = (fmt) => HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> MAP: array<u32>;
@group(0) @binding(2) var<storage, read> IMG: array<f32>;
@group(0) @binding(3) var<storage, read> TB: array<u32>;
@group(0) @binding(4) var<storage, read> TS: array<${fmt === "i8" ? "f32" : "u32"}>;
@group(0) @binding(5) var<storage, read> ST: array<u32>;
@group(0) @binding(6) var<storage, read_write> Y: array<f32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let H = p.a.y;
  let i = gid.x + gid.y * 65535u * 256u;
  if (i >= p.a.x * H) { return; }
  let t = i / H; let h = i % H;
  var id = 0u;
  if (p.a.w != 0u) { id = ST[1]; } else { id = MAP[p.a.z + t]; }
  var v = 0.0;
  if ((id & 0x80000000u) != 0u) {
    v = IMG[(id & 0x7fffffffu) * H + h];
  } else {
    ${fmt === "t4" ? `let w = TB[id * (H / 8u) + h / 8u];
    let code = (w >> (4u * (h % 8u))) & 15u;
    let si = id * (H / 32u) + h / 32u;
    v = (f32(code) - 8.0) * unpack2x16float(TS[si / 2u])[si % 2u];`
    : fmt === "i8" ? `v = i8x4(TB[(id * H + h) / 4u])[h % 4u] * TS[id];`
    : `v = bf2(TB[(id * H + h) / 2u])[h % 2u]; _ = TS[0];`}
  }
  Y[t * H + h] = v * p.f.x;
}`;

// Y[t] += DS[image row] at image positions. a = (T, H, map offset)
const DSADD = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> MAP: array<u32>;
@group(0) @binding(2) var<storage, read> DS: array<f32>;
@group(0) @binding(3) var<storage, read_write> Y: array<f32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let H = p.a.y;
  let i = gid.x + gid.y * 65535u * 256u;
  if (i >= p.a.x * H) { return; }
  let t = i / H; let h = i % H;
  let id = MAP[p.a.z + t];
  if ((id & 0x80000000u) != 0u) { Y[i] = Y[i] + DS[(id & 0x7fffffffu) * H + h]; }
}`;

// Pixel shuffle of each tile's [side * side, E] tokens by factor s. a = (tiles, s, E, side)
const SHUFFLE = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> X: array<f32>;
@group(0) @binding(2) var<storage, read_write> Y: array<f32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let s = p.a.y; let E = p.a.z; let side = p.a.w;
  let per = side * side * E;
  let o = gid.x + gid.y * 65535u * 256u;
  if (o >= p.a.x * per) { return; }
  let tile = o / per; let rem = o % per;
  let F = E * s * s; let os = side / s;
  let orow = rem / F; let f = rem % F;
  let R = orow / os; let C = orow % os;
  let a = f / (E * s); let b = (f / E) % s; let e = f % E;
  Y[o] = X[(tile * side * side + (R * s + a) * side + C * s + b) * E + e];
}`;

// Y[t, e] += TB[(t % period) * D + e]. a = (T, D, period)
const ADDROWS = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> TB: array<f32>;
@group(0) @binding(2) var<storage, read_write> Y: array<f32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let D = p.a.y;
  let i = gid.x + gid.y * 65535u * 256u;
  if (i >= p.a.x * D) { return; }
  let t = i / D; let e = i % D;
  Y[i] = Y[i] + TB[(t % p.a.z) * D + e];
}`;

// Y[off + i] = X[i]. a = (count, y offset)
const COPY = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> X: array<f32>;
@group(0) @binding(2) var<storage, read_write> Y: array<f32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x + gid.y * 65535u * 256u;
  if (i >= p.a.x) { return; }
  Y[p.a.y + i] = X[i];
}`;

// H[t, n] = silu(GU[t, n]) * GU[t, N + n]. a = (T, N)
const SILUMUL = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> GU: array<f32>;
@group(0) @binding(2) var<storage, read_write> Y: array<f32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let N = p.a.y;
  let i = gid.x + gid.y * 65535u * 256u;
  if (i >= p.a.x * N) { return; }
  let t = i / N; let n = i % N;
  Y[i] = silu(GU[t * 2u * N + n]) * GU[t * 2u * N + N + n];
}`;

// Density router pooling: per tile, softmax over its L patches of (x . w + b), then the weighted mean of x.
// a = (D, L, out tile offset)  f.x = bias
const RPOOL = HEAD + /* wgsl */ `
@group(0) @binding(1) var<storage, read> WA: array<f32>;
@group(0) @binding(2) var<storage, read> X: array<f32>;
@group(0) @binding(3) var<storage, read_write> OUT: array<f32>;
var<workgroup> sc: array<f32, 1024>;
var<workgroup> red: array<f32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let D = p.a.x; let L = p.a.y; let tile = wg.x;
  var mx = -1.0e30;
  for (var j = li; j < L; j += 256u) {
    var a = 0.0;
    let xo = (tile * L + j) * D;
    for (var e = 0u; e < D; e++) { a += X[xo + e] * WA[e]; }
    sc[j] = a + p.f.x; mx = max(mx, sc[j]);
  }
  red[li] = mx;
  workgroupBarrier();
  for (var st = 128u; st > 0u; st >>= 1u) { if (li < st) { red[li] = max(red[li], red[li + st]); } workgroupBarrier(); }
  let m = red[0];
  workgroupBarrier();
  var sum = 0.0;
  for (var j = li; j < L; j += 256u) { sc[j] = exp(sc[j] - m); sum += sc[j]; }
  red[li] = sum;
  workgroupBarrier();
  for (var st = 128u; st > 0u; st >>= 1u) { if (li < st) { red[li] += red[li + st]; } workgroupBarrier(); }
  let z = red[0];
  for (var e = li; e < D; e += 256u) {
    var a = 0.0;
    for (var j = 0u; j < L; j++) { a += sc[j] * X[(tile * L + j) * D + e]; }
    OUT[(p.a.z + tile) * D + e] = a / z;
  }
}`;

const FIXED = { head4: HEAD4, argmax1: ARGMAX1, argmax2: ARGMAX2, norm: NORM, dattn1: DATTN1, dattn2: DATTN2, ropekv: ROPEKV,
  dsadd: DSADD, shuffle: SHUFFLE, addrows: ADDROWS, copy: COPY, silumul: SILUMUL, rpool: RPOOL };

// --- host helpers ------------------------------------------------------------------------------------
function halfToFloat(u16) {
  const out = new Float32Array(u16.length);
  for (let i = 0; i < u16.length; i++) {
    const h = u16[i], s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
    out[i] = e === 0 ? s * f * 5.960464477539063e-8 : e === 31 ? (f ? NaN : s * Infinity) : s * (1 + f / 1024) * 2 ** (e - 15);
  }
  return out;
}
function bf16ToFloat(u16) {
  const u32 = new Uint32Array(u16.length);
  for (let i = 0; i < u16.length; i++) u32[i] = u16[i] << 16;
  return new Float32Array(u32.buffer);
}

// 2D sin-cos table of a g x g grid, dim D, laid out [sin_w | cos_w | sin_h | cos_h] (the checkpoint's roll).
function pos2d(g, D) {
  const q = D / 4, out = new Float32Array(g * g * D);
  const om = Float64Array.from({ length: q }, (_, i) => 1 / 10000 ** (i / q));
  for (let r = 0; r < g; r++) for (let c = 0; c < g; c++) {
    const o = (r * g + c) * D;
    for (let i = 0; i < q; i++) {
      const eh = r * om[i], ew = c * om[i];
      out[o + i] = Math.sin(ew); out[o + q + i] = Math.cos(ew);
      out[o + 2 * q + i] = Math.sin(eh); out[o + 3 * q + i] = Math.cos(eh);
    }
  }
  return out;
}

// RoPE cos | sin rows for positions 0..n-1, in float32 as transformers computes them.
function ropeTable(n, theta, dim = 64) {
  const half = dim / 2, inv = new Float32Array(half);
  for (let i = 0; i < half; i++) inv[i] = Math.fround(1 / Math.fround(Math.pow(theta, Math.fround((2 * i) / dim))));
  const out = new Float32Array(n * dim);
  for (let p = 0; p < n; p++) for (let i = 0; i < half; i++) {
    const a = Math.fround(p * inv[i]);
    out[p * dim + i] = Math.cos(a); out[p * dim + half + i] = Math.sin(a);
  }
  return out;
}

const gelu = (x) => 0.5 * x * (1 + erf(x / Math.SQRT2));
function erf(x) {   // Abramowitz-Stegun 7.1.26 is too coarse for the router's threshold; use a series/continued fraction
  const t = 1 / (1 + 0.5 * Math.abs(x));
  const y = 1 - t * Math.exp(-x * x - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 +
    t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? y : -y;
}

const U = () => GPUBufferUsage;

export class Docling {
  // base: the pack directory URL (manifest.json, vocab.json, weight shards). opts.onProgress(loaded, total);
  // opts.cache: a Cache Storage name to keep the shards in (default "docling-v2-pack"; false to skip).
  // Each shard holds whole tensors (run/shard.py), which go to the GPU as soon as the shard arrives.
  static async load(device, base, opts = {}) {
    const manifest = await (await fetch(base + "manifest.json", { cache: "no-cache" })).json();
    if (manifest.format !== "docling-v2-pack/1") throw new Error("not a docling-v2-pack/1 manifest");
    const vocabP = opts.vocabData ? Promise.resolve(opts.vocabData) : fetch(opts.vocab || base + "vocab.json").then((r) => r.json());
    const m = new Docling(device, manifest, null, opts);
    const shards = manifest.shards || [{ file: "weights.bin", offset: 0, bytes: manifest.bytes }];
    const total = shards.reduce((n, s) => n + s.bytes, 0);
    let cache = null;
    if (opts.cache !== false && typeof caches !== "undefined") { try { cache = await caches.open(opts.cache || "docling-v2-pack"); } catch (e) { cache = null; } }
    const counts = new Map();
    const report = () => { if (opts.onProgress) opts.onProgress([...counts.values()].reduce((a, b) => a + b, 0), total); };
    const fetchShard = async (s) => {
      const url = new URL(base + s.file, location.href).href;
      let res = null;
      if (cache) { try { res = await cache.match(url); } catch (e) { res = null; } }
      const hit = !!res;
      if (!res) {
        res = await fetch(url);
        if (!res.ok) throw new Error(s.file + ": HTTP " + res.status);
        if (cache) { try { await cache.put(url, res.clone()); } catch (e) { /* quota: keep going uncached */ } }
      }
      const buf = new Uint8Array(s.bytes);
      let at = 0, gz = null;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (at + value.length > s.bytes || gz) { (gz || (gz = [])).push(value); continue; }   // a host that sent the gzip bytes undecoded
        buf.set(value, at); at += value.length;
        counts.set(s.file, at); report();
      }
      let bytes = buf;
      if (gz || (at !== s.bytes && buf[0] === 0x1f && buf[1] === 0x8b)) {
        const raw = new Blob([buf.subarray(0, at), ...(gz || [])]);
        bytes = new Uint8Array(await new Response(raw.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
      }
      if (bytes.length !== s.bytes) throw new Error(`${s.file}: ${bytes.length} bytes, expected ${s.bytes}${hit ? " (cached)" : ""}`);
      counts.set(s.file, s.bytes); report();
      m._ingest(bytes, s.offset);
    };
    let next = 0;
    const par = Math.min(opts.parallel ?? 3, shards.length);
    await Promise.all(Array.from({ length: par }, async () => { while (next < shards.length) await fetchShard(shards[next++]); }));
    m.vocab = await vocabP;
    m._build();
    return m;
  }

  constructor(device, manifest, vocab, opts = {}) {
    this.dev = device;
    this.m = manifest;
    this.vocab = vocab;
    this.opts = opts;
    this.cfg = manifest.config;
    this.pipes = {};
    this.owned = [];
    this.gpu = new Map();   // tensor offset -> GPU buffer
    this.cpu = new Map();   // tensor offset -> bytes, for small float32 tensors
    this.tensors = [];
    const walk = (o) => {
      if (Array.isArray(o)) o.forEach(walk);
      else if (o && typeof o === "object") { if ("offset" in o && "length" in o) this.tensors.push(o); else Object.values(o).forEach(walk); }
    };
    walk({ v: manifest.vision, c: manifest.connector, r: manifest.router, d: manifest.decoder });
  }

  // Upload every tensor inside bytes (which start at byte offset base of the weight file).
  _ingest(bytes, base) {
    for (const t of this.tensors) {
      if (t.offset < base || t.offset + t.length > base + bytes.length) continue;
      const v = bytes.subarray(t.offset - base, t.offset - base + t.length);
      this.gpu.set(t.offset, this._own(this._data(v, "w" + t.offset)));
      if (t.dtype === "float32" && t.length <= 1 << 20) this.cpu.set(t.offset, v.slice());
    }
  }

  // --- buffers and pipelines ---
  _buf(bytes, label) {
    const b = this.dev.createBuffer({ label, size: Math.max(16, Math.ceil(bytes / 4) * 4), usage: U().STORAGE | U().COPY_SRC | U().COPY_DST });
    return b;
  }
  _own(b) { this.owned.push(b); return b; }
  _data(view, label) {
    const u8 = view instanceof Uint8Array ? view : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const b = this.dev.createBuffer({ label, size: Math.max(16, Math.ceil(u8.byteLength / 4) * 4), usage: U().STORAGE | U().COPY_DST, mappedAtCreation: true });
    new Uint8Array(b.getMappedRange()).set(u8);
    b.unmap();
    return b;
  }
  _pipe(name, make) {
    if (!this.pipes[name]) {
      const code = make ? make() : FIXED[name];
      const module = this.dev.createShaderModule({ code, label: name });
      this.pipes[name] = this.dev.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" }, label: name });
    }
    return this.pipes[name];
  }

  // A recorded dispatch: { pipe, group, x, y }. params = { a, b, c, f }.
  _step(name, make, params, bufs, x, y = 1, list = this.list) {
    const pipe = this._pipe(name, make);
    const u = new ArrayBuffer(64), u32 = new Uint32Array(u), f32 = new Float32Array(u);
    u32.set(params.a || [], 0); u32.set(params.b || [], 4); u32.set(params.c || [], 8); f32.set(params.f || [], 12);
    const ub = this.dev.createBuffer({ size: 64, usage: U().UNIFORM, mappedAtCreation: true });
    new Uint8Array(ub.getMappedRange()).set(new Uint8Array(u));
    ub.unmap();
    (list.uniforms || (list.uniforms = [])).push(ub);
    const entries = [{ binding: 0, resource: { buffer: ub } }, ...bufs.map((b, i) => ({ binding: i + 1, resource: { buffer: b } }))];
    const st = { pipe, group: this.dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }), x, y };
    list.push(st);
    return st;
  }
  _grid(threads, wg) {
    const g = Math.ceil(threads / wg);
    return g <= 65535 ? [g, 1] : [65535, Math.ceil(g / 65535)];
  }
  _run(list, enc) {
    const pass = enc.beginComputePass();
    for (const s of list) { pass.setPipeline(s.pipe); pass.setBindGroup(0, s.group); pass.dispatchWorkgroups(s.x, s.y); }
    pass.end();
  }
  _free(list) { for (const u of list.uniforms || []) u.destroy(); list.length = 0; list.uniforms = []; }
  async _submit(list) {
    const enc = this.dev.createCommandEncoder();
    this._run(list, enc);
    this.dev.queue.submit([enc.finish()]);
    await this.dev.queue.onSubmittedWorkDone();
    this._free(list);
  }

  _build() {
    const m = this.m;
    const get = (r) => { const b = this.gpu.get(r.offset); if (!b) throw new Error("tensor at " + r.offset + " was not loaded"); return b; };
    const f32 = (r) => { const c = this.cpu.get(r.offset); if (!c) throw new Error("no host copy of tensor at " + r.offset); return new Float32Array(c.buffer, c.byteOffset, c.length / 4); };
    const vec = (r) => { if (r.dtype !== "float32") throw new Error("vector tensors are float32"); return get(r); };
    this.zero = this._own(this._buf(16, "zero"));
    const mat = (r) => ({ fmt: r.fmt, N: r.N, K: r.K, W: get(r.w), S: r.s ? get(r.s) : this.zero, B: r.b ? vec(r.b) : null });
    const ln = (r, label) => ({ G: vec(r.w, label + ".w"), B: r.b ? vec(r.b, label + ".b") : null });
    const v = m.vision;
    this.vis = { patch: mat(v.patch, "patch"), pos: vec(v.pos, "vpos"), post: ln(v.post, "post"),
      layers: v.layers.map((L, i) => ({ ln1: ln(L.ln1, `v${i}.ln1`), ln2: ln(L.ln2, `v${i}.ln2`), qkv: mat(L.qkv, `v${i}.qkv`),
        o: mat(L.o, `v${i}.o`), fc1: mat(L.fc1, `v${i}.fc1`), fc2: mat(L.fc2, `v${i}.fc2`) })) };
    const c = m.connector;
    const path = (P, s) => ({ s, proj: mat(P.proj, "proj" + s), mergers: P.mergers.map((M, j) => ({ ln: ln(M.ln, `m${s}${j}.ln`),
      l1: mat(M.l1, `m${s}${j}.l1`), l2: mat(M.l2, `m${s}${j}.l2`) })) });
    const side = this.cfg.vision_config.image_size / this.cfg.vision_config.patch_size, D = this.cfg.text_config.hidden_size;
    this.con = { ln_in: ln(c.ln_in, "ln_in"), ln_mid: ln(c.ln_mid, "ln_mid"), ln_out: ln(c.ln_out, "ln_out"), fc2: mat(c.fc2, "cfc2"),
      coarse: path(c.coarse, 4), fine: path(c.fine, 2) };
    this.con.coarse.pos = this._own(this._data(pos2d(side / 4, D), "pos2d4"));
    this.con.fine.pos = this._own(this._data(pos2d(side / 2, D), "pos2d2"));
    const R = m.router;
    this.router = Object.fromEntries(Object.entries(R).map(([k, r]) => [k, Array.from(f32(r))]));
    this.routerAtt = this._own(this._data(new Float32Array(this.router["att.weight"]), "ratt"));
    const d = m.decoder;
    this.dec = { norm: vec(d.norm, "dnorm"), layers: d.layers.map((L, i) => ({ ln1: vec(L.ln1, `d${i}.ln1`), ln2: vec(L.ln2, `d${i}.ln2`),
      qkv: mat(L.qkv, `d${i}.qkv`), o: mat(L.o, `d${i}.o`), gu: mat(L.gu, `d${i}.gu`), down: mat(L.down, `d${i}.down`) })) };
    const t = d.table;
    this.table = { fmt: t.fmt, V: t.V, H: t.H,
      TB: get(t.fmt === "t4" ? t.codes : t.w), TS: t.fmt === "t4" ? get(t.scales) : t.fmt === "i8" ? get(t.s) : this.zero };
    this.bytes = this.tensors.reduce((n, x) => n + x.length, 0);
    this.cpu.clear();
  }

  // --- recording helpers ---
  _mm(w, X, Y, T, { xrow = 0, yrow = 0, act = 0, acc = false, alpha = 1, list } = {}) {
    const bias = !!w.B;
    this._step(`mm_${w.fmt}_${+bias}${act}${+acc}`, () => mmWGSL(w.fmt, bias, act, acc), { a: [T, w.K, w.N], b: [xrow, yrow], f: [alpha] },
      [w.W, w.S, w.B || this.zero, X, Y], w.N / MMW, Math.ceil(T / MMW), list);
  }
  _mv(w, X, Y, { acc = false, alpha = 1, glu = false, list } = {}) {
    const bias = !!w.B, N = glu ? w.N / 2 : w.N, [x, y] = this._grid(N, 8);
    this._step(`mv_${w.fmt}_${+bias}${+acc}${+glu}`, () => mvWGSL(w.fmt, bias, acc, glu), { a: [N, w.K], f: [alpha] },
      [w.W, w.S, w.B || this.zero, X, Y], x, y, list);
  }
  _norm(n, X, Y, rows, D, eps, { ln = true, gelu = false, xrow = 0, yrow = 0, list } = {}) {
    const fl = (ln ? 1 : 0) | (n.B ? 2 : 0) | (gelu ? 4 : 0);
    const [x, y] = this._grid(rows, 1);
    this._step("norm", null, { a: [D, rows, fl], b: [xrow, yrow], f: [eps] }, [n.G, n.B || this.zero, X, Y], x, y, list);
  }
  _elem(name, threads, params, bufs, list, make = null) {
    const [x, y] = this._grid(threads, name === "ropekv" ? 64 : 256);
    this._step(name, make, params, bufs, x, y, list);
  }

  // --- vision ---
  // pre: preprocess.js result. opts.route "auto" | "coarse" | "fine"; opts.batch tiles per encoder pass (2).
  // Returns { prob, fine, tiles, ms }; the image features for the chosen route stay on the GPU for generate().
  async vision(pre, opts = {}) {
    const t0 = performance.now();
    this._dropPage();
    const vc = this.cfg.vision_config, E = vc.hidden_size, side = vc.image_size / vc.patch_size, L = side * side, D = this.cfg.text_config.hidden_size;
    const ntiles = pre.tiles, B = Math.min(opts.batch ?? 2, ntiles), TB = B * L;
    const route = opts.route || "auto";
    const paths = route === "coarse" ? ["coarse"] : route === "fine" ? ["fine"] : ["coarse", "fine"];
    const tmp = [];
    const T = (n, label) => { const b = this._buf(n * 4, label); tmp.push(b); return b; };
    const b = { px: T(TB * E, "px"), x: T(TB * E, "x"), xn: T(TB * E, "xn"), qkv: T(TB * 3 * E, "qkv"), att: T(TB * E, "att"),
      h: T(TB * vc.intermediate_size, "h"), last: T(TB * E, "last"), sh: T(TB * E, "sh"), sh2: T(TB * E, "sh2"),
      taps: vc.deepstack_visual_indexes.map((_, i) => T(TB * E, "tap" + i)), ca: T(B * 256 * D, "ca"), cb: T(B * 256 * D, "cb") };
    const pool = this._own(this._buf(ntiles * E * 4, "pool"));
    const page = this.page = { ntiles, pool, feats: {}, owned: [pool] };
    for (const name of paths) {
      const per = L / this.con[name].s ** 2;
      const f = { per, img: this._buf(ntiles * per * D * 4, "img" + name), ds: [0, 1, 2].map((j) => this._buf(ntiles * per * D * 4, `ds${name}${j}`)) };
      page.owned.push(f.img, ...f.ds);
      page.feats[name] = f;
    }
    const list = this.list = [];
    for (let t0b = 0; t0b < ntiles; t0b += B) {
      const nb = Math.min(B, ntiles - t0b), Tn = nb * L;
      const px = new Float32Array(Tn * E);
      for (let i = 0; i < nb; i++) px.set(pre.patches(t0b + i), i * L * E);
      this.dev.queue.writeBuffer(b.px, 0, px);
      this._mm(this.vis.patch, b.px, b.x, Tn);
      this._elem("addrows", Tn * E, { a: [Tn, E, L] }, [this.vis.pos, b.x]);
      this.vis.layers.forEach((Ly, li) => {
        this._norm(Ly.ln1, b.x, b.xn, Tn, E, vc.layer_norm_eps);
        this._mm(Ly.qkv, b.xn, b.qkv, Tn);
        this._step("attn_f32", () => attnWGSL("f32"), { a: [Tn, 3 * E, 0, 1], b: [E, 2 * E, 3 * E], c: [0, L, vc.num_attention_heads], f: [(E / vc.num_attention_heads) ** -0.5] },
          [b.qkv, b.qkv, b.qkv, b.att], Tn / 64, vc.num_attention_heads);
        this._mm(Ly.o, b.att, b.x, Tn, { acc: true });
        this._norm(Ly.ln2, b.x, b.xn, Tn, E, vc.layer_norm_eps);
        this._mm(Ly.fc1, b.xn, b.h, Tn, { act: 1 });
        this._mm(Ly.fc2, b.h, b.x, Tn, { acc: true });
        const k = vc.deepstack_visual_indexes.indexOf(li);
        if (k >= 0) this._elem("copy", Tn * E, { a: [Tn * E, 0] }, [b.x, b.taps[k]]);
      });
      this._norm(this.vis.post, b.x, b.last, Tn, E, vc.layer_norm_eps);
      this._step("rpool", null, { a: [E, L, t0b], f: [this.router["att.bias"][0]] }, [this.routerAtt, b.last, pool], nb);
      for (const name of paths) {
        const P = this.con[name], s = P.s, per = L / (s * s), rows = nb * per, F = E * s * s, f = page.feats[name];
        this._norm(this.con.ln_in, b.last, b.xn, Tn, E, 1e-5);
        this._elem("shuffle", Tn * E, { a: [nb, s, E, side] }, [b.xn, b.sh]);
        this._mm(P.proj, b.sh, b.ca, rows);
        this._elem("addrows", rows * D, { a: [rows, D, per] }, [P.pos, b.ca]);
        this._norm(this.con.ln_mid, b.ca, b.cb, rows, D, 1e-5, { gelu: true });
        this._mm(this.con.fc2, b.cb, b.ca, rows);
        this._norm(this.con.ln_out, b.ca, f.img, rows, D, 1e-5, { yrow: t0b * per });
        P.mergers.forEach((M, j) => {
          this._elem("shuffle", Tn * E, { a: [nb, s, E, side] }, [b.taps[j], b.sh]);
          this._norm(M.ln, b.sh, b.sh2, rows, F, 1e-5);
          this._mm(M.l1, b.sh2, b.ca, rows, { act: 2 });
          this._mm(M.l2, b.ca, f.ds[j], rows, { yrow: t0b * per });
        });
      }
      await this._submit(list);
      if (opts.onProgress) opts.onProgress(t0b + nb, ntiles);
      if (opts.signal?.aborted) break;
    }
    if (opts.keep) this.visBufs = b;   // parity checks read the last batch's activations
    else for (const x of tmp) x.destroy();
    // router: mean of the tiles' pooled features -> LayerNorm -> fc1 -> GELU -> fc2
    const pooled = await this._read(pool, ntiles * E);
    const mean = new Float64Array(E);
    for (let t = 0; t < ntiles; t++) for (let e = 0; e < E; e++) mean[e] += pooled[t * E + e] / ntiles;
    const r = this.router;
    let mu = 0, va = 0;
    for (let e = 0; e < E; e++) mu += mean[e] / E;
    for (let e = 0; e < E; e++) va += (mean[e] - mu) ** 2 / E;
    const nrm = Array.from(mean, (x, e) => (x - mu) / Math.sqrt(va + 1e-5) * r["norm.weight"][e] + r["norm.bias"][e]);
    const Hh = r["fc1.bias"].length;
    let logit = r["fc2.bias"][0];
    for (let j = 0; j < Hh; j++) {
      let a = r["fc1.bias"][j];
      for (let e = 0; e < E; e++) a += r["fc1.weight"][j * E + e] * nrm[e];
      logit += r["fc2.weight"][j] * gelu(a);
    }
    const prob = 1 / (1 + Math.exp(-logit));
    const fine = route === "fine" || (route === "auto" && prob >= this.cfg.density_router_threshold);
    page.fine = fine;
    page.prob = prob;
    page.logit = logit;
    const keepName = fine ? "fine" : "coarse";
    if (!opts.keep) for (const name of Object.keys(page.feats)) if (name !== keepName) {
      const f = page.feats[name];
      [f.img, ...f.ds].forEach((x) => x.destroy());
      page.owned = page.owned.filter((x) => x !== f.img && !f.ds.includes(x));
      delete page.feats[name];
    }
    page.visionMs = performance.now() - t0;
    return { prob, logit, fine, tiles: ntiles, ms: page.visionMs };
  }

  _dropPage() {
    if (this.page) for (const b of this.page.owned) b.destroy();
    if (this.gen) for (const b of this.gen.owned) b.destroy();
    this.page = null; this.gen = null;
  }

  async _read(buf, floats, offset = 0, type = Float32Array) {
    const rb = this.dev.createBuffer({ size: floats * 4, usage: U().MAP_READ | U().COPY_DST });
    const enc = this.dev.createCommandEncoder();
    enc.copyBufferToBuffer(buf, offset, rb, 0, floats * 4);
    this.dev.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const out = new type(rb.getMappedRange().slice(0));
    rb.unmap(); rb.destroy();
    return out;
  }

  // --- decoder ---
  // map: promptIds(...).map. opts: maxNew (8192), chunk (256), onTokens(allIds, newIds), signal, perSubmit (16),
  // stopOnLoop (true). Returns { ids, reason, prefillMs, decodeMs, promptTokens }.
  async generate(map, opts = {}) {
    if (!this.page) throw new Error("run vision() first");
    const tc = this.cfg.text_config, D = tc.hidden_size, Hq = tc.num_attention_heads, Hkv = tc.num_key_value_heads, hd = D / Hq;
    const Pn = map.length, maxNew = opts.maxNew ?? 8192, C = opts.chunk ?? 256, eos = tc.eos_token_id;
    const ctx = Pn + maxNew + 1, kvw = Hkv * hd / 2;   // cache words per position
    const feats = this.page.feats[this.page.fine ? "fine" : "coarse"];
    if (!feats) throw new Error("the image features for this route were not computed");
    if (this.gen) for (const b of this.gen.owned) b.destroy();
    const own = [];
    const B = (bytes, label) => { const b = this._buf(bytes, label); own.push(b); return b; };
    const g = this.gen = { owned: own };
    const kv = this.dec.layers.map((_, i) => ({ K: B(ctx * kvw * 4, "k" + i), V: B(ctx * kvw * 4, "v" + i) }));
    const cs = this._data(ropeTable(ctx, tc.rope_parameters.rope_theta, hd), "rope"); own.push(cs);
    const mapb = this._data(map, "map"); own.push(mapb);
    const qkvN = (Hq + 2 * Hkv) * hd, I = tc.intermediate_size, V = this.table.V;
    const x = B(C * D * 4, "dx"), xn = B(C * D * 4, "dxn"), qkv = B(C * qkvN * 4, "dqkv"), att = B(C * D * 4, "datt"),
      gu = B(C * 2 * I * 4, "dgu"), hh = B(C * I * 4, "dhh"), logits = B(V * 4, "logits");
    const NP = 256, part = B(NP * 8, "part"), st = B(16, "state"), out = B((maxNew + 64) * 4, "out");
    const maxC = Math.ceil(ctx / 256), pml = B(Hq * maxC * 8, "pml"), pa = B(Hq * maxC * 64 * 4, "pa");
    const alpha = tc.residual_multiplier, scale = tc.attention_multiplier, emb = tc.embedding_multiplier;
    const tb = this.table;
    const head = (list) => {
      if (tb.fmt === "t4") { const [gx, gy] = this._grid(V, 8); this._step("head4", null, { a: [V, D], f: [1 / tc.logits_scaling] }, [tb.TB, tb.TS, xn, logits], gx, gy, list); }
      else this._mv({ fmt: tb.fmt, N: V, K: D, W: tb.TB, S: tb.TS, B: null }, xn, logits, { list, alpha: 1 / tc.logits_scaling });
      this._step("argmax1", null, { a: [V, NP] }, [logits, part], NP, 1, list);
      this._step("argmax2", null, { a: [V, NP, maxNew + 64] }, [part, st, out], 1, 1, list);
    };
    const t0 = performance.now();
    // prefill
    this.dev.queue.writeBuffer(st, 0, new Uint32Array([Pn - 1, 0, 0, 0]));
    const list = this.list = [];
    for (let c0 = 0; c0 < Pn; c0 += C) {
      const T = Math.min(C, Pn - c0);
      this._elem("embed_" + tb.fmt, T * D, { a: [T, D, c0, 0], f: [emb] }, [mapb, feats.img, tb.TB, tb.TS, st, x], list, () => embedWGSL(tb.fmt));
      this.dec.layers.forEach((Ly, li) => {
        this._norm({ G: Ly.ln1 }, x, xn, T, D, tc.rms_norm_eps, { ln: false });
        this._mm(Ly.qkv, xn, qkv, T);
        this._elem("ropekv", T * (Hq + 2 * Hkv) * 32, { a: [T, Hq, Hkv], b: [c0, 0, kvw] }, [qkv, kv[li].K, kv[li].V, cs, st]);
        this._step("attn_f16", () => attnWGSL("f16"), { a: [T, qkvN, 0, Hq / Hkv], b: [0, 0, kvw], c: [c0, 0, Hq], f: [scale] },
          [qkv, kv[li].K, kv[li].V, att], Math.ceil(T / 64), Hq);
        this._mm(Ly.o, att, x, T, { acc: true, alpha });
        this._norm({ G: Ly.ln2 }, x, xn, T, D, tc.rms_norm_eps, { ln: false });
        this._mm(Ly.gu, xn, gu, T);
        this._elem("silumul", T * I, { a: [T, I] }, [gu, hh]);
        this._mm(Ly.down, hh, x, T, { acc: true, alpha });
        if (li < feats.ds.length) this._elem("dsadd", T * D, { a: [T, D, c0] }, [mapb, feats.ds[li], x]);
      });
      if (c0 + T >= Pn) {
        this._norm({ G: this.dec.norm }, x, xn, 1, D, tc.rms_norm_eps, { ln: false, xrow: T - 1 });
        head(list);
      }
      await this._submit(list);
      if (opts.onPrefill) opts.onPrefill(c0 + T, Pn);
      if (opts.signal?.aborted) return { ids: [], reason: "stopped", promptTokens: Pn, prefillMs: performance.now() - t0, decodeMs: 0 };
    }
    const prefillMs = performance.now() - t0;
    g.logits = logits; g.state = st; g.out = out;
    if (opts.prefillOnly) return { ids: [], reason: "prefill", prefillMs, decodeMs: 0, promptTokens: Pn };
    // decode: one recorded chain per token; dattn1's grid is set per step from the known position
    const dec = [];
    this._elem("embed_" + tb.fmt, D, { a: [1, D, 0, 1], f: [emb] }, [mapb, feats.img, tb.TB, tb.TS, st, x], dec, () => embedWGSL(tb.fmt));
    const att1 = [];
    this.dec.layers.forEach((Ly, li) => {
      this._norm({ G: Ly.ln1 }, x, xn, 1, D, tc.rms_norm_eps, { ln: false, list: dec });
      this._mv(Ly.qkv, xn, qkv, { list: dec });
      this._elem("ropekv", (Hq + 2 * Hkv) * 32, { a: [1, Hq, Hkv], b: [0, 1, kvw] }, [qkv, kv[li].K, kv[li].V, cs, st], dec);
      att1.push(this._step("dattn1", null, { a: [Hq, Hq / Hkv, kvw, maxC], f: [scale] }, [st, qkv, kv[li].K, kv[li].V, pml, pa], 1, Hq, dec));
      this._step("dattn2", null, { a: [Hq, 0, 0, maxC] }, [st, pml, pa, att], Hq, 1, dec);
      this._mv(Ly.o, att, x, { acc: true, alpha, list: dec });
      this._norm({ G: Ly.ln2 }, x, xn, 1, D, tc.rms_norm_eps, { ln: false, list: dec });
      this._mv(Ly.gu, xn, hh, { glu: true, list: dec });
      this._mv(Ly.down, hh, x, { acc: true, alpha, list: dec });
    });
    this._norm({ G: this.dec.norm }, x, xn, 1, D, tc.rms_norm_eps, { ln: false, list: dec });
    head(dec);
    const per = opts.perSubmit ?? 16;
    const reads = [0, 1].map(() => this.dev.createBuffer({ size: (per + 4) * 4 + 16, usage: U().MAP_READ | U().COPY_DST }));
    const ids = [];
    let pos = Pn, produced = 1, reason = "length";   // tokens in OUT after prefill: 1
    const t1 = performance.now();
    // first token from the prefill
    const first = await this._read(out, 1, 0, Uint32Array);
    ids.push(first[0]);
    if (opts.onTokens) opts.onTokens(ids, [first[0]]);
    if (first[0] === eos) reason = "eos";
    const enqueue = (k, slot) => {
      const enc = this.dev.createCommandEncoder();
      const pass = enc.beginComputePass();
      for (let s = 0; s < k; s++) {
        for (const a of att1) a.x = Math.floor((pos + s) / 256) + 1;
        for (const d of dec) { pass.setPipeline(d.pipe); pass.setBindGroup(0, d.group); pass.dispatchWorkgroups(d.x, d.y); }
      }
      pass.end();
      enc.copyBufferToBuffer(out, produced * 4, reads[slot], 0, k * 4);
      this.dev.queue.submit([enc.finish()]);
      const from = produced;
      pos += k; produced += k;
      return { slot, k, from };
    };
    const inflight = [];
    let stop = reason === "eos";
    while (!stop) {
      while (inflight.length < 2 && produced < maxNew && pos < ctx - 1) {
        const k = Math.min(per, maxNew - produced, ctx - 1 - pos);
        if (k <= 0) break;
        inflight.push(enqueue(k, inflight.length ? 1 - inflight[inflight.length - 1].slot : 0));
      }
      if (!inflight.length) break;
      const job = inflight.shift();
      const rb = reads[job.slot];
      await rb.mapAsync(GPUMapMode.READ, 0, job.k * 4);
      const got = Array.from(new Uint32Array(rb.getMappedRange(0, job.k * 4).slice(0)));
      rb.unmap();
      const fresh = [];
      for (const t of got) {
        if (stop) break;
        ids.push(t); fresh.push(t);
        if (t === eos) { reason = "eos"; stop = true; }
      }
      if (opts.onTokens && fresh.length) opts.onTokens(ids, fresh);
      if (!stop && opts.stopOnLoop !== false && loops(ids)) { reason = "repetition"; stop = true; }
      if (!stop && opts.signal?.aborted) { reason = "stopped"; stop = true; }
      if (!stop && produced >= maxNew && !inflight.length) stop = true;
    }
    for (const j of inflight) { await reads[j.slot].mapAsync(GPUMapMode.READ); reads[j.slot].unmap(); }
    reads.forEach((r) => r.destroy());
    this._free(dec);
    const decodeMs = performance.now() - t1;
    if (ids[ids.length - 1] === eos) ids.pop();
    return { ids, reason, prefillMs, decodeMs, promptTokens: Pn };
  }

  // Debugging: read floats from a page / generation buffer.
  probe(buf, floats, offset = 0) { return this._read(buf, floats, offset); }

  destroy() {
    this._dropPage();
    for (const b of this.owned) b.destroy();
    this.owned = [];
  }
}

// A cycle of period p <= 80 tokens repeated over the last max(400, 12 p) tokens.
export function loops(ids) {
  const n = ids.length;
  if (n < 400) return false;
  for (let p = 1; p <= 80; p++) {
    const span = Math.max(400, 12 * p);
    if (n < span + p) continue;
    let ok = true;
    for (let i = n - span; i < n; i++) if (ids[i] !== ids[i - p]) { ok = false; break; }
    if (ok) return true;
  }
  return false;
}
