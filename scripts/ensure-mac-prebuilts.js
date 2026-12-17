// LanceDB and DuckDB ship per-arch native binaries as separate npm packages
// (`@lancedb/lancedb-darwin-x64`, `@duckdb/node-bindings-darwin-x64`, …)
// listed under optionalDependencies. npm installs only the one matching the
// host arch, so on an arm64 host the x64 prebuilts are missing — and the
// resulting Intel DMG can't load lancedb or duckdb at runtime. (1.3.0's Intel
// build shipped with no DuckDB binary at all for this reason.)
//
// Before a mac build, force-install both prebuilts of each, at the same
// version as the installed wrapper. The afterPack hook prunes the wrong-arch
// one out of each per-arch app bundle.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PREBUILTS = [
  { scope: '@lancedb', name: (arch) => `lancedb-darwin-${arch}`, version: require('@lancedb/lancedb/package.json').version },
  { scope: '@duckdb', name: (arch) => `node-bindings-darwin-${arch}`, version: require('@duckdb/node-bindings/package.json').version },
];
const archs = ['x64', 'arm64'];

const missing = [];
for (const p of PREBUILTS) {
  for (const arch of archs) {
    if (!fs.existsSync(path.join('node_modules', p.scope, p.name(arch), 'package.json'))) {
      missing.push(`${p.scope}/${p.name(arch)}@${p.version}`);
    }
  }
}

if (missing.length === 0) {
  console.log(`[ensure-mac-prebuilts] ${PREBUILTS.map((p) => `${p.scope}/${p.name('{x64,arm64}')}@${p.version}`).join(', ')} already installed`);
  process.exit(0);
}

// One install for all of them: a second `npm install --no-save` can prune what
// the first one added.
console.log(`[ensure-mac-prebuilts] installing ${missing.join(' ')}`);
execFileSync(
  'npm',
  ['install', '--no-save', '--force', ...missing],
  { stdio: 'inherit' }
);
