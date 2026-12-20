// Streaming detokenizer for Granite Docling V2 (byte-level BPE plus added tokens), from vocab.json (run/vocab.py).
//   const dt = new Detok(vocab); text += dt.push(ids); text += dt.flush();
// Special tokens are printed as their text, as processor.decode(..., skip_special_tokens=False) does.

const BYTE_DECODER = (() => {
  const bs = [];
  for (let i = 33; i <= 126; i++) bs.push(i);
  for (let i = 161; i <= 172; i++) bs.push(i);
  for (let i = 174; i <= 255; i++) bs.push(i);
  const cs = bs.slice();
  let n = 0;
  for (let b = 0; b < 256; b++) if (!bs.includes(b)) { bs.push(b); cs.push(256 + n++); }
  const m = new Map();
  bs.forEach((b, i) => m.set(String.fromCodePoint(cs[i]), b));
  return m;
})();

export class Detok {
  constructor(vocab) {
    this.bpe = vocab.bpe;
    this.added = vocab.added;
    this.enc = new TextEncoder();
    this.dec = new TextDecoder("utf-8");
    this.cache = new Map();
  }
  bytes(id) {
    let b = this.cache.get(id);
    if (b) return b;
    const a = this.added[id];
    if (a !== undefined) b = this.enc.encode(a);
    else b = Uint8Array.from([...(this.bpe[id] || "")], (ch) => BYTE_DECODER.get(ch) ?? 63);
    this.cache.set(id, b);
    return b;
  }
  push(ids) {
    const parts = ids.map((i) => this.bytes(i)), n = parts.reduce((s, p) => s + p.length, 0);
    const all = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    return this.dec.decode(all, { stream: true });
  }
  flush() { return this.dec.decode(); }
  // One token as text, for the token view (partial UTF-8 shows as U+FFFD).
  piece(id) { return new TextDecoder().decode(this.bytes(id)); }
}
