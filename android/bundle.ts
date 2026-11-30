#!/usr/bin/env bun
// Android App Bundle (.aab) for Google Play, Gradle-free: aapt2 (proto) + javac + d8/R8 + bundletool + jarsigner.
// Output: android/dist/draw.aab (not in build/: build.ts wipes that directory), signed with the UPLOAD key (Play re-signs the APKs it serves with its own app-signing key).
//
// Needs: Android SDK at $ANDROID_HOME (default /data/android-sdk) with a platform >= 36 and build-tools >= 36;
//        bundletool-all jar ($BUNDLETOOL, default $ANDROID_HOME/bundletool/bundletool-all-<version>.jar, downloaded if missing).
// Env:   APP_VERSION_CODE   Play versionCode, must grow with every upload (default 1; CI: 100 + workflow run number)
//        APP_VERSION_NAME   user-visible versionName (default 1.<versionCode>; CI: the tag without its leading "v")
//        UPLOAD_KEYSTORE    default android/draw-upload.keystore (created on first run)
//        UPLOAD_KEY_ALIAS   default draw-upload
//        UPLOAD_KEY_PASSWORD  store and key password; default: read from android/upload-key.txt (written when the key is created)
import { $ } from "bun";
import { rm, mkdir, readdir, cp } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

process.chdir(import.meta.dir);
$.throws(true);

const sdk = process.env.ANDROID_HOME ?? "/data/android-sdk";
const BUNDLETOOL_VERSION = "1.18.3";
const bundletool = process.env.BUNDLETOOL ?? `${sdk}/bundletool/bundletool-all-${BUNDLETOOL_VERSION}.jar`;
const version = process.env.APP_VERSION_CODE ?? "1";
const versionName = process.env.APP_VERSION_NAME ?? `1.${version}`;
const TARGET_SDK = 36; // Play requires API 36+ for new apps and updates since 2026-08-31
const MIN_SDK = 26;
const name = "draw";
const pkg = "com.github.lordvlad.draw";

/** Stable `<prefix><n>...` directory with n >= min, closest to min (newest minor first): the bundle is built against the SDK it targets, never a beta. */
async function pick(dir: string, re: RegExp, min: number): Promise<string> {
  const found = (await readdir(dir)).map(d => ({ d, m: re.exec(d) })).filter(x => x.m && Number(x.m[1]) >= min && !/alpha|beta|rc|preview/i.test(x.d));
  found.sort((a, b) => Number(a.m![1]) - Number(b.m![1]) || b.d.localeCompare(a.d, undefined, { numeric: true }));
  if (!found.length) throw new Error(`no stable entry matching ${re} >= ${min} in ${dir}`);
  return `${dir}/${found[0]!.d}`;
}
const platform = await pick(`${sdk}/platforms`, /^android-(\d+)/, TARGET_SDK);
const bt = await pick(`${sdk}/build-tools`, /^(\d+)\./, TARGET_SDK);
const jar = `${platform}/android.jar`;
console.log(`platform ${platform.split("/").pop()}, build-tools ${bt.split("/").pop()}, versionCode ${version}`);

if (!(await Bun.file(bundletool).exists())) {
  console.log(`Downloading bundletool ${BUNDLETOOL_VERSION}...`);
  await mkdir(dirname(bundletool), { recursive: true });
  await $`curl -fsSL -o ${bundletool} https://github.com/google/bundletool/releases/download/${BUNDLETOOL_VERSION}/bundletool-all-${BUNDLETOOL_VERSION}.jar`;
}

// ---- upload key
const ks = process.env.UPLOAD_KEYSTORE ?? `${import.meta.dir}/${name}-upload.keystore`;
const alias = process.env.UPLOAD_KEY_ALIAS ?? `${name}-upload`;
const keyFile = `${import.meta.dir}/upload-key.txt`;
let password = process.env.UPLOAD_KEY_PASSWORD;
if (!(await Bun.file(ks).exists())) {
  // Play rejects a bundle signed with any key other than the registered upload key, so never invent one in CI.
  if (process.env.CI) throw new Error(`upload keystore ${ks} not found: set the PLAY_UPLOAD_KEYSTORE_B64 and PLAY_UPLOAD_KEY_PASSWORD secrets`);
  if (password) throw new Error(`UPLOAD_KEY_PASSWORD is set but ${ks} does not exist`);
  password = randomBytes(18).toString("base64url");
  console.log(`Creating upload keystore ${ks} (keep it and ${keyFile} safe: losing them means a support request to reset the upload key)`);
  await $`keytool -genkeypair -keystore ${ks} -storetype PKCS12 -storepass ${password} -keypass ${password} -alias ${alias} -dname ${"CN=" + name + " upload key"} -keyalg RSA -keysize 4096 -validity 10000`.quiet();
  await Bun.write(keyFile, `keystore: ${ks}\nalias: ${alias}\npassword: ${password}\n`);
}
if (!password) {
  const m = /^password: (.+)$/m.exec(await Bun.file(keyFile).text().catch(() => ""));
  if (!m) throw new Error(`set UPLOAD_KEY_PASSWORD (no password found in ${keyFile})`);
  password = m[1]!;
}

