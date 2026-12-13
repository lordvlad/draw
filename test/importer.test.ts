import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import "../public/importer.js";

interface ConvertResult { svg: string; warnings: string[]; bbox: number[] }
interface CodedError extends Error { code?: string }
interface ZipEntry { name: string; dir: boolean; size: number; csize: number; method: number; encrypted: boolean; offset: number }
interface Importer {
  epsToSvg(text: string): ConvertResult;
  extractEps(bytes: Uint8Array): string;
  sniff(bytes: Uint8Array): "svg" | "eps" | "zip" | null;
  readZip(bytes: Uint8Array): ZipEntry[];
  inflateEntry(bytes: Uint8Array, entry: ZipEntry, maxBytes: number): Promise<Uint8Array>;
}

// importer.js is a classic browser script that registers itself as a global.
declare global { var MalenImport: Importer; }
const { epsToSvg, extractEps, sniff, readZip, inflateEntry } = globalThis.MalenImport;

const eps = (body: string, bbox = "0 0 100 100") => `%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: ${bbox}\n%%EndComments\n${body}\n`;
const text = (s: string) => new TextEncoder().encode(s);
const pathData = (svg: string): string[] => [...svg.matchAll(/<path d="([^"]*)"/g)].map(m => m[1] ?? "");
function failure(fn: () => unknown): CodedError {
  try { fn(); } catch (e: unknown) { if (e instanceof Error) return e; }
  throw new Error("expected the call to throw");
}

describe("epsToSvg", () => {
  test("uses the DSC bounding box and flips the page's y axis", () => {
    const { svg } = epsToSvg(eps("10 10 moveto 90 10 lineto 90 90 lineto closepath fill", "5 6 105 206"));
    expect(svg).toContain('viewBox="5 6 100 200"');
    expect(svg).toContain('matrix(1 0 0 -1 0 212)');
  });

  test("runs procedures, loops and stack operators", () => {
    // /sq draws a square from x y s; the loop places three of them; roll/exch must keep operands in order.
    const body = "/sq { /s exch def /y exch def /x exch def x y moveto s 0 rlineto 0 s rlineto s neg 0 rlineto closepath } def\n"
      + "0 20 40 { 10 20 3 -1 roll sq fill } for";
    const d = pathData(epsToSvg(eps(body)).svg);
    expect(d.length).toBe(3);
    // 2nd iteration: s = 20 (loop value), after the roll y = 20 and x = 10 (operands keep their order)
    expect(d[1]).toBe("M 10 20 L 30 20 L 30 40 L 10 40 Z");
  });

  test("transforms: translate/scale/rotate compose in PostScript order", () => {
    const { svg } = epsToSvg(eps("10 0 translate 2 2 scale 90 rotate 1 0 moveto 2 0 lineto stroke"));
    // (1,0) -> rotate 90 -> (0,1) -> scale 2 -> (0,2) -> translate -> (10,2)
    expect(pathData(svg)[0]).toStartWith("M 10 2 L 10 4");
  });

  test("clip is scoped by gsave/grestore and shared by consecutive shapes", () => {
    const body = "gsave 0 0 50 50 rectclip 0 0 100 100 rectfill 10 10 20 20 rectfill grestore 60 60 10 10 rectfill";
    const { svg } = epsToSvg(eps(body));
    expect(svg.match(/<clipPath /g)?.length).toBe(1);
    expect(svg.match(/<g clip-path=/g)?.length).toBe(1);               // the two clipped shapes share one group
    expect(svg).toContain("</g><path");                                // the unclipped shape follows outside of it
  });

  test("arcto rounds the corner with a tangent arc", () => {
    const { svg } = epsToSvg(eps("0 0 moveto 100 0 100 100 20 arcto 4 { pop } repeat 100 100 lineto stroke"));
    expect(pathData(svg)[0]).toMatch(/L 80 0 C/);   // line to the first tangent point, then a bezier arc
  });

  test("falls back to the drawing's extents without a bounding box", () => {
    const { bbox } = epsToSvg("%!PS\n20 30 moveto 120 30 lineto 120 80 lineto stroke");
    expect(bbox[0]).toBeLessThan(20);
    expect(bbox[2]).toBeGreaterThan(120);
    expect(bbox[3]).toBeGreaterThan(80);
  });

  test("keeps going after an operator error and reports unknown operators", () => {
    const { svg, warnings } = epsToSvg(eps("frobnicate pop 10 10 moveto 50 50 lineto stroke"));
    expect(pathData(svg).length).toBe(1);
    expect(warnings).toContain("unknown operator: frobnicate");
  });

  test("a program that draws nothing fails with a reason code", () => {
    expect(failure(() => epsToSvg(eps("/Helvetica findfont 12 scalefont setfont 10 10 moveto (hi) show"))).code).toBe("eEmpty");
    expect(failure(() => epsToSvg(eps("/x currentfile /FlateDecode filter def"))).code).toBe("eCompressed");
    expect(failure(() => epsToSvg(eps("{ } loop"))).code).toBe("eSlow");
  });
});


