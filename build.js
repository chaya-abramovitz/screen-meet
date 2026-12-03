'use strict';
// Builds dist/ScreenMeet.exe: one file containing Node, the server, the web page and cloudflared.
//   npm install        (once; installs esbuild for bundling)
//   npm run build:exe
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = __dirname;
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });

// cloudflared.exe is not stored in git (it is 53 MB). Look for it in ./tools or the parent folder's tools.
const tools = path.join(root, 'tools');
let cf = path.join(tools, 'cloudflared.exe');
if (!fs.existsSync(cf)) {
  const alt = path.join(root, '..', 'tools', 'cloudflared.exe');
  if (!fs.existsSync(alt)) { console.error('Missing tools\\cloudflared.exe. Download cloudflared-windows-amd64.exe from https://github.com/cloudflare/cloudflared/releases and save it as tools\\cloudflared.exe'); process.exit(1); }
  fs.mkdirSync(tools, { recursive: true }); fs.copyFileSync(alt, cf);
}

let esbuild;
try { esbuild = require('esbuild'); } catch { console.error('Run "npm install" first (it installs esbuild, the bundler).'); process.exit(1); }

esbuild.buildSync({
  entryPoints: [path.join(root, 'launcher.js')],
  bundle: true, platform: 'node', target: 'node22', format: 'cjs', minify: false,
  outfile: path.join(dist, 'bundle.js'),
  external: ['bufferutil', 'utf-8-validate'], // optional native speed-ups of ws; it works without them
  logLevel: 'info',
});

const cfg = {
  main: path.join(dist, 'bundle.js'),
  output: path.join(dist, 'ScreenMeet.exe'),
  disableExperimentalSEAWarning: true,
  assets: {
    'public/index.html': path.join(root, 'public', 'index.html'),
    'public/app.js': path.join(root, 'public', 'app.js'),
    'public/style.css': path.join(root, 'public', 'style.css'),
    'tools/cloudflared.exe': cf,
  },
};
const cfgFile = path.join(dist, 'sea-config.json');
fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));

const r = spawnSync(process.execPath, ['--build-sea', cfgFile], { stdio: 'inherit' });
if (r.status !== 0) { console.error('Building the executable failed.'); process.exit(r.status || 1); }
console.log('\nBuilt ' + cfg.output + ' (' + (fs.statSync(cfg.output).size / 1048576).toFixed(0) + ' MB)');
