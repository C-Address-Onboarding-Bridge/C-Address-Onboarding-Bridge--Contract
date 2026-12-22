const { Keypair } = require('@stellar/stellar-sdk');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Canonical payload signed for a release. Both sign-release.js and
// verify-release.js must build it identically, so it lives here and is
// re-exported for verification.
//
// Issue #1162: `timestamp` is included alongside `version`/`commit`/
// `wasm_hash` so none of a registry entry's metadata can be relabelled
// without invalidating the signature. This is safe to do even though the
// timestamp is generated at signing time: verification never recomputes a
// timestamp independently, it always re-derives the payload from the
// specific entry's own stored `timestamp` field, so a verifier and the
// original signer always agree on what was signed.
function buildReleasePayload({ version, commit, wasm_hash, timestamp }) {
  return Buffer.from(
    JSON.stringify({
      version: String(version),
      commit: String(commit),
      wasm_hash: String(wasm_hash).toLowerCase(),
      timestamp: String(timestamp),
    }),
    'utf8'
  );
}

async function main() {
  const version = process.env.VERSION || 'v0.0.0-dev';
  const commit = process.env.COMMIT_SHA || 'unknown';

  const wasmArg = process.argv[2];
  if (!wasmArg) {
    console.error('Usage: node scripts/sign-release.js <wasm-path>');
    process.exit(1);
  }
  const wasmPath = path.resolve(process.cwd(), wasmArg);
  const registryDir = path.join(__dirname, '../registry');
  const registryPath = path.join(registryDir, 'releases.json');

  if (!fs.existsSync(wasmPath)) {
    console.error(`Error: WASM file not found at: ${wasmPath}`);
    console.error('Please run "cargo build -p onboarding-bridge --release --target wasm32v1-none" first.');
    process.exit(1);
  }

  // Compute SHA-256 hash of the WASM file
  const wasmBytes = fs.readFileSync(wasmPath);
  const wasmHash = crypto.createHash('sha256').update(wasmBytes).digest();
  const wasmHashHex = wasmHash.toString('hex');

  console.log(`WASM Path: ${wasmPath}`);
  console.log(`Computed WASM SHA-256 Hash: ${wasmHashHex}`);

  // Load the signing key. A real release must be signed with the
  // configured RELEASE_SIGNING_KEY -- if it's missing or misconfigured,
  // fail loudly rather than silently publishing a permanent registry entry
  // signed by a throwaway key nobody can verify against.
  if (!process.env.RELEASE_SIGNING_KEY) {
    console.error(
      'Error: RELEASE_SIGNING_KEY is not set. Refusing to sign a release with a random ' +
        'throwaway key -- set RELEASE_SIGNING_KEY (see .github/workflows/release.yml) before running this script.'
    );
    process.exit(1);
  }

  let keypair;
  try {
    keypair = Keypair.fromSecret(process.env.RELEASE_SIGNING_KEY);
  } catch (err) {
    console.error(`Error parsing RELEASE_SIGNING_KEY: ${err.message}`);
    process.exit(1);
  }

  // Timestamp is generated once, up front, so the exact same value is both
  // signed (as part of the canonical payload) and stored in the entry --
  // see the comment on buildReleasePayload in this file.
  const timestamp = new Date().toISOString();

  // Sign the canonical payload covering version, commit, wasm_hash and timestamp
  const payload = buildReleasePayload({ version, commit, wasm_hash: wasmHashHex, timestamp });
  const signature = keypair.sign(payload);
  const signatureHex = signature.toString('hex');
  const publicKey = keypair.publicKey();

  console.log(`Signed by Public Key: ${publicKey}`);
  console.log(`Signature (Hex):      ${signatureHex}`);

  // Update verification registry
  if (!fs.existsSync(registryDir)) {
    fs.mkdirSync(registryDir, { recursive: true });
  }

  let registry = [];
  if (fs.existsSync(registryPath)) {
    try {
      registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    } catch (e) {
      console.warn(`Could not parse existing registry at ${registryPath}. Starting a new one.`);
    }
  }

  const entryIndex = registry.findIndex((entry) => entry.version === version);
  const newEntry = {
    version,
    commit,
    wasm_hash: wasmHashHex,
    signature: signatureHex,
    signer_public_key: publicKey,
    timestamp,
  };

  // Issue #1162: re-signing an existing version must never silently destroy
  // the prior entry -- that erased the only audit trail of what used to be
  // signed under that version string. The prior entry (itself still validly
  // signed, just for a different wasm_hash/timestamp) is archived before
  // being replaced.
  if (entryIndex >= 0) {
    const historyPath = path.join(registryDir, 'releases-history.json');
    let history = [];
    if (fs.existsSync(historyPath)) {
      try {
        history = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
      } catch (e) {
        console.warn(`Could not parse existing history at ${historyPath}. Starting a new one.`);
      }
    }
    history.push({ ...registry[entryIndex], superseded_at: timestamp });
    fs.writeFileSync(historyPath, JSON.stringify(history, null, 2) + '\n');
    console.warn(
      `WARNING: Replacing existing registry entry for version ${version} ` +
        `(previous wasm_hash: ${registry[entryIndex].wasm_hash}). ` +
        `The superseded entry was archived to ${historyPath}.`
    );
    registry[entryIndex] = newEntry;
  } else {
    registry.push(newEntry);
  }

  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n');
  console.log(`Successfully published release ${version} to registry: ${registryPath}`);

  // Also write a standalone verification metadata file for the release
  const releaseMetadataPath = path.join(registryDir, `address_onboarding_bridge-${version}-verification.json`);
  fs.writeFileSync(releaseMetadataPath, JSON.stringify(newEntry, null, 2) + '\n');
  console.log(`Saved standalone verification metadata: ${releaseMetadataPath}`);
}

module.exports = { buildReleasePayload };

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal error in sign-release script:', err);
    process.exit(1);
  });
}
