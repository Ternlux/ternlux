// Keep electron-builder from compiling native modules Ternlux does not ship.
//
// `lzo` comes in through parquetjs, which loads it only for LZO-compressed
// Parquet files. It is a NAN addon, so electron-builder rebuilds it from
// source for Electron — and Electron 40's headers need a C++20 standard
// library (<source_location>) that older Xcode toolchains lack, which fails the
// whole build. Releases have never shipped a compiled lzo, so its binding.gyp
// is set aside while packaging and put back afterwards.
//
//   node scripts/skip-native-rebuild.js stash     before electron-builder
//   node scripts/skip-native-rebuild.js restore   after it (always)
const fs = require('fs');
const path = require('path');

const SKIP = ['lzo'];
const mode = process.argv[2];
if (mode !== 'stash' && mode !== 'restore') {
  console.error('usage: skip-native-rebuild.js stash|restore');
  process.exit(1);
}
for (const name of SKIP) {
  const gyp = path.join('node_modules', name, 'binding.gyp');
  const aside = `${gyp}.skip`;
  if (mode === 'stash' && fs.existsSync(gyp)) {
    fs.renameSync(gyp, aside);
    console.log(`[skip-native-rebuild] ${name}: not rebuilt for Electron`);
  } else if (mode === 'restore' && fs.existsSync(aside)) {
    fs.renameSync(aside, gyp);
  }
}
