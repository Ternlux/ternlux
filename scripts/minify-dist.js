// Builds dist-min/ — minified, comment-stripped copies of the main-process
// source (public/) and bundled plugins that ship inside the packaged app.
// The `files` mapping in package.json pulls public/ and plugins/ from here
// instead of the repo, so no readable source ends up in the asar.

const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist-min');

// Everything under public/ that the packaged app needs at runtime.
// index.html is excluded on purpose: it's the CRA dev shell, the packaged
// renderer uses build/index.html.
const PUBLIC_ENTRIES = [
  'electron.js',
  'preload.js',
  'pluginManager.js',
  'aiProviders.js',
  'analytics.js',
  'marketing.js',
  'SqliteConnectionPool.js',
  'ChatPrompts',
  'chat',
  'dashboards',
  'database',
  'docs',
  'duckdb',
  'image',
  'imports',
  'joins',
  'lib',
  'mcp',
  'messaging',
  'NodeExecution',
  'slack',
  'telegram',
  'transfomers',
  'triggers',
  'workflows'
];

const SKIP = /\.(map|log)$|^\.DS_Store$|^\._/;

// public/ is also the CRA static folder, so it holds a few files the main
// process never loads. Everything else there must be listed above: a folder
// left off the list is missing from the packaged app, and the app then fails
// at startup with "Cannot find module" (as public/dashboards once did).
const NOT_RUNTIME = new Set(['index.html', 'manifest.json', 'robots.txt', 'favicon.ico']);
const unlisted = fs.readdirSync(path.join(ROOT, 'public'))
  .filter((e) => !SKIP.test(e) && !NOT_RUNTIME.has(e) && !PUBLIC_ENTRIES.includes(e)
    && !/\.(png|jpe?g|svg|ico|gif|webp)$/i.test(e));
if (unlisted.length) {
  console.error(`[minify-dist] public/ entries missing from PUBLIC_ENTRIES (they would not ship): ${unlisted.join(', ')}`);
  process.exit(1);
}

let minified = 0;
let copied = 0;

function processFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (src.endsWith('.js')) {
    const code = fs.readFileSync(src, 'utf8');
    try {
      const result = esbuild.transformSync(code, {
        loader: 'js',
        minify: true,
        legalComments: 'none', // strip every comment, including /*! */ banners
        target: 'node20' // Electron 40 ships Node 22; 20 is a safe floor
      });
      fs.writeFileSync(dest, result.code);
      minified++;
      return;
    } catch (err) {
      console.warn(`[minify-dist] could not minify ${path.relative(ROOT, src)}: ${err.message.split('\n')[0]}`);
    }
  }
  fs.copyFileSync(src, dest);
  copied++;
}

function walk(srcDir, destDir) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP.test(entry.name)) continue;
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      // Vendored third-party deps ship untouched: minifying them protects
      // nothing of ours and can break packages that ship non-JS as .js.
      // Source maps are stripped though — they map minified vendor code back
      // to readable source and are never loaded at runtime, only bloat.
      if (entry.name === 'node_modules') {
        fs.cpSync(src, dest, {
          recursive: true,
          filter: (s) => !/\.map$/.test(s),
        });
        copied++;
      } else {
        walk(src, dest);
      }
    } else if (entry.isFile()) {
      processFile(src, dest);
    }
  }
}

fs.rmSync(OUT, { recursive: true, force: true });

for (const entry of PUBLIC_ENTRIES) {
  const src = path.join(ROOT, 'public', entry);
  if (!fs.existsSync(src)) continue;
  const dest = path.join(OUT, 'public', entry);
  if (fs.statSync(src).isDirectory()) walk(src, dest);
  else processFile(src, dest);
}

walk(path.join(ROOT, 'plugins'), path.join(OUT, 'plugins'));

// Chart.js for public/messaging/chartImage.js, which draws chart images for
// the Telegram bridge in the main process. chart.js is a devDependency (the
// renderer bundles it), so node_modules does not ship it — copy its
// self-contained UMD build next to the module instead.
{
  const umd = path.join(path.dirname(require.resolve('chart.js')), 'chart.umd.min.js');
  const dest = path.join(OUT, 'public', 'messaging', 'vendor', 'chart.umd.min.js');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(umd, dest);
  copied++;
}

console.log(`[minify-dist] ${minified} js files minified, ${copied} other files copied -> dist-min/`);
