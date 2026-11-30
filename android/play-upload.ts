#!/usr/bin/env bun
// Uploads android/dist/draw.aab to Google Play through the Publishing API and puts it on a track.
//   bun android/play-upload.ts [--track internal|alpha|beta|production] [--status draft|completed] [--fraction 0.2] [--notes "text"] [--aab path] [--dry-run]
// Tracks: internal = internal testing, alpha = closed testing, beta = OPEN testing, production.
// Credentials and API plumbing: see play-api.ts. Other env: RELEASE_NOTES (used when --notes is absent; Play allows 500 characters).
// The app must already exist in Play Console. Play only accepts DRAFT releases until the app has been published once; when it
// rejects a non-draft release for that reason this script says so and retries as a draft instead of failing.
// --fraction f (0 < f < 1) turns a "completed" release into a staged rollout to that share of users.
// --dry-run does everything except commit: it asks Play to validate the edit, prints the answer and discards the edit. Use it to
// check that a track (e.g. open testing) is ready; a track whose setup is incomplete fails at the track assignment.
import { connect, json } from "./play-api.ts";

process.chdir(import.meta.dir);
const args = process.argv.slice(2);
const opt = (n: string, d: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? (args[i + 1] ?? d) : d; };
const track = opt("track", "internal");
const requested = opt("status", "draft");
const fraction = Number(opt("fraction", "0"));
const dryRun = args.includes("--dry-run");
const notes = [...opt("notes", process.env.RELEASE_NOTES ?? "").trim()].slice(0, 500).join("");
const aabPath = opt("aab", "dist/draw.aab");
const promote = opt("version-code", ""); // promote an already uploaded build to the track instead of uploading the aab
if (!["draft", "completed"].includes(requested)) throw new Error(`--status must be draft or completed, got ${requested}`);
if (fraction !== 0 && !(fraction > 0 && fraction < 1)) throw new Error(`--fraction must be between 0 and 1, got ${fraction}`);

const { api, upload, call } = await connect();

/** One edit: upload the bundle, put it on the track with the given status, commit (or validate and discard with --dry-run). */
async function release(status: "draft" | "completed"): Promise<void> {
  const edit = await call<{ id: string }>("POST", `${api}/edits`, "{}", json);
  console.log(`edit ${edit.id} opened`);
  try {
    let bundle: { versionCode: number; sha256?: string };
    if (promote) {
      bundle = { versionCode: Number(promote) };
      console.log(`promoting existing versionCode ${promote} (no upload)`);
    } else {
      const aab = Bun.file(aabPath);
      console.log(`uploading ${aabPath} (${(aab.size / 1024).toFixed(1)} KB)...`);
      bundle = await call<{ versionCode: number; sha256: string }>("POST", `${upload}/edits/${edit.id}/bundles?uploadType=media`,
        new Uint8Array(await aab.arrayBuffer()), { "content-type": "application/octet-stream" });
      console.log(`uploaded: versionCode ${bundle.versionCode}, sha256 ${bundle.sha256}`);
    }
    const staged = status === "completed" && fraction > 0;
    const entry = { name: `${bundle.versionCode}`, versionCodes: [String(bundle.versionCode)], status: staged ? "inProgress" : status,
      ...(staged ? { userFraction: fraction } : {}),
      ...(notes ? { releaseNotes: [{ language: opt("notes-lang", "de-DE"), text: notes }] } : {}) };
    await call("PUT", `${api}/edits/${edit.id}/tracks/${track}`, JSON.stringify({ track, releases: [entry] }), json);
    console.log(`assigned to track "${track}" as ${entry.status}${staged ? ` (${fraction * 100}% rollout)` : ""} release`);
    if (dryRun) {
      await call("POST", `${api}/edits/${edit.id}:validate`);
      console.log("dry run: Play accepts this edit; nothing committed");
      await call("DELETE", `${api}/edits/${edit.id}`);
      return;
    }
    await call("POST", `${api}/edits/${edit.id}:commit`);
    console.log("committed");
  } catch (e) {
    await call("DELETE", `${api}/edits/${edit.id}`).catch(() => {});
    throw e;
  }
}

try {
  await release(requested);
} catch (e) {
  if (requested === "draft" || !/draft app/i.test(String(e))) throw e;
  console.log("::warning::Play only accepts draft releases until the app has been published once; retrying as a draft. Finish the release in Play Console.");
  await release("draft");
}
