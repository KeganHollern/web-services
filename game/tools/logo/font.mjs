// Reads letter outlines out of a TrueType font file. Only what a line of capitals needs: the
// character map, the outlines and the widths.
//
// A contour is a list of curves [x0, y0, cx, cy, x1, y1], y up, in units where a capital is 1 high.

import { readFileSync } from 'node:fs';

export function openFont(file) {
  const data = readFileSync(file);
  const u16 = (at) => data.readUInt16BE(at);
  const i16 = (at) => data.readInt16BE(at);
  const tables = {};
  for (let i = 0; i < u16(4); i++) {
    const at = 12 + i * 16;
    tables[data.toString('latin1', at, at + 4)] = data.readUInt32BE(at + 8);
  }
  if (tables.glyf === undefined) throw new Error(`${file} has no TrueType outlines`);

  const longOffsets = i16(tables.head + 50) === 1;
  const advances = u16(tables.hhea + 34);
  const glyphOf = readCharacterMap(data, tables.cmap);

  const glyphStart = (id) =>
    longOffsets ? data.readUInt32BE(tables.loca + id * 4) : u16(tables.loca + id * 2) * 2;

  function contours(id) {
    if (glyphStart(id) === glyphStart(id + 1)) return [];
    const start = tables.glyf + glyphStart(id);
    return i16(start) < 0 ? compound(start + 10) : simple(start + 10, i16(start));
  }

  function simple(start, count) {
    const ends = Array.from({ length: count }, (_, i) => u16(start + i * 2));
    const total = ends.at(-1) + 1;
    let at = start + count * 2;
    at += 2 + u16(at);
    const flags = [];
    while (flags.length < total) {
      const flag = data[at++];
      const repeat = flag & 8 ? data[at++] : 0;
      for (let i = 0; i <= repeat; i++) flags.push(flag);
    }
    const axis = (short, same) => {
      let value = 0;
      return flags.map((flag) => {
        if (flag & short) value += flag & same ? data[at++] : -data[at++];
        else if (!(flag & same)) {
          value += i16(at);
          at += 2;
        }
        return value;
      });
    };
    const xs = axis(2, 16);
    const ys = axis(4, 32);
    return ends.map((end, i) => {
      const points = [];
      for (let p = i === 0 ? 0 : ends[i - 1] + 1; p <= end; p++) {
        points.push([xs[p], ys[p], (flags[p] & 1) === 1]);
      }
      return toCurves(points);
    });
  }

  function compound(start) {
    const out = [];
    let at = start;
    let flags;
    do {
      flags = u16(at);
      const id = u16(at + 2);
      at += 4;
      const wide = flags & 1;
      const dx = wide ? i16(at) : data.readInt8(at);
      const dy = wide ? i16(at + 2) : data.readInt8(at + 1);
      at += wide ? 4 : 2;
      let [a, b, c, d] = [1, 0, 0, 1];
      const part = () => i16((at += 2) - 2) / 16384;
      if (flags & 8) a = d = part();
      else if (flags & 64) [a, d] = [part(), part()];
      else if (flags & 128) [a, b, c, d] = [part(), part(), part(), part()];
      const move = (x, y) => [a * x + c * y + dx, b * x + d * y + dy];
      for (const contour of contours(id)) {
        out.push(contour.map((k) => [0, 2, 4].flatMap((i) => move(k[i], k[i + 1]))));
      }
    } while (flags & 32);
    return out;
  }

  const capital = Math.max(
    ...contours(glyphOf('H'))
      .flat()
      .map((k) => k[1]),
  );
  return {
    glyph(letter) {
      const id = glyphOf(letter);
      if (id === 0) throw new Error(`${file} has no letter "${letter}"`);
      return {
        contours: contours(id).map((c) => c.map((k) => k.map((v) => v / capital))),
        advance: u16(tables.hmtx + Math.min(id, advances - 1) * 4) / capital,
      };
    },
  };
}

function readCharacterMap(data, cmap) {
  for (let i = 0; i < data.readUInt16BE(cmap + 2); i++) {
    const table = cmap + data.readUInt32BE(cmap + 8 + i * 8);
    if (data.readUInt16BE(table) !== 4) continue;
    const segments = data.readUInt16BE(table + 6) / 2;
    const column = (n, s) => table + 14 + n * segments * 2 + (n > 0 ? 2 : 0) + s * 2;
    return (letter) => {
      const code = letter.codePointAt(0);
      for (let s = 0; s < segments; s++) {
        if (code > data.readUInt16BE(column(0, s))) continue;
        const first = data.readUInt16BE(column(1, s));
        if (code < first) return 0;
        const delta = data.readUInt16BE(column(2, s));
        const range = data.readUInt16BE(column(3, s));
        if (range === 0) return (code + delta) & 0xffff;
        const id = data.readUInt16BE(column(3, s) + range + (code - first) * 2);
        return id === 0 ? 0 : (id + delta) & 0xffff;
      }
      return 0;
    };
  }
  throw new Error('no usable character map');
}

/** TrueType leaves out points that lie halfway between two others. Put them back. */
function toCurves(points) {
  const full = points.flatMap((p, i) => {
    const next = points[(i + 1) % points.length];
    return p[2] || next[2] ? [p] : [p, [(p[0] + next[0]) / 2, (p[1] + next[1]) / 2, true]];
  });
  const first = full.findIndex((p) => p[2]);
  const ring = [...full.slice(first), ...full.slice(0, first), full[first]];
  const curves = [];
  for (let i = 0; i < ring.length - 1; ) {
    const [a, b] = [ring[i], ring[i + 1]];
    if (b[2]) {
      curves.push([a[0], a[1], (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, b[0], b[1]]);
      i += 1;
    } else {
      const c = ring[i + 2];
      curves.push([a[0], a[1], b[0], b[1], c[0], c[1]]);
      i += 2;
    }
  }
  return curves;
}
