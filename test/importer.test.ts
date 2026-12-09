import { describe, expect, test } from "bun:test";
import "../public/importer.js";

interface ConvertResult { svg: string; warnings: string[]; bbox: number[] }
interface CodedError extends Error { code?: string }
interface Importer {
  epsToSvg(text: string): ConvertResult;
  extractEps(bytes: Uint8Array): string;
  sniff(bytes: Uint8Array): "svg" | "eps" | null;
}

// importer.js is a classic browser script that registers itself as a global.
declare global { var MalenImport: Importer; }
const { epsToSvg, extractEps, sniff } = globalThis.MalenImport;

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
