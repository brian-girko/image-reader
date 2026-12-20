// DocLang (the markup Granite Docling V2 writes) -> element tree, page overlays, HTML preview and Markdown.
// Tolerant of a stream cut off mid-element: unclosed elements close at the end of the text.
//
//   const doc = parse(text);       // { root, blocks }  blocks: top-level elements in reading order
//   doc.blocks[i] = { tag, attrs, children, box: [x0, y0, x1, y1] | null, label, layer }   (boxes on a 512 grid)
//   renderHTML(doc, { crop(box) -> dataURL | null, math(tex, display) -> html })
//   toMarkdown(doc)

const TOKEN = /<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<\/([a-zA-Z_][\w-]*)\s*>|<([a-zA-Z_][\w-]*)((?:\s+[\w-]+="[^"]*")*)\s*(\/?)>|<[^>]*$|[^<]+|</;

const VOID = new Set(["location", "label", "layer", "br", "nl", "fcel", "ecel", "ched", "rhed", "srow", "lcel", "ucel", "xcel",
  "corn", "page_break", "time_break", "checkbox"]);
const CELL = new Set(["fcel", "ecel", "ched", "rhed", "srow", "lcel", "ucel", "xcel", "corn"]);

export function parse(text) {
  const root = { tag: "doclang", attrs: {}, children: [] };
  const stack = [root];
  let rest = text;
  while (rest.length) {
    const m = rest.match(TOKEN);
    if (!m || m.index !== 0) { add(stack, rest); break; }
    rest = rest.slice(m[0].length);
    if (m[1] !== undefined) { add(stack, m[1]); continue; }
    if (m[2]) {   // closing tag: pop to the nearest open element of that name
      for (let i = stack.length - 1; i > 0; i--) if (stack[i].tag === m[2]) { stack.length = i; break; }
      continue;
    }
    if (m[3]) {
      const attrs = {};
      for (const a of (m[4] || "").matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
      const tag = m[3];
      if (tag === "doclang") continue;
      // a list item is an <ldiv> (holding the marker) followed by its content: open a list_item for it
      if (tag === "ldiv") {
        if (stack[stack.length - 1].tag === "list_item") stack.pop();
        const top = stack[stack.length - 1];
        if (top.tag === "list") { const item = { tag: "list_item", attrs: {}, children: [] }; top.children.push(item); stack.push(item); }
      }
      const parent = stack[stack.length - 1];
      if (tag === "location") { (parent.loc || (parent.loc = [])).push(+attrs.value); continue; }
      if (tag === "label") { parent.label = attrs.value; continue; }
      if (tag === "layer") { parent.layer = attrs.value; continue; }
      const el = { tag, attrs, children: [] };
      parent.children.push(el);
      if (!m[5] && !VOID.has(tag)) stack.push(el);
      continue;
    }
    if (m[0].startsWith("<")) {
      if (m[0] === "<") add(stack, "<");
      continue;   // an unfinished tag at the end of a stream
    }
    add(stack, m[0]);
  }
  const blocks = root.children.filter((c) => typeof c !== "string");
  walk(root, (el) => { if (el.loc && el.loc.length >= 4) el.box = el.loc.slice(0, 4); });
  return { root, blocks };
}

function add(stack, s) {
  const p = stack[stack.length - 1], c = p.children;
  if (typeof c[c.length - 1] === "string") c[c.length - 1] += s; else c.push(s);
}

export function walk(el, fn) {
  if (typeof el === "string") return;
  fn(el);
  for (const c of el.children) walk(c, fn);
}

// Every element with a box, in document order: [{ el, box, depth }]
export function boxes(doc) {
  const out = [];
  const rec = (el, depth) => {
    if (typeof el === "string") return;
    if (el.box) out.push({ el, box: el.box, depth });
    for (const c of el.children) rec(c, depth + (el.box ? 1 : 0));
  };
  for (const b of doc.blocks) rec(b, 0);
  return out;
}

export const KIND_COLORS = {
  heading: "#2563eb", text: "#64748b", page_header: "#a16207", page_footer: "#a16207", picture: "#16a34a", caption: "#0d9488",
  table: "#c026d3", formula: "#dc2626", code: "#7c3aed", list: "#ea580c", ldiv: "#f97316", footnote: "#78716c", key_value: "#0891b2",
  form: "#0891b2", field_region: "#0891b2", section: "#4f46e5", title: "#1d4ed8",
};
export const colorOf = (tag) => KIND_COLORS[tag] || "#475569";

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function textOf(el) {
  if (typeof el === "string") return el;
  return el.children.map(textOf).join("");
}

// Inline content: formatting tags and inline formulas.
function inline(nodes, o) {
  return nodes.map((c) => {
    if (typeof c === "string") return esc(c);
    const inner = () => inline(c.children, o);
    switch (c.tag) {
      case "bold": return `<b>${inner()}</b>`;
      case "italic": return `<i>${inner()}</i>`;
      case "underline": return `<u>${inner()}</u>`;
      case "strikethrough": return `<s>${inner()}</s>`;
      case "subscript": return `<sub>${inner()}</sub>`;
      case "superscript": return `<sup>${inner()}</sup>`;
      case "handwriting": return `<span class="dl-hand">${inner()}</span>`;
      case "br": return "<br>";
      case "inline": return c.attrs.class === "formula" ? o.math(textOf(c), false) : `<code>${esc(textOf(c))}</code>`;
      case "formula": return o.math(textOf(c), false);
      case "checkbox": return c.attrs.selected === "true" || c.attrs.class === "selected" ? "☑" : "☐";
      case "marker": return `<span class="dl-marker">${inner()}</span>\u2002`;
      default: return inner();
    }
  }).join("");
}

// OTSL cell tokens -> grid of { kind, html } rows.
function otsl(el, o) {
  const rows = [[]];
  let cur = null;
  const push = (kind) => { cur = { kind, nodes: [] }; rows[rows.length - 1].push(cur); };
  const visit = (nodes) => {
    for (const c of nodes) {
      if (typeof c === "string") { if (cur) cur.nodes.push(c); else if (c.trim()) { push("fcel"); cur.nodes.push(c); } continue; }
      if (c.tag === "nl") { rows.push([]); cur = null; continue; }
      if (CELL.has(c.tag)) { push(c.tag); continue; }
      if (c.tag === "caption") continue;
      if (c.tag === "otsl" || c.tag === "tabular") { visit(c.children); continue; }
      if (cur) cur.nodes.push(c); else { push("fcel"); cur.nodes.push(c); }
    }
  };
  visit(el.children);
  while (rows.length && !rows[rows.length - 1].length) rows.pop();
  // spans: lcel extends left neighbour's colspan, ucel extends the cell above's rowspan, xcel both
  const W = Math.max(0, ...rows.map((r) => r.length));
  const grid = rows.map((r) => Array.from({ length: W }, (_, j) => r[j] || { kind: "ecel", nodes: [] }));
  const owner = grid.map((r) => r.map(() => null));
  for (let i = 0; i < grid.length; i++) for (let j = 0; j < W; j++) {
    const c = grid[i][j];
    if (c.kind === "lcel" && j > 0 && owner[i][j - 1]) { owner[i][j] = owner[i][j - 1]; continue; }
    if (c.kind === "ucel" && i > 0 && owner[i - 1][j]) { owner[i][j] = owner[i - 1][j]; continue; }
    if (c.kind === "xcel" && i > 0 && j > 0 && owner[i - 1][j]) { owner[i][j] = owner[i - 1][j]; continue; }
    owner[i][j] = { cell: c, r0: i, c0: j, r1: i, c1: j };
  }
  for (let i = 0; i < grid.length; i++) for (let j = 0; j < W; j++) { const w = owner[i][j]; w.r1 = Math.max(w.r1, i); w.c1 = Math.max(w.c1, j); }
  return { grid, owner, W };
}

function tableHTML(el, o) {
  const { grid, owner, W } = otsl(el, o);
  let h = '<table class="dl-table">';
  for (let i = 0; i < grid.length; i++) {
    h += "<tr>";
    for (let j = 0; j < W; j++) {
      const w = owner[i][j];
      if (w.r0 !== i || w.c0 !== j) continue;
      const tagName = w.cell.kind === "ched" || w.cell.kind === "rhed" || w.cell.kind === "corn" ? "th" : "td";
      const span = (w.r1 > w.r0 ? ` rowspan="${w.r1 - w.r0 + 1}"` : "") + (w.c1 > w.c0 ? ` colspan="${w.c1 - w.c0 + 1}"` : "");
      h += `<${tagName}${span}${w.cell.kind === "srow" ? ' class="dl-srow"' : ""}>${inline(w.cell.nodes, o)}</${tagName}>`;
    }
    h += "</tr>";
  }
  return h + "</table>";
}

function block(el, o, idx) {
  if (typeof el === "string") return el.trim() ? `<p>${esc(el)}</p>` : "";
  const data = ` data-idx="${idx ?? ""}"`;
  const kids = (els) => els.map((c) => block(c, o)).join("");
  const caption = () => el.children.filter((c) => c.tag === "caption").map((c) => `<figcaption>${inline(c.children, o)}</figcaption>`).join("");
  const furn = el.layer === "furniture" ? " dl-furniture" : "";
  switch (el.tag) {
    case "heading": case "section": case "title": case "field_heading": case "form_heading": {
      const n = Math.min(6, Math.max(1, +(el.attrs.level || (el.tag === "title" ? 1 : 2))));
      return `<h${n} class="dl-h${furn}"${data}>${inline(el.children, o)}</h${n}>`;
    }
    case "text": case "list_text": case "form_text":
      return `<p class="dl-text${furn}"${data}>${inline(el.children, o)}</p>`;
    case "page_header": case "page_footer": case "watermark":
      return `<div class="dl-furniture dl-${el.tag}"${data}>${inline(el.children, o)}</div>`;
    case "footnote": return `<p class="dl-footnote"${data}>${inline(el.children, o)}</p>`;
    case "caption": return `<figcaption${data}>${inline(el.children, o)}</figcaption>`;
    case "formula": return o.math(textOf(el).trim(), true);
    case "code": return `<pre class="dl-code"${data}><code>${esc(el.children.filter((c) => typeof c === "string" || c.tag !== "caption").map(textOf).join(""))}</code></pre>${caption()}`;
    case "table": return `<figure class="dl-figure"${data}>${tableHTML(el, o)}${caption()}</figure>`;
    case "picture": case "chart": {
      const img = el.box && o.crop ? o.crop(el.box) : null;
      const inner = el.children.filter((c) => typeof c !== "string" && c.tag !== "caption");
      const words = el.children.filter((c) => typeof c === "string").join(" ").trim();
      return `<figure class="dl-figure"${data}>${img ? `<img src="${img}" alt="${esc(el.label || "picture")}">` : `<div class="dl-pic">${esc(el.label || "picture")}</div>`}` +
        `${el.label ? `<div class="dl-label">${esc(el.label.replace(/_/g, " "))}</div>` : ""}${caption()}` +
        `${inner.length || words ? `<div class="dl-pictext">${words ? esc(words) : ""}${kids(inner)}</div>` : ""}</figure>`;
    }
    case "list": {
      const items = el.children.filter((c) => typeof c !== "string" || c.trim());
      return `<ul class="dl-list"${data}>${items.map((c) => typeof c === "string" ? `<li>${esc(c)}</li>`
        : c.tag === "list_item" ? `<li>${c.children.map((x) => typeof x === "string" ? esc(x) : x.tag === "ldiv" ? inline(x.children, o)
          : isInline(x) ? inline([x], o) : block(x, o)).join("")}</li>`
        : `<li>${block(c, o)}</li>`).join("")}</ul>`;
    }
    case "ldiv": return `<div class="dl-ldiv"${data}>${inline(el.children, o)}</div>`;
    case "key_value": case "field_item": case "form_item":
      return `<div class="dl-kv"${data}>${el.children.map((c) => typeof c === "string" ? esc(c) : c.tag === "key" ? `<b>${inline(c.children, o)}</b> ` : c.tag === "value" ? `<span>${inline(c.children, o)}</span>` : block(c, o)).join("")}</div>`;
    case "page_break": return "<hr>";
    default:
      return `<div class="dl-${el.tag}"${data}>${el.children.some((c) => typeof c !== "string" && !isInline(c)) ? kids(el.children) : inline(el.children, o)}</div>`;
  }
}
const INLINE = new Set(["bold", "italic", "underline", "strikethrough", "subscript", "superscript", "handwriting", "br", "inline", "checkbox", "marker"]);
const isInline = (c) => INLINE.has(c.tag);

export function renderHTML(doc, o = {}) {
  const opts = {
    crop: o.crop,
    math: o.math || ((t, d) => d ? `<div class="formula">${esc(t)}</div>` : `<span class="formula">${esc(t)}</span>`)
  };
  return doc.blocks.map((b, i) => block(b, opts, i)).join("\n");
}

// --- Markdown ---
function mdInline(nodes) {
  return nodes.map((c) => {
    if (typeof c === "string") return c;
    const t = mdInline(c.children);
    switch (c.tag) {
      case "bold": return `**${t}**`;
      case "italic": return `*${t}*`;
      case "strikethrough": return `~~${t}~~`;
      case "subscript": return `<sub>${t}</sub>`;
      case "superscript": return `<sup>${t}</sup>`;
      case "inline": return c.attrs.class === "formula" ? `$${textOf(c)}$` : "`" + textOf(c) + "`";
      case "formula": return `$${textOf(c)}$`;
      case "br": return "  \n";
      case "checkbox": return c.attrs.selected === "true" || c.attrs.class === "selected" ? "[x]" : "[ ]";
      default: return t;
    }
  }).join("");
}

function mdBlock(el) {
  if (typeof el === "string") return el.trim();
  const cap = el.children.filter((c) => c.tag === "caption").map((c) => mdInline(c.children).trim()).join(" ");
  switch (el.tag) {
    case "heading": case "section": case "title": case "field_heading": case "form_heading":
      return "#".repeat(Math.min(6, +(el.attrs.level || 1))) + " " + mdInline(el.children).trim();
    case "page_header": case "page_footer": return "";
    case "formula": return "$$\n" + textOf(el).trim() + "\n$$";
    case "code": return "```" + (el.attrs.class || "") + "\n" + el.children.filter((c) => typeof c === "string" || c.tag !== "caption").map(textOf).join("").replace(/\n$/, "") + "\n```" + (cap ? "\n\n" + cap : "");
    case "table": {
      const { grid, owner, W } = otsl(el, {});
      if (!grid.length) return cap;
      const row = (i) => "| " + Array.from({ length: W }, (_, j) => { const w = owner[i][j]; return w.r0 === i && w.c0 === j ? mdInline(w.cell.nodes).replace(/\|/g, "\\|").trim() : ""; }).join(" | ") + " |";
      const lines = [row(0), "|" + " --- |".repeat(W)];
      for (let i = 1; i < grid.length; i++) lines.push(row(i));
      return lines.join("\n") + (cap ? "\n\n" + cap : "");
    }
    case "picture": case "chart": return `<!-- picture${el.label ? ": " + el.label : ""} -->` + (cap ? "\n\n" + cap : "");
    case "list": {
      const ordered = el.attrs.class === "ordered" || el.attrs.ordered === "true";
      return el.children.filter((c) => typeof c !== "string" || c.trim()).map((c, i) => {
        if (typeof c === "string") return "- " + c.trim();
        const ld = c.children.find((x) => typeof x !== "string" && x.tag === "ldiv");
        const mk = ld ? textOf(ld).trim() : "";
        const marker = /^(\d+|[a-zA-Z]|[ivxlc]+)[.)]$/.test(mk) ? mk.replace(")", ".") : null;
        const body = mdInline(c.children.filter((x) => typeof x === "string" || (x.tag !== "ldiv" && x.tag !== "list"))).trim();
        const sub = c.children.filter((x) => typeof x !== "string" && x.tag === "list").map((x) => mdBlock(x).replace(/^/gm, "   ")).join("\n");
        return (marker ? marker + " " : ordered ? `${i + 1}. ` : "- ") + body + (sub ? "\n" + sub : "");
      }).join("\n");
    }
    default: {
      const kids = el.children.filter((c) => typeof c !== "string" && !isInline(c));
      return kids.length ? el.children.map(mdBlock).filter(Boolean).join("\n\n") : mdInline(el.children).trim();
    }
  }
}

export function toMarkdown(doc) {
  return doc.blocks.map(mdBlock).filter((s) => s && s.trim()).join("\n\n") + "\n";
}
