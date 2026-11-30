#!/usr/bin/env bun
// Pushes the store listing in android/store/<language>/ to Google Play: texts, icon, feature graphic, phone screenshots, contact details.
//   bun android/play-listing.ts [--lang de-DE] [--email you@example.com] [--website https://...] [--dry-run]
// Files per language: title.txt (<= 30 chars), short.txt (<= 80), full.txt (<= 4000), icon-512.png (512x512),
//   feature-graphic-1024x500.png, phone-<n>.png (2..8 files, each side 320..3840 px, long side <= 2x the short side).
// Everything is replaced, not merged: re-running with unchanged files is a no-op. --dry-run validates the edit and discards it.
// The contact email is required by Play before an app can be published; pass --email or set PLAY_CONTACT_EMAIL.
// What this API cannot do (content rating, data safety, target audience, privacy-policy URL, app access, ads, ...) stays in Play Console.
import { readdir } from "node:fs/promises";
import { connect, json } from "./play-api.ts";

process.chdir(import.meta.dir);
const args = process.argv.slice(2);
const opt = (n: string, d: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? (args[i + 1] ?? d) : d; };
const lang = opt("lang", "de-DE");
const email = opt("email", process.env.PLAY_CONTACT_EMAIL ?? "");
const website = opt("website", "https://lordvlad.github.io/draw/");
const dryRun = args.includes("--dry-run");
const dir = `store/${lang}`;

const text = async (f: string) => (await Bun.file(`${dir}/${f}`).text()).replace(/\n+$/, "");
const title = await text("title.txt"), shortDescription = await text("short.txt"), fullDescription = await text("full.txt");
const limits: [string, string, number][] = [["title", title, 30], ["short description", shortDescription, 80], ["full description", fullDescription, 4000]];
for (const [what, value, max] of limits) if ([...value].length > max || value.length === 0) throw new Error(`${what} must be 1..${max} characters, is ${[...value].length}`);

/** Width and height from a PNG's IHDR chunk. */
async function pngSize(path: string): Promise<[number, number]> {
  const b = Buffer.from(await Bun.file(path).slice(0, 24).arrayBuffer());
  if (b.subarray(1, 4).toString() !== "PNG") throw new Error(`${path} is not a PNG`);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}
const files = (await readdir(dir)).sort();
const phones = files.filter(f => /^phone-\d+\.png$/.test(f));
const images: [string, string[]][] = [["icon", ["icon-512.png"]], ["featureGraphic", ["feature-graphic-1024x500.png"]], ["phoneScreenshots", phones]];
if (phones.length < 2 || phones.length > 8) throw new Error(`need 2..8 phone screenshots, found ${phones.length}`);
for (const [, names] of images) for (const n of names) {
  const [w, h] = await pngSize(`${dir}/${n}`);
  const ok = n.startsWith("icon") ? w === 512 && h === 512 : n.startsWith("feature") ? w === 1024 && h === 500
    : Math.min(w, h) >= 320 && Math.max(w, h) <= 3840 && Math.max(w, h) <= 2 * Math.min(w, h);
  if (!ok) throw new Error(`${n} has unsupported size ${w}x${h}`);
}

const { api, upload, call } = await connect();
const edit = await call<{ id: string }>("POST", `${api}/edits`, "{}", json);
const e = `${api}/edits/${edit.id}`;
try {
  await call("PATCH", `${e}/details`, JSON.stringify({ contactWebsite: website, ...(email ? { contactEmail: email } : {}) }), json);
  console.log(`details: website ${website}${email ? `, email ${email}` : " (no contact email given)"}`);
  await call("PUT", `${e}/listings/${lang}`, JSON.stringify({ language: lang, title, shortDescription, fullDescription }), json);
  console.log(`listing ${lang}: "${title}" / ${[...shortDescription].length}-char short / ${[...fullDescription].length}-char full description`);
  for (const [type, names] of images) {
    await call("DELETE", `${e}/listings/${lang}/${type}`);
    for (const n of names) {
      await call("POST", `${upload}/edits/${edit.id}/listings/${lang}/${type}?uploadType=media`, new Uint8Array(await Bun.file(`${dir}/${n}`).arrayBuffer()), { "content-type": "image/png" });
      console.log(`  ${type}: ${n}`);
    }
  }
  if (dryRun) {
    await call("POST", `${e}:validate`);
    console.log("dry run: Play accepts this edit; nothing committed");
    await call("DELETE", e);
  } else {
    await call("POST", `${e}:commit`);
    console.log("committed");
  }
} catch (err) {
  await call("DELETE", e).catch(() => {});
  throw err;
}
