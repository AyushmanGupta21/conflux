// Writes `latest.json`, the update manifest tauri-plugin-updater fetches, for a signed NSIS build.
//
//   node scripts/updater-manifest.mjs --version 1.2.3 --installer <setup.exe> --url <download url> --out latest.json
//
// The signature is the minisign signature the Tauri CLI wrote next to the installer
// (`<setup.exe>.sig`, made with TAURI_SIGNING_PRIVATE_KEY). The app verifies it against the
// embedded public key before installing anything; a missing signature is an error.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const [version, installer, url, out] = ["--version", "--installer", "--url", "--out"].map(arg);
if (!version || !installer || !url || !out) {
  console.error("usage: updater-manifest.mjs --version <v> --installer <setup.exe> --url <https url> --out <file>");
  process.exit(1);
}
if (!url.startsWith("https://")) {
  console.error("updater-manifest: the download url must be https");
  process.exit(1);
}
const sigFile = `${installer}.sig`;
if (!existsSync(sigFile)) {
  console.error(`updater-manifest: ${sigFile} is missing (build with createUpdaterArtifacts and TAURI_SIGNING_PRIVATE_KEY)`);
  process.exit(1);
}

const manifest = {
  version,
  notes: `CONFLUX ${version}`,
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": { signature: readFileSync(sigFile, "utf8").trim(), url },
  },
};
writeFileSync(out, JSON.stringify(manifest, null, 2));
console.log(`updater-manifest: wrote ${out} for ${version}`);
