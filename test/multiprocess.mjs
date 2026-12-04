// Cross-process consistency test.
//
// Two real DSH processes open the same store directory and accept requests at the same time.
// Before the lock file, index.js only had a process-wide mutex: both processes read the same
// snapshot, both wrote full copies, and the later rename silently dropped the earlier write
// (this file used to reproduce that with a barrier probe). Now both processes contend on
// `store.lock`, so every request lands and the final count is exact.
//
//   node test/multiprocess.mjs
//
// Exit code: 0 all requests landed / 1 lost updates.
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const role = process.env.PROBE_ROLE
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// ================= 子进程：一个真实写者 =================
if (role) {
  const dir = process.env.PROBE_DIR
  process.env.DSH_SUPERAGENT_MINI_DIR = dir
  const { apply } = await import('../index.js')
  const tools = new Map()
  apply({
    tools: { register: (tool) => tools.set(tool.name, tool) },
    get: () => undefined,
    logger: { info: () => {}, warn: () => {} },
  }, { autoDispatch: false, startupDelayMs: 0 })

  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    try { await readFile(join(dir, 'go')); break } catch { await sleep(10) }
  }

  // 20 concurrent requests per process. With only the in-process mutex these interleave
  // read-modify-write across processes; with the lock file they serialize.
  const request = tools.get('superagent_request')
  await Promise.all(Array.from({ length: 20 }, (_, i) =>
    request.execute({ text: `${role}-${i}`, sender: 'u' })))
  process.exit(0)
}

// ================= 父进程：两个写者同时开工 =================
const dir = await mkdtemp(join(tmpdir(), 'sa-xproc-'))
await writeFile(join(dir, 'tickets.json'), JSON.stringify({ tickets: [], triggers: {} }))

const children = ['A', 'B'].map(name => spawn(process.execPath, [self], {
  env: { ...process.env, PROBE_ROLE: name, PROBE_DIR: dir },
  stdio: 'inherit',
}))
const exited = Promise.all(children.map(child => new Promise(resolve => child.on('exit', resolve))))
await writeFile(join(dir, 'go'), 'go')
await exited

const final = JSON.parse(await readFile(join(dir, 'tickets.json'), 'utf8'))
const ids = final.tickets.map(t => t.id).sort()

const failures = []
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}
check('两个进程的请求全部落盘', final.tickets.length === 40, `tickets: ${final.tickets.length} / 预期 40`)
check('两条进程的都齐全（不漏一边）', ids.length === 40, `ids: ${ids.length}`)

await rm(dir, { recursive: true, force: true })
if (failures.length > 0) {
  console.log(`\nMULTIPROCESS FAILED: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nALL PASS')
