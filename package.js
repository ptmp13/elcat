const path = require('path')
const { packager } = require('@electron/packager')

// Only what the main process needs at runtime; the renderer is already bundled into dist/.
const KEEP = [
  /^\/package\.json$/,
  /^\/dist(\/|$)/,
  /^\/src\/main(\/|$)/,
  /^\/src$/,
  /^\/assets$/,
  /^\/assets\/icon\.png$/,
  /^\/node_modules$/,
  /^\/node_modules\/(js-yaml|argparse)(\/|$)/
]

packager({
  dir: __dirname,
  out: path.join(__dirname, 'out'),
  name: 'elcat',
  appBundleId: 'com.elcat.app',
  icon: path.join(__dirname, 'assets', 'icon'),
  platform: 'darwin',
  arch: process.env.ELCAT_ARCH || process.arch,
  overwrite: true,
  prune: false,
  ignore: (p) => p !== '' && !KEEP.some((re) => re.test(p))
})
  .then((paths) => console.log('Built:', paths.join('\n')))
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
