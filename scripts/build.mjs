// Compiles packages/<name>/src to packages/<name>/dist with the same Babel setup OpenTUI applies at
// runtime. Needed because OpenTUI skips JSX compilation for files under node_modules, which is where
// `opencode plugin add` installs packages.
//
//   node scripts/build.mjs                 every package
//   node scripts/build.mjs pr-watch ...    only the named packages
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { transformAsync } from "@babel/core"
import ts from "@babel/preset-typescript"
import solid from "babel-preset-solid"

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const packages = path.join(root, "packages")

// Relative imports need explicit extensions once compiled to .js.
const relativeExtensions = () => ({
  visitor: {
    "ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration"(p) {
      const source = p.node.source
      if (source && source.value.startsWith(".") && !path.extname(source.value)) source.value += ".js"
    },
  },
})

const all = (await readdir(packages, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
const wanted = process.argv.slice(2)
const unknown = wanted.filter((name) => !all.includes(name))
if (unknown.length) {
  console.error(`Unknown package: ${unknown.join(", ")}. Packages: ${all.join(", ")}`)
  process.exit(1)
}

for (const name of wanted.length ? wanted : all) {
  const src = path.join(packages, name, "src")
  const dist = path.join(packages, name, "dist")
  await rm(dist, { recursive: true, force: true })
  await mkdir(dist, { recursive: true })

  for (const file of await readdir(src)) {
    if (!/\.tsx?$/.test(file)) continue
    const filename = path.join(src, file)
    const presets = file.endsWith(".tsx") ? [[solid, { moduleName: "@opentui/solid", generate: "universal" }]] : []
    presets.push([ts])
    const result = await transformAsync(await readFile(filename, "utf8"), {
      filename,
      configFile: false,
      babelrc: false,
      plugins: [relativeExtensions],
      presets,
    })
    const out = file.replace(/\.tsx?$/, ".js")
    await writeFile(path.join(dist, out), result.code + "\n")
    console.log(`packages/${name}/dist/${out}`)
  }
}
