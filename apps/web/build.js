import {build} from 'esbuild'
import {cp, copyFile, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'

const out = 'dist/desktop'
await rm(out, {recursive: true, force: true})
await mkdir(out, {recursive: true})
await build({entryPoints: ['shell.js'], bundle: true, minify: true, format: 'iife', outfile: `${out}/shell.js`})
for (const file of ['index.html', 'style.css', 'node_modules/three/LICENSE',
  ...['mark.svg', 'fonts/space-grotesk-variable-latin.woff2', 'fonts/ibm-plex-mono-400.ttf',
    'fonts/space-grotesk-OFL.txt', 'fonts/ibm-plex-mono-OFL.txt'].map(path => `../../packages/brand/${path}`)]) {
  await copyFile(file, `${out}/${file.split('/').pop()}`)
}
// Preserve Desktop's reviewed npm notices without shipping the native app or its source.
const desktop = '.src/apps/ante-desktop'
const policy = JSON.parse(await readFile("desktop-notices.json", 'utf8'))
const notices = []
async function notice(path, hash) {
  const bytes = await readFile(`${desktop}/${path}`)
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error(`Notice changed: ${path}`)
  notices.push(path, bytes.toString())
}
for (const path of ['LICENSE', 'NOTICE', 'licenses/LICENSE-APACHE-2.0', 'licenses/lobe-icons-LICENSE']) {
  await notice(path, policy.local[path])
}
for (const pkg of policy.npm) {
  for (const [file, hash] of Object.entries(pkg.files)) await notice(`${pkg.path}/${file}`, hash)
}
for (const file of new Set(policy.npm.flatMap(pkg => pkg.supplements))) {
  await notice(`licenses/supplements/${file}`, policy.supplements[file].sha256)
}
await writeFile(`${out}/notices.txt`, notices.join('\n\n'))

// Vite mounts the same React views as the Mac app. The demo speaks to an
// in-memory adapter. Only browser code and static assets enter dist/desktop.
execFileSync('app/node_modules/.bin/vite', ['build', '--config', 'app/vite.config.ts', '--logLevel', 'warn'], {stdio: 'inherit'})
await cp('static', `${out}/static`, {recursive: true})
await cp('licenses', `${out}/licenses`, {recursive: true})
for (const [source, target] of [
  ['notices.txt', 'desktop.txt'], ['LICENSE', 'three.txt'],
  ['space-grotesk-OFL.txt', 'space-grotesk-OFL.txt'], ['ibm-plex-mono-OFL.txt','ibm-plex-mono-OFL.txt'],
]) {
  await copyFile(`${out}/${source}`, `${out}/licenses/${target}`)
  await rm(`${out}/${source}`)
}

// Bundle the paired iPhone views with local platform adapters and the same sample project.
execFileSync(process.execPath, ['phone/preview-build.cjs'], {stdio: 'inherit'})
await cp('phone/preview', `${out}/phone`, {recursive: true})
await copyFile('phone/notice-copies.txt', `${out}/licenses/mobile.txt`)
await copyFile(`.src/apps/ante-mobile/LICENSE`, `${out}/licenses/ante-mobile.txt`)

// Standalone demos, served at /web/<name>/.
execFileSync(process.execPath, ['demos/build.js'], {stdio: 'inherit'})
