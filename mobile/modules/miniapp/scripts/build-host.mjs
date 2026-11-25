#!/usr/bin/env node
// AIOS extract (phase C): `bun run build:host`. Real full-package compile for the Host.
// 1) tsc -p tsconfig.host.json (must exit 0; any type error fails the build)
// 2) move .host-build/mobile/modules/miniapp/src/** -> dist/ (the layout package.json "exports" expects)
// 3) drop the emitted copy of the cloud-v2 leaf (Metro and consumers resolve the source file)
// 4) check every "exports" target exists
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {fileURLToPath} from "node:url"

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const tmp = path.join(pkg, ".host-build")
const dist = path.join(pkg, "dist")
fs.rmSync(tmp, {recursive: true, force: true})
fs.rmSync(dist, {recursive: true, force: true})
// typescript from the package or the hoisted workspace install (mobile/node_modules)
const bin =
  [pkg, path.resolve(pkg, "../.."), path.resolve(pkg, "../../..")]
    .map((d) => path.join(d, "node_modules/.bin/tsc"))
    .find((f) => fs.existsSync(f)) ?? "tsc"
try {
  execFileSync(bin, ["-p", path.join(pkg, "tsconfig.host.json")], {stdio: "inherit", cwd: pkg})
} catch (e) {
  console.error("build:host: tsc failed; dist/ not written")
  process.exit(typeof e.status === "number" ? e.status : 1)
}
const emitted = path.join(tmp, "mobile/modules/miniapp/src")
if (!fs.existsSync(emitted)) {
  console.error(`build:host: expected ${emitted}`)
  process.exit(1)
}
fs.renameSync(emitted, dist)
// source maps were written relative to the pre-move location; re-relativize their "sources"
const walk = (d) => fs.readdirSync(d, {withFileTypes: true}).flatMap((e) =>
  e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])
for (const file of walk(dist).filter((f) => f.endsWith(".map"))) {
  const map = JSON.parse(fs.readFileSync(file, "utf8"))
  const oldDir = path.join(emitted, path.relative(dist, path.dirname(file)))
  map.sources = map.sources.map((s) => path.relative(path.dirname(file), path.resolve(oldDir, s)).split(path.sep).join("/"))
  fs.writeFileSync(file, JSON.stringify(map))
}
fs.rmSync(tmp, {recursive: true, force: true})
const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8"))
const missing = []
for (const [key, target] of Object.entries(manifest.exports ?? {})) {
  for (const file of typeof target === "string" ? [target] : Object.values(target)) {
    if (!fs.existsSync(path.join(pkg, file))) missing.push(`${key} -> ${file}`)
  }
}
if (missing.length) {
  console.error("build:host: missing export targets:\n  " + missing.join("\n  "))
  process.exit(1)
}
console.log(`build:host: ok, ${Object.keys(manifest.exports).length} export entries present in dist/`)
