// Writes the Tauri config overlay for a release build (`tauri build --config <file>`).
//
//   node scripts/release-config.mjs --version 1.2.3 --out <file>
//     [--thumbprint <cert sha1>]                 Authenticode-sign the app and installer
//     [--updater-pubkey <minisign public key>]   embed the updater key and enable updater
//     [--updater-endpoint <url>]                 artifacts (needs TAURI_SIGNING_PRIVATE_KEY)
//
// Nothing secret goes into the overlay: signing uses a certificate already imported into the
// runner's store (by thumbprint), and the updater private key is read by the Tauri CLI from
// TAURI_SIGNING_PRIVATE_KEY. Fails closed: an updater key without an endpoint (or the private
// key) is an error, never a half-configured updater.
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
};
const fail = (msg) => {
  console.error(`release-config: ${msg}`);
  process.exit(1);
};

const version = arg("--version");
const out = arg("--out");
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) fail(`invalid --version ${version ?? "(missing)"}`);
if (!out) fail("missing --out");

const overlay = { version, bundle: { windows: {} } };

const thumbprint = arg("--thumbprint");
if (thumbprint) {
  if (!/^[0-9A-Fa-f]{40}$/.test(thumbprint)) fail("--thumbprint must be a 40-character SHA-1 thumbprint");
  Object.assign(overlay.bundle.windows, { certificateThumbprint: thumbprint, digestAlgorithm: "sha256", timestampUrl: "http://timestamp.digicert.com" });
}

const pubkey = arg("--updater-pubkey");
const endpoint = arg("--updater-endpoint");
if (pubkey || endpoint) {
  if (!pubkey || !endpoint) fail("--updater-pubkey and --updater-endpoint must be given together");
  if (!endpoint.startsWith("https://")) fail("the updater endpoint must be https");
  if (!process.env.TAURI_SIGNING_PRIVATE_KEY) fail("TAURI_SIGNING_PRIVATE_KEY is required to sign updater artifacts");
  overlay.bundle.createUpdaterArtifacts = true;
  overlay.plugins = { updater: { pubkey, endpoints: [endpoint] } };
}

writeFileSync(out, JSON.stringify(overlay, null, 2));
console.log(`release-config: version ${version}, signed=${Boolean(thumbprint)}, updater=${Boolean(pubkey)}`);
