// Page image -> 512 x 512 tiles -> patch rows, and the prompt token ids, as GraniteDoclingProcessor makes them.
//
//   const pre = preprocess(rgb, width, height, cfg);   // rgb: Uint8Array of width * height * 3
//   pre.rows, pre.cols          the tile grid (1 x 1 means one tile and no thumbnail)
//   pre.tiles                   number of 512 x 512 tiles fed to the vision encoder, thumbnail included
//   pre.patches(i)              Float32Array [1024, 768] for tile i: normalized pixels in conv-weight order (c, ky, kx)
//   promptIds(vocab, pre, promptText, fine) -> { ids, map }   map[t] = token id, or 0x80000000 | image row
//
// Resizing follows PIL's bicubic resample (support 2, a = -0.5, antialiased when shrinking, 8-bit fixed point
// with 22 fraction bits, horizontal pass then vertical, rounding to uint8 after each). Tiling follows
// get_optimal_tiled_canvas / get_tile_budget in image_processing_granite_docling.py.

export const IMAGE_MEAN = [0.48145466, 0.4578275, 0.40821073];
export const IMAGE_STD = [0.26862954, 0.26130258, 0.27577711];

// --- tile grid ---------------------------------------------------------------------------------------
function supportedGrids(minTiles, maxTiles) {
  const maxSide = Math.min(maxTiles, 16), out = [];
  for (let w = 1; w <= maxSide; w++) for (let h = 1; h <= maxSide; h++) if (w * h >= minTiles && w * h <= maxTiles) out.push([w, h]);
  return out.sort((a, b) => a[0] * a[1] - b[0] * b[1]);   // stable, as Python's sorted
}

// [columns, rows] whose aspect ratio is closest to the page's.
export function optimalCanvas(height, width, tile, minTiles, maxTiles) {
  const aspect = width / height, area = width * height;
  let best = Infinity, grid = [1, 1];
  for (const g of supportedGrids(minTiles, maxTiles)) {
    const d = Math.abs(aspect - g[0] / g[1]);
    if (d < best) { best = d; grid = g; }
    else if (d === best && area > 0.5 * tile * tile * g[0] * g[1]) grid = g;
  }
  return grid;
}

export function tileBudget(height, width, ip) {
  const tile = ip.size.height, maxT = ip.max_patches;
  if (!ip.crop_to_patches || maxT <= 1) return 1;
  const dmax = ip.dense_max_patches || 0, dscale = ip.dense_max_scale || 0, dmin = ip.dense_min_aspect || 0, dmaxa = ip.dense_max_aspect || 0;
  if (!dmax || (dscale <= 0 && dmin <= 0) || height <= 0 || width <= 0) return maxT;
  const aspect = width / height;
  if (dmin > 0 && !(aspect > dmin)) return maxT;
  if (dmaxa > 0 && aspect > dmaxa) return maxT;
  if (dscale > 0) {
    const [cols] = optimalCanvas(height, width, tile, ip.min_patches, maxT);
    if (!(cols * tile / width < dscale)) return maxT;
  }
  return dmax;
}

// --- PIL bicubic resample (uint8) --------------------------------------------------------------------
const PREC = 22;
function bicubic(x) {
  const a = -0.5;
  x = Math.abs(x);
  if (x < 1) return ((a + 2) * x - (a + 3)) * x * x + 1;
  if (x < 2) return (((x - 5) * x + 8) * x - 4) * a;
  return 0;
}