interface ZipSource { name: string; data: Uint8Array; method?: 0 | 8; flags?: number }
// Minimal ZIP writer for the tests (CRC left at 0: the reader never checks it).
function makeZip(files: ZipSource[]): Uint8Array {
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = text(f.name), method = f.method ?? 8, body = method === 8 ? new Uint8Array(deflateRawSync(f.data)) : f.data;
    const local = new Uint8Array(30 + name.length), ldv = new DataView(local.buffer);
    ldv.setUint32(0, 0x04034b50, true); ldv.setUint16(6, f.flags ?? 0, true); ldv.setUint16(8, method, true);
    ldv.setUint32(18, body.length, true); ldv.setUint32(22, f.data.length, true); ldv.setUint16(26, name.length, true);
    local.set(name, 30);
    const cen = new Uint8Array(46 + name.length), cdv = new DataView(cen.buffer);
    cdv.setUint32(0, 0x02014b50, true); cdv.setUint16(8, f.flags ?? 0, true); cdv.setUint16(10, method, true);
    cdv.setUint32(20, body.length, true); cdv.setUint32(24, f.data.length, true); cdv.setUint16(28, name.length, true); cdv.setUint32(42, offset, true);
    cen.set(name, 46);
    parts.push(local, body); central.push(cen);
    offset += local.length + body.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0), eocd = new Uint8Array(22), edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true); edv.setUint16(8, files.length, true); edv.setUint16(10, files.length, true);
  edv.setUint32(12, cdSize, true); edv.setUint32(16, offset, true);
  const all = [...parts, ...central, eocd], out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) { out.set(p, at); at += p.length; }
  return out;
}

describe("zip archives", () => {
  const svg = text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M1 1L9 9"/></svg>');
  const archive = makeZip([
    { name: "pages/", data: new Uint8Array(0), method: 0 },
    { name: "pages/cat.svg", data: svg },
    { name: "pages/dog.eps", data: text(eps("0 0 moveto 9 9 lineto stroke")), method: 0 },
    { name: "notes é.txt", data: text("hello") },
  ]);

  test("is detected and listed with folders and sizes", () => {
    expect(sniff(archive)).toBe("zip");
    const entries = readZip(archive);
    expect(entries.map(e => e.name)).toEqual(["pages/", "pages/cat.svg", "pages/dog.eps", "notes é.txt"]);
    expect(entries.map(e => e.dir)).toEqual([true, false, false, false]);
    expect(entries[1]?.size).toBe(svg.length);
  });

  test("extracts deflated and stored entries byte for byte", async () => {
    const [, cat, dog] = readZip(archive);
    expect(cat && new TextDecoder().decode(await inflateEntry(archive, cat, 1e6))).toBe(new TextDecoder().decode(svg));
    expect(dog && new TextDecoder().decode(await inflateEntry(archive, dog, 1e6))).toContain("%%BoundingBox");
  });

  test("refuses entries over the size limit, declared or real", async () => {
    const big = makeZip([{ name: "big.svg", data: new Uint8Array(100000) }]);
    const [entry] = readZip(big);
    if (!entry) throw new Error("no entry");
    await expect(inflateEntry(big, entry, 1000)).rejects.toMatchObject({ code: "eSize" });
    // A zip bomb lies about its size: the limit must hold for the data that actually comes out.
    const liar: ZipEntry = { ...entry, size: 10 };
    await expect(inflateEntry(big, liar, 1000)).rejects.toMatchObject({ code: "eSize" });
  });

  test("flags encrypted entries and rejects non-archives", async () => {
    const enc = makeZip([{ name: "secret.svg", data: svg, flags: 1 }]);
    const [entry] = readZip(enc);
    expect(entry?.encrypted).toBe(true);
    if (entry) await expect(inflateEntry(enc, entry, 1e6)).rejects.toMatchObject({ code: "eZip" });
    expect(failure(() => readZip(text("PK\x03\x04 but nothing else"))).code).toBe("eZip");
  });
});

describe("file detection", () => {
  test("recognises SVG and EPS and rejects everything else", () => {
    expect(sniff(text('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe("svg");
    expect(sniff(text("  <svg viewBox='0 0 1 1'/>"))).toBe("svg");
    expect(sniff(text("%!PS-Adobe-3.0 EPSF-3.0\n"))).toBe("eps");
    expect(sniff(text("<html><body>not a drawing</body></html>"))).toBeNull();
    expect(sniff(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
  });

  test("unwraps the PostScript section of a DOS EPS binary file", () => {
    const ps = text(eps("0 0 moveto 10 10 lineto stroke"));
    const head = new Uint8Array(30);
    head.set([0xc5, 0xd0, 0xd3, 0xc6]);
    const dv = new DataView(head.buffer);
    dv.setUint32(4, 30, true); dv.setUint32(8, ps.length, true);
    const file = new Uint8Array(30 + ps.length + 16);   // 16 bytes of trailing preview data must be ignored
    file.set(head); file.set(ps, 30);
    expect(sniff(file)).toBe("eps");
    expect(extractEps(file)).toBe(new TextDecoder().decode(ps));
  });
});
