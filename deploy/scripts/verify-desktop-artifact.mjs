// Final gate on one platform's build folder before desktop-build.yml uploads it as an Actions artifact.
// Re-derives everything from the bytes on disk and refuses (exit 1) unless:
//   - the folder holds exactly the expected files for this platform/version/arch (strict file names),
//   - installer.json names that installer, with the expected platform, version and arch,
//   - its sizeBytes equals the real size and is plausible (1 MiB .. 1 GiB),
//   - its sha256 equals the real SHA-256,
//   - the updater package's minisign signature verifies against WORKFOLIO_UPDATER_PUBKEY and is bound to VERSION
//     (the same check the API makes at publish time and the desktop updater makes before installing).
// Version and CPU architecture INSIDE the installer are checked earlier from the bytes (hdiutil/lipo on macOS,
// verify-windows-installer.ps1 on Windows). Tested by verify-desktop-artifact.test.mjs.
// Usage: PLATFORM=windows|macos VERSION=x.y.z ARCH=x86_64|aarch64|universal WORKFOLIO_UPDATER_PUBKEY=... node verify-desktop-artifact.mjs <dir>
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePublicKey, verifySignature } from "../../apps/api/src/desktop-updates/minisign.ts";

const MIN = 1 << 20, MAX = 1 << 30;

/** The file names one platform's build must produce: [installer, signed updater package]. */
export function expectedFiles(platform, version, arch) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`bad version ${version}`);
  if (platform === "windows" && arch === "x86_64") {
    const exe = `insight-workfolio_${version}_windows-x86_64-setup.exe`;
    return [exe, exe]; // the NSIS installer is also the updater package
  }
  if (platform === "macos" && (arch === "universal" || arch === "aarch64")) {
    return [`insight-workfolio_${version}_macos-${arch}.dmg`, `insight-workfolio_${version}_darwin-${arch}.app.tar.gz`];
  }
  throw new Error(`unsupported platform/arch ${platform}/${arch}`);
}

export function verifyArtifact(dir, { platform, version, arch, pubkey }) {
  const [installer, updater] = expectedFiles(platform, version, arch);
  const want = [...new Set([installer, updater, `${updater}.sig`, "installer.json"])].sort();
  const got = readdirSync(dir).sort();
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`files ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);

  const meta = JSON.parse(readFileSync(join(dir, "installer.json"), "utf8"));
  for (const [k, v] of Object.entries({ platform, version, arch, file: installer })) {
    if (meta[k] !== v) throw new Error(`installer.json ${k} is ${JSON.stringify(meta[k])}, expected ${JSON.stringify(v)}`);
  }
  const bytes = readFileSync(join(dir, installer));
  if (meta.sizeBytes !== bytes.length) throw new Error(`installer.json sizeBytes ${meta.sizeBytes}, file is ${bytes.length}`);
  if (bytes.length < MIN || bytes.length > MAX) throw new Error(`${installer} is ${bytes.length} bytes, outside 1 MiB..1 GiB`);
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (!/^[0-9a-f]{64}$/.test(meta.sha256 ?? "") || meta.sha256 !== sha) throw new Error(`installer.json sha256 ${meta.sha256}, file is ${sha}`);

  if (!pubkey) throw new Error("WORKFOLIO_UPDATER_PUBKEY is not set");
  const pkg = updater === installer ? bytes : readFileSync(join(dir, updater));
  const signed = verifySignature(parsePublicKey(pubkey), readFileSync(join(dir, `${updater}.sig`), "utf8"), {
    blake2b: createHash("blake2b512").update(pkg).digest(),
  });
  if (signed !== version) throw new Error(`${updater}.sig is bound to version ${signed}, expected ${version}`);
  return { file: installer, sizeBytes: bytes.length, sha256: sha };
}

if (import.meta.main) {
  const e = process.env;
  try {
    const r = verifyArtifact(process.argv[2], { platform: e.PLATFORM, version: e.VERSION, arch: e.ARCH, pubkey: e.WORKFOLIO_UPDATER_PUBKEY });
    console.log(`verified: ${r.file} ${r.sizeBytes} bytes sha256 ${r.sha256}; updater signature valid for ${e.VERSION}`);
  } catch (err) {
    console.error(`::error::artifact verification failed: ${err.message}`);
    process.exit(1);
  }
}
