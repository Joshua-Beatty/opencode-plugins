// Runs tsc against every package's tsconfig.json (or only the packages named as arguments).
import { spawnSync } from "node:child_process"
import { readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const all = readdirSync(path.join(root, "packages"), { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
const wanted = process.argv.slice(2)
const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc")

let failed = false
for (const name of wanted.length ? wanted : all) {
  console.log(`typecheck ${name}`)
  const result = spawnSync(process.execPath, [tsc, "-p", path.join(root, "packages", name)], { stdio: "inherit" })
  if (result.status !== 0) failed = true
}
process.exit(failed ? 1 : 0)
