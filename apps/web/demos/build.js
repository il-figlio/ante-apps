// Builds the standalone web demos. Each folder is self-contained, so it can be served from any path.
// Run on its own with `npm --prefix apps/web run build:demos`, or as part of `npm run build:web`.
import { build } from 'esbuild'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const web = fileURLToPath(new URL('../', import.meta.url))
const brand = `${web}../../packages/brand`

for (const name of ['studio', 'trading']) {
  const source = `${web}demos/${name}`
  const out = `${web}dist/desktop/web/${name}`
  await rm(out, { recursive: true, force: true })
  await mkdir(`${out}/licenses`, { recursive: true })
  const options = {
    bundle: true, minify: true, format: 'esm', outdir: out, assetNames: 'fonts/[name]',
    loader: {'.woff2': 'file', '.ttf': 'file', '.svg': 'base64', '.html': 'text'},
  }
  await build({...options, entryPoints: [`${source}/${name}.css`]})
  // Scripts read a style sheet as text, for the parts of Studio that draw inside their own shadow root.
  await build({...options, entryPoints: [`${source}/${name}.js`], loader: {...options.loader, '.css': 'text'}})
  for (const [from, to] of [
    [`${source}/index.html`, 'index.html'],
    [`${brand}/mark.svg`, 'mark.svg'],
    [`${brand}/fonts/space-grotesk-OFL.txt`, 'licenses/space-grotesk-OFL.txt'],
    [`${brand}/fonts/ibm-plex-mono-OFL.txt`, 'licenses/ibm-plex-mono-OFL.txt'],
    [`${web}node_modules/@fontsource-variable/inter/LICENSE`, 'licenses/inter-OFL.txt'],
    ...name === 'studio' ? [[`${web}node_modules/mp4-muxer/LICENSE`, 'licenses/mp4-muxer.txt']] : [],
  ])
    await copyFile(from, `${out}/${to}`)
}
