const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')

const outdir = path.join(__dirname, 'dist')
fs.rmSync(outdir, { recursive: true, force: true })
fs.mkdirSync(outdir, { recursive: true })
fs.copyFileSync(path.join(__dirname, 'src/renderer/index.html'), path.join(outdir, 'index.html'))

esbuild
  .build({
    entryPoints: [path.join(__dirname, 'src/renderer/index.jsx')],
    outdir,
    entryNames: 'index',
    bundle: true,
    splitting: true, // EUI loads icons through dynamic imports
    format: 'esm',
    platform: 'browser',
    target: 'chrome120',
    jsx: 'automatic',
    loader: { '.js': 'jsx' },
    define: { 'process.env.NODE_ENV': '"production"' },
    minify: true,
    logLevel: 'info'
  })
  .catch(() => process.exit(1))
