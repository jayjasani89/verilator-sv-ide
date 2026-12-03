// Bundles the client and the language server, and copies the tree-sitter WASM files next to them.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');
const { writeThirdPartyNotices } = require('./scripts/thirdPartyNotices');

const watch = process.argv.includes('--watch');
const outdir = path.join(__dirname, 'dist');
fs.mkdirSync(outdir, { recursive: true });

for (const [from, to] of [
  ['node_modules/web-tree-sitter/web-tree-sitter.wasm', 'web-tree-sitter.wasm'],
  ['node_modules/tree-sitter-systemverilog/tree-sitter-systemverilog.wasm', 'tree-sitter-systemverilog.wasm'],
]) {
  fs.copyFileSync(path.join(__dirname, from), path.join(outdir, to));
}

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  sourcemap: true,
  logLevel: 'info',
  metafile: true, // lists every bundled input, used for THIRD_PARTY_NOTICES.txt
};

async function main() {
  const ctxs = await Promise.all([
    esbuild.context({ ...common, entryPoints: ['src/client/extension.ts'], outfile: 'dist/client.js', external: ['vscode'] }),
    esbuild.context({
      ...common,
      entryPoints: ['src/server/server.ts'],
      outfile: 'dist/server.js',
      // web-tree-sitter reads import.meta.url, which is empty in a CommonJS bundle.
      define: { 'import.meta.url': '__importMetaUrl' },
      banner: { js: "const __importMetaUrl = require('url').pathToFileURL(__filename).href;" },
    }),
  ]);
  if (watch) {
    await Promise.all(ctxs.map((c) => c.watch()));
  } else {
    const results = await Promise.all(ctxs.map((c) => c.rebuild()));
    await Promise.all(ctxs.map((c) => c.dispose()));
    const n = writeThirdPartyNotices(results.map((r) => r.metafile));
    console.log(`THIRD_PARTY_NOTICES.txt: ${n} package(s)`);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
