// Packaging tests: what `npm publish` actually ships must match what the docs tell people to run.
//
// The regression this guards: `bridge.mjs` was documented in README/INTEGRATION as
// `node bridge.mjs --port=7788`, but `package.json.files` did not list it, so the file was
// absent from the tarball and the documented command failed for anyone installing from npm.
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const failures = []
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}

const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
/** npm tolerates a leading `./` in `files`; compare on the normalized form. */
const normalize = (path) => String(path).replace(/^\.\//, '')
const files = (pkg.files ?? []).map(normalize)

/** Every published entry must exist in the repository. */
for (const entry of files) {
  const exists = await stat(join(root, entry)).then(() => true, () => false)
  check(`files 条目存在: ${entry}`, exists)
}

// The runtime entry point and the bundle patch are required for the plugin to load at all.
check('main 指向的文件存在', await stat(join(root, pkg.main)).then(() => true, () => false), pkg.main)
check('main 在 files 中', files.includes(normalize(pkg.main)), files.join(', '))
const patch = pkg.dsh?.bundle?.patch
check('bundle patch 存在', Boolean(patch) && await stat(join(root, patch)).then(() => true, () => false), String(patch))
check('bundle patch 在 files 中', files.includes(normalize(patch)), files.join(', '))

// A file the docs invoke directly has to ship, or the documented command cannot work.
const readme = await readFile(join(root, 'README.md'), 'utf8')
const documentedScripts = [...readme.matchAll(/node ([A-Za-z0-9._-]+\.mjs)\b/g)].map(m => m[1])
const unique = [...new Set(documentedScripts)]
check('README 里没有直接调用未随包发布的脚本',
  unique.every(name => files.includes(normalize(name))),
  `文档调用: ${unique.join(', ') || '无'}；files: ${files.join(', ')}`)

console.log(failures.length === 0 ? '\nALL PASS' : `\nFAILED: ${failures.length}`)
process.exit(failures.length === 0 ? 0 : 1)