// ---- build
console.log("Cleaning build directory...");
await rm("build/aab", { recursive: true, force: true });
await mkdir("build/aab/classes", { recursive: true });
await mkdir("dist", { recursive: true });
await rm("assets", { recursive: true, force: true });
// Bundle the web app. sw.js, the APK itself and docs are left out: the WebView serves the assets directly.
await cp("../public", "assets", { recursive: true, filter: src => !/(sw\.js|guide\.html|\.apk|\.md)$/.test(src) });

console.log("Compiling resources (proto format)...");
await $`${bt}/aapt2 compile --dir res -o build/aab/res.zip`;
await $`${bt}/aapt2 link --proto-format -I ${jar} --manifest AndroidManifest.xml -A assets --min-sdk-version ${MIN_SDK} --target-sdk-version ${TARGET_SDK} --version-code ${version} --version-name ${versionName} -o build/aab/base-proto.apk build/aab/res.zip --java build/aab/gen`;

console.log("Compiling Java and dexing...");
await $`javac --release 11 -g -cp ${jar} -d build/aab/classes src/com/github/lordvlad/draw/MainActivity.java build/aab/gen/com/github/lordvlad/draw/R.java`;
const classes = (await Array.fromAsync(new Bun.Glob("com/github/lordvlad/draw/*.class").scan({ cwd: "build/aab/classes" }))).map(f => `build/aab/classes/${f}`);
// The build-tools d8 can crash on very new JDKs, so prefer the standalone R8 jar when present.
if (await Bun.file(`${sdk}/r8.jar`).exists()) await $`java -cp ${sdk}/r8.jar com.android.tools.r8.D8 --release --min-api ${MIN_SDK} --lib ${jar} --output build/aab ${classes}`;
else await $`${bt}/d8 --release --min-api ${MIN_SDK} --lib ${jar} --output build/aab ${classes}`;

console.log("Assembling base module...");
await mkdir("build/aab/module/manifest", { recursive: true });
await mkdir("build/aab/module/dex", { recursive: true });
await $`unzip -q -o build/aab/base-proto.apk -d build/aab/module`;
await $`mv build/aab/module/AndroidManifest.xml build/aab/module/manifest/AndroidManifest.xml`;
await $`cp build/aab/classes.dex build/aab/module/dex/classes.dex`;
await $`cd build/aab/module && zip -q -r -X ../base.zip .`;

console.log("Building bundle...");
await rm(`dist/${name}.aab`, { force: true });
await $`java -jar ${bundletool} build-bundle --modules=build/aab/base.zip --output=build/aab/unsigned.aab`;
await $`cp build/aab/unsigned.aab dist/${name}.aab`;
await $`jarsigner -keystore ${ks} -storepass:env UPLOAD_KEY_PASSWORD -keypass:env UPLOAD_KEY_PASSWORD -digestalg SHA-256 -sigalg SHA256withRSA dist/${name}.aab ${alias}`.env({ ...process.env, UPLOAD_KEY_PASSWORD: password }).quiet();

// ---- verify
console.log("Verifying...");
await $`java -jar ${bundletool} validate --bundle=dist/${name}.aab`.quiet();
await $`jarsigner -verify dist/${name}.aab`.quiet();
const manifest = await $`java -jar ${bundletool} dump manifest --bundle=dist/${name}.aab`.text();
const attr = (n: string) => new RegExp(`${n}="([^"]*)"`).exec(manifest)?.[1];
if (attr("package") !== pkg) throw new Error(`unexpected package ${attr("package")}`);
if (attr("android:targetSdkVersion") !== String(TARGET_SDK)) throw new Error(`unexpected targetSdkVersion ${attr("android:targetSdkVersion")}`);
if (/debuggable/.test(manifest)) throw new Error("bundle is debuggable");
const fingerprint = (await $`keytool -list -v -keystore ${ks} -storepass:env UPLOAD_KEY_PASSWORD -alias ${alias}`.env({ ...process.env, UPLOAD_KEY_PASSWORD: password }).text()).match(/SHA256: (.+)/)?.[1];
const aab = Bun.file(`dist/${name}.aab`);
console.log(`\nSuccess! android/dist/${name}.aab ${(aab.size / 1024).toFixed(1)} KB`);
console.log(`  package ${pkg}, versionCode ${attr("android:versionCode")}, versionName ${attr("android:versionName")}, minSdk ${attr("android:minSdkVersion")}, targetSdk ${attr("android:targetSdkVersion")}`);
console.log(`  upload key SHA-256: ${fingerprint}`);
