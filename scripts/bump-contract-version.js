const fs = require('fs');
const path = require('path');

// Run by @semantic-release/exec's `prepare` step. @semantic-release/git only
// bumps package.json/sdk/package.json/lockfiles -- the contract crate's own
// `[workspace.package] version` in the root Cargo.toml was never touched by
// this pipeline, so every release shipped a WASM that still reported the
// previous version. This keeps the two in sync.
function main() {
  const nextVersion = process.env.SEMANTIC_RELEASE_NEXT_VERSION;
  if (!nextVersion) {
    console.error('bump-contract-version: SEMANTIC_RELEASE_NEXT_VERSION is not set');
    process.exit(1);
  }

  const cargoTomlPath = path.join(__dirname, '..', 'Cargo.toml');
  const original = fs.readFileSync(cargoTomlPath, 'utf8');

  const versionLine = /^(\s*version\s*=\s*)"[^"]*"/m;
  if (!versionLine.test(original)) {
    console.error(`bump-contract-version: no workspace version line found in ${cargoTomlPath}`);
    process.exit(1);
  }

  const updated = original.replace(versionLine, `$1"${nextVersion}"`);
  fs.writeFileSync(cargoTomlPath, updated);
  console.log(`bump-contract-version: set workspace version to ${nextVersion} in ${cargoTomlPath}`);
}

main();
