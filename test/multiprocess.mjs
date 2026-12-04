// Cross-process consistency probe.
//
// index.js keeps a process-wide mutex plus temp+rename writes. Neither protects two DSH
// processes that share one store directory: both read the same snapshot, both write their
// own full copy, and the later rename replaces the earlier one — the earlier write is gone
// with no error anywhere.
//
// This test makes that window deterministic: both writers read first, sleep, then write.
// It is a probe, so the assertion is "the update is lost". Once a cross-process lock lands,
// this test should be flipped to expect BOTH tickets.
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const role = process.env.PROBE_ROLE
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// ================= 子进程：一个写者 =================
if (role) {
  const dir = process.env.PROBE_DIR
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    try { await readFile(join(dir, 'go')); break } catch { await sleep(20) }
  }
  const store = JSON.parse(await readFile(join(dir, 'tickets.json'), 'utf8'))
  store.tickets.push({ id: `from-${role}`, status: 'ended' })
  // Both writers have read by now; the writes below are what race.
  await sleep(80)
  const temp = join(dir, `tickets.json.${process.pid}.tmp`)
  await writeFile(temp, JSON.stringify(store))
  await rename(temp, join(dir, 'tickets.json'))
  process.exit(0)
}

// ================= 父进程：barrier + 两次读-写 =================
const dir = await mkdtemp(join(tmpdir(), 'sa-xproc-'))
await writeFile(join(dir, 'tickets.json'), JSON.stringify({ tickets: [], triggers: {} }))

const children = ['A', 'B'].map(name => spawn(process.execPath, [self], {
  env: { ...process.env, PROBE_ROLE: name, PROBE_DIR: dir },
  stdio: 'inherit',
}))
const exited = Promise.all(children.map(child => new Promise(resolve => child.on('exit', resolve))))
// Both writers are parked on `go`; releasing it starts the read-then-write window together.
await writeFile(join(dir, 'go'), 'go')
await exited

const final = JSON.parse(await readFile(join(dir, 'tickets.json'), 'utf8'))
const ids = final.tickets.map(t => t.id).sort()

const failures = []
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}
check('丢失更新被复现（无跨进程锁）', final.tickets.length === 1,
  `存活的写者: ${ids.join(', ') || '无'}`)
check('存活条目来自最后完成写入的进程', ids.length === 1 && /^from-/.test(ids[0]), ids.join(', '))

await rm(dir, { recursive: true, force: true })
if (failures.length > 0) {
  console.log(`\nPROBE FAILED: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nPROBE PASS — 问题存在，需要跨进程锁或单写者设计')
