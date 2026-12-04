// Long-term memory tests: corruption tolerance, dedupe, scope isolation, growth bound.
//
// The store directory is a module-level constant, so this suite uses one directory and one
// import. It does not need child processes because it never swaps directories.
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'sa-mem-'))
process.env.DSH_SUPERAGENT_MINI_DIR = dir
const { apply } = await import('../index.js')

const failures = []
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}

const tools = new Map()
apply({
  tools: { register: (tool) => tools.set(tool.name, tool) },
  get: () => undefined,
  logger: { info: () => {}, warn: () => {} },
}, { autoDispatch: false, startupDelayMs: 0 })

const mem = tools.get('superagent_memory')

// 1. A corrupt memory.json must not take the tools down, and must not be overwritten in place.
await writeFile(join(dir, 'memory.json'), '{ definitely not json')
const afterCorrupt = await mem.execute({ action: 'recall' })
check('损坏文件不崩，按空记忆继续', afterCorrupt.total === 0 && (afterCorrupt.memories ?? []).length === 0,
  `total ${afterCorrupt.total}`)
const files = await readdir(dir)
check('损坏文件已备份保留', files.some(f => f.startsWith('memory.json.corrupt-')), files.join(', '))

// 2. Same text twice is one entry, updated in place.
const first = await mem.execute({ action: 'remember', text: 'lesson one', tags: ['x'] })
const second = await mem.execute({ action: 'remember', text: 'lesson one', tags: ['y'] })
check('同文本去重（更新不新增）', second.updated === true && second.total === first.total,
  `total ${second.total}`)

// 3. Scope isolation: a lesson scoped to another thread is not returned for this one.
await mem.execute({ action: 'remember', text: 'thread-a lesson', scope: 'thread-a' })
const scoped = await mem.execute({ action: 'recall', scope: 'thread-b' })
check('scope 隔离', (scoped.memories ?? []).every(m => m.scope !== 'thread-a'),
  (scoped.memories ?? []).map(m => m.scope).join(',') || '空')

// 4. `used` is bumped for the rows a recall actually returns; before the fix it was read
//    by selectMemories but never written, so its ranking weight was always zero.
await mem.execute({ action: 'remember', text: 'usage counter entry', tags: ['usage-test'] })
await mem.execute({ action: 'recall', query: 'usage counter' })
const secondRecall = await mem.execute({ action: 'recall', query: 'usage counter' })
const usageHit = secondRecall.memories.find(m => m.text === 'usage counter entry')
check('recall 累加 used', usageHit?.used === 2, `used ${usageHit?.used}`)

// 5. The store is bounded: filling it up must refuse new entries, not silently drop old ones.
let filler = 0
let hitLimit = false
while (filler <= 400) {
  const r = await mem.execute({ action: 'remember', text: `filler ${filler++}` })
  if (r.error === 'memory_full') { hitLimit = true; break }
}
check('达到上限拒绝新增', hitLimit, `尝试 ${filler} 条`)
const afterFull = await mem.execute({ action: 'recall', limit: 50 })
check('上限内的条目仍在', afterFull.total === 200, `total ${afterFull.total}`)

await rm(dir, { recursive: true, force: true })
if (failures.length > 0) {
  console.log(`\nMEMORY FAILED: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nALL PASS')
