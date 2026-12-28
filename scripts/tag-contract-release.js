const { execSync } = require('child_process');

// Run by @semantic-release/exec's `success` step, after @semantic-release/git
// has already pushed the release commit and the `v<version>` tag.
// `publish.yml` (the "canonical path" per WASM_VERIFICATION.md) only
// triggers on `contract-v*` tags, and nothing in this pipeline created one --
// so the canonical WASM-verification path was unreachable from an automated
// release. This creates and pushes that tag too.
//
// NOTE: like the main `v<version>` tag, this is pushed over whatever
// credentials the checkout step left configured. If that's still the
// default GITHUB_TOKEN, GitHub will NOT start a run of publish.yml for this
// push (the same GITHUB_TOKEN-authored-events limitation covered in this
// release's commit message / the #1159 writeup) -- a repo admin needs to
// wire in a PAT/App-token-backed credential (see semantic-release.yml) for
// this tag-push to actually trigger publish.yml.
function main() {
  const nextVersion = process.env.SEMANTIC_RELEASE_NEXT_VERSION;
  if (!nextVersion) {
    console.error('tag-contract-release: SEMANTIC_RELEASE_NEXT_VERSION is not set');
    process.exit(1);
  }

  const tag = `contract-v${nextVersion}`;
  execSync(`git tag ${tag}`, { stdio: 'inherit' });
  execSync(`git push origin ${tag}`, { stdio: 'inherit' });
  console.log(`tag-contract-release: pushed ${tag}`);
}

main();