function coeffs(inSize, outSize) {
  const scale = inSize / outSize;
  const fscale = Math.max(scale, 1);
  const support = 2 * fscale;
  const ksize = Math.ceil(support) * 2 + 1;
  const bounds = new Int32Array(outSize * 2), kk = new Int32Array(outSize * ksize), pre = new Float64Array(ksize);
  for (let xx = 0; xx < outSize; xx++) {
    const center = (xx + 0.5) * scale, ss = 1 / fscale;
    let xmin = Math.trunc(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.trunc(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    xmax -= xmin;
    let ww = 0;
    for (let x = 0; x < xmax; x++) { const w = bicubic((x + xmin - center + 0.5) * ss); pre[x] = w; ww += w; }
    for (let x = 0; x < ksize; x++) {
      const v = x < xmax ? (ww !== 0 ? pre[x] / ww : pre[x]) : 0;
      kk[xx * ksize + x] = v < 0 ? Math.trunc(-0.5 + v * (1 << PREC)) : Math.trunc(0.5 + v * (1 << PREC));
    }
    bounds[xx * 2] = xmin; bounds[xx * 2 + 1] = xmax;
  }
  return { ksize, bounds, kk };
}

const clip8 = (v) => Math.min(255, Math.max(0, Math.floor(v / (1 << PREC))));   // PIL: clip8_lookups[in >> PRECISION_BITS]

// rgb: Uint8Array [h, w, 3] -> Uint8Array [oh, ow, 3]
export function resizeBicubic(rgb, w, h, ow, oh) {
  if (ow === w && oh === h) return rgb.slice();
  const H = coeffs(w, ow), Vc = coeffs(h, oh);
  const yfirst = Vc.bounds[0], ylast = Vc.bounds[oh * 2 - 2] + Vc.bounds[oh * 2 - 1];
  let src = rgb, sw = w, sh = h, y0 = 0;
  if (ow !== w) {
    const rows = ylast - yfirst, tmp = new Uint8Array(rows * ow * 3);
    for (let y = 0; y < rows; y++) {
      const ro = (y + yfirst) * w * 3;
      for (let xx = 0; xx < ow; xx++) {
        const xmin = H.bounds[xx * 2], xmax = H.bounds[xx * 2 + 1], ko = xx * H.ksize;
        let s0 = 1 << (PREC - 1), s1 = s0, s2 = s0;
        for (let x = 0; x < xmax; x++) {
          const k = H.kk[ko + x], p = ro + (x + xmin) * 3;
          s0 += rgb[p] * k; s1 += rgb[p + 1] * k; s2 += rgb[p + 2] * k;
        }
        const o = (y * ow + xx) * 3;
        tmp[o] = clip8(s0); tmp[o + 1] = clip8(s1); tmp[o + 2] = clip8(s2);
      }
    }
    src = tmp; sw = ow; sh = rows; y0 = yfirst;
  }
  if (oh === h && ow !== w) return src;
  const out = new Uint8Array(oh * ow * 3);
  for (let yy = 0; yy < oh; yy++) {
    const ymin = Vc.bounds[yy * 2] - y0, ymax = Vc.bounds[yy * 2 + 1], ko = yy * Vc.ksize;
    for (let xx = 0; xx < ow; xx++) {
      let s0 = 1 << (PREC - 1), s1 = s0, s2 = s0;
      for (let y = 0; y < ymax; y++) {
        const k = Vc.kk[ko + y], p = ((y + ymin) * sw + xx) * 3;
        s0 += src[p] * k; s1 += src[p + 1] * k; s2 += src[p + 2] * k;
      }
      const o = (yy * ow + xx) * 3;
      out[o] = clip8(s0); out[o + 1] = clip8(s1); out[o + 2] = clip8(s2);
    }
  }
  return out;
}

// --- tiles and patches -------------------------------------------------------------------------------
export function preprocess(rgb, width, height, cfg) {
  const ip = cfg.image_processor, T = ip.size.height;
  const budget = tileBudget(height, width, ip);
  let cols = 1, rows = 1;
  if (budget > 1) [cols, rows] = optimalCanvas(height, width, T, Math.min(ip.min_patches, budget), budget);
  const canvas = cols * rows > 1 || budget > 1 ? resizeBicubic(rgb, width, height, cols * T, rows * T) : null;
  const tiles = [];
  if (canvas) {
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) tiles.push({ src: canvas, stride: cols * T, x: c * T, y: r * T });
    if (rows * cols > 1) tiles.push({ src: resizeBicubic(rgb, width, height, T, T), stride: T, x: 0, y: 0 });
  } else {
    tiles.push({ src: resizeBicubic(rgb, width, height, T, T), stride: T, x: 0, y: 0 });
  }
  const ps = cfg.patch_size, side = T / ps;   // 16, 32
  const mean = ip.image_mean, std = ip.image_std, rf = ip.rescale_factor;
  // the processor rescales then normalizes in float32
  const lut = [0, 1, 2].map((c) => Float32Array.from({ length: 256 }, (_, v) => Math.fround(Math.fround(Math.fround(v * rf) - mean[c]) / std[c])));
  return {
    rows, cols, tiles: tiles.length, width, height,
    patches(i) {
      const t = tiles[i], out = new Float32Array(side * side * 3 * ps * ps);
      for (let py = 0; py < side; py++) for (let px = 0; px < side; px++) {
        const o = (py * side + px) * 3 * ps * ps;
        for (let c = 0; c < 3; c++) for (let ky = 0; ky < ps; ky++) {
          const row = ((t.y + py * ps + ky) * t.stride + t.x + px * ps) * 3 + c;
          const oo = o + c * ps * ps + ky * ps;
          for (let kx = 0; kx < ps; kx++) out[oo + kx] = lut[c][t.src[row + kx * 3]];
        }
      }
      return out;
    },
  };
}

// --- prompt ------------------------------------------------------------------------------------------
// Token ids of the chat template with the image block expanded, and the embedding map for the decoder.
export function promptIds(vocab, pre, promptText, fine, imageSeqLen = 64) {
  const I = vocab.ids, task = vocab.prompts[promptText];
  if (!task) throw new Error("unsupported prompt " + promptText);
  const per = fine ? imageSeqLen * 4 : imageSeqLen;
  const ids = [I["<|start_of_role|>"], ...I.user, I["<|end_of_role|>"]];
  const img = [];
  let row = 0;
  const block = () => { for (let k = 0; k < per; k++) { img.push(ids.length); ids.push(I["<image>"]); } };
  const multi = pre.rows * pre.cols > 1;
  for (let r = 0; r < pre.rows; r++) {
    for (let c = 0; c < pre.cols; c++) { ids.push(I["<fake_token_around_image>"], I.row_col[r][c]); block(); }
    if (!(multi && r === pre.rows - 1)) ids.push(...I.nl);
  }
  if (multi) { ids.push(...I.nl2, I["<fake_token_around_image>"], I["<global-img>"]); block(); ids.push(I["<fake_token_around_image>"]); }
  ids.push(...task, I["<|end_of_text|>"], ...I.nl, I["<|start_of_role|>"], ...I.assistant, I["<|end_of_role|>"]);
  const map = Uint32Array.from(ids);
  for (const t of img) map[t] = 0x80000000 | row++;
  return { ids, map, imageTokens: row };
}
