// node --test deploy/scripts/verify-desktop-artifact.test.mjs
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyArtifact } from "./verify-desktop-artifact.mjs";

/** A throwaway minisign key pair in the Tauri format (same construction as apps/api/test/minisign.test.ts). */
function keyPair(idHex) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const id = Buffer.from(idHex, "hex");
  const raw = Buffer.concat([Buffer.from("Ed"), id, Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")]);
  const pubkey = Buffer.from(`untrusted comment: test key\n${raw.toString("base64")}\n`).toString("base64");
  const signFile = (bytes, version) => {
    const sig = sign(null, createHash("blake2b512").update(bytes).digest(), privateKey);
    const trusted = `timestamp:1\tfile:x\tversion:${version}`;
    const global = sign(null, Buffer.concat([sig, Buffer.from(trusted)]), privateKey);
    return Buffer.from(`untrusted comment: sig\n${Buffer.concat([Buffer.from("ED"), id, sig]).toString("base64")}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`).toString("base64");
  };
  return { pubkey, signFile };
}

const K = keyPair("0102030405060708");
const V = "0.3.0";
const sha = (b) => createHash("sha256").update(b).digest("hex");

/** A build folder exactly as desktop-build.yml leaves it; `mut` edits it before writing. */
function build(platform, arch, mut = (f) => f) {
  const dir = mkdtempSync(join(tmpdir(), "wf-artifact-"));
  const installerBytes = Buffer.alloc(2 << 20, platform);
  let files = {};
  let file;
  if (platform === "windows") {
    file = `insight-workfolio_${V}_windows-x86_64-setup.exe`;
    files[file] = installerBytes;
    files[`${file}.sig`] = K.signFile(installerBytes, V);
  } else {
    file = `insight-workfolio_${V}_macos-${arch}.dmg`;
    const tgz = Buffer.from("app bundle");
    files[file] = installerBytes;
    files[`insight-workfolio_${V}_darwin-${arch}.app.tar.gz`] = tgz;
    files[`insight-workfolio_${V}_darwin-${arch}.app.tar.gz.sig`] = K.signFile(tgz, V);
  }
  files["installer.json"] = JSON.stringify({ platform, file, version: V, arch, sizeBytes: installerBytes.length, sha256: sha(installerBytes), commit: "c" });
  files = mut(files);
  for (const [n, b] of Object.entries(files)) writeFileSync(join(dir, n), b);
  return dir;
}
const meta = (f, patch) => ({ ...f, "installer.json": JSON.stringify({ ...JSON.parse(f["installer.json"]), ...patch }) });

function check(platform, arch, mut, opts = {}) {
  const dir = build(platform, arch, mut);
  try {
    return verifyArtifact(dir, { platform, version: V, arch, pubkey: K.pubkey, ...opts });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("accepts a correct Windows and macOS (universal and aarch64) build", () => {
  assert.equal(check("windows", "x86_64").file, `insight-workfolio_${V}_windows-x86_64-setup.exe`);
  assert.equal(check("macos", "universal").sizeBytes, 2 << 20);
  assert.match(check("macos", "aarch64").sha256, /^[0-9a-f]{64}$/);
});

test("refuses wrong or extra file names", () => {
  assert.throws(() => check("windows", "x86_64", (f) => ({ ...f, "stray.exe": "x" })), /files/);
  assert.throws(() => check("windows", "x86_64", ({ [`insight-workfolio_${V}_windows-x86_64-setup.exe.sig`]: _, ...f }) => f), /files/);
  assert.throws(() => check("macos", "universal", ({ "installer.json": _, ...f }) => f), /files/);
});

test("refuses metadata that disagrees with the build", () => {
  assert.throws(() => check("windows", "x86_64", (f) => meta(f, { version: "0.2.9" })), /version/);
  assert.throws(() => check("windows", "x86_64", (f) => meta(f, { arch: "aarch64" })), /arch/);
  assert.throws(() => check("windows", "x86_64", (f) => meta(f, { platform: "macos" })), /platform/);
  assert.throws(() => check("windows", "x86_64", (f) => meta(f, { sizeBytes: 5 })), /sizeBytes/);
  assert.throws(() => check("windows", "x86_64", (f) => meta(f, { sha256: "0".repeat(64) })), /sha256/);
  assert.throws(() => check("macos", "universal", (f) => meta(f, { file: `insight-workfolio_${V}_macos-aarch64.dmg` })), /file/);
});

test("refuses an implausibly small installer", () => {
  const tiny = Buffer.from("tiny");
  const exe = `insight-workfolio_${V}_windows-x86_64-setup.exe`;
  assert.throws(() => check("windows", "x86_64", (f) => meta({ ...f, [exe]: tiny, [`${exe}.sig`]: K.signFile(tiny, V) }, { sizeBytes: 4, sha256: sha(tiny) })), /outside 1 MiB/);
});

test("refuses a missing, foreign, stale or mismatched updater signature", () => {
  const exe = `insight-workfolio_${V}_windows-x86_64-setup.exe`;
  assert.throws(() => check("windows", "x86_64", undefined, { pubkey: "" }), /WORKFOLIO_UPDATER_PUBKEY/);
  assert.throws(() => check("windows", "x86_64", undefined, { pubkey: keyPair("0909090909090909").pubkey }), /Signed with key/);
  assert.throws(() => check("windows", "x86_64", (f) => ({ ...f, [`${exe}.sig`]: K.signFile(f[exe], "0.2.9") })), /bound to version 0.2.9/);
  assert.throws(() => check("windows", "x86_64", (f) => ({ ...f, [`${exe}.sig`]: K.signFile(Buffer.from("other"), V) })), /does not match the file/);
  const tgz = `insight-workfolio_${V}_darwin-universal.app.tar.gz`;
  assert.throws(() => check("macos", "universal", (f) => ({ ...f, [tgz]: Buffer.from("tampered") })), /does not match the file/);
});

test("refuses unsupported platform/arch and bad versions", () => {
  assert.throws(() => check("windows", "aarch64"), /unsupported/);
  assert.throws(() => check("linux", "x86_64"), /unsupported/);
  assert.throws(() => verifyArtifact("/nonexistent", { platform: "windows", version: "v1", arch: "x86_64", pubkey: K.pubkey }), /bad version/);
});
