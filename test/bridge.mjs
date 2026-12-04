// Bridge 只读接口测试：起一个真实子进程，通过 loopback HTTP 读。
//
//   node test/bridge.mjs
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const bridgePath = join(here, '..', 'bridge.mjs')
const failures = []
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

const dir = await mkdtemp(join(tmpdir(), 'sa-bridge-'))
const ticket = {
  id: 't-bridge0001',
  status: 'ended',
  title: 'bridge sample',
  sender: 'u',
  thread: 'default',
  text: 'x',
  _attempts: 2,
  created_at: '2026-12-04T00:00:00.000Z',
  assignment: { executor: 'child-9', status: 'ended' },
  journal: [
    { at: '2026-12-04T00:00:01.000Z', kind: 'report', output: 'done' },
    { at: '2026-12-04T00:00:02.000Z', kind: 'reply', text: 'more' },
  ],
}
await writeFile(join(dir, 'tickets.json'), JSON.stringify({ tickets: [ticket], triggers: {} }, null, 2))

const start = async (port, token) => {
  const child = spawn(process.execPath, [bridgePath, `--port=${port}`, ...(token ? [`--token=${token}`] : [])], {
    env: { ...process.env, DSH_SUPERAGENT_MINI_DIR: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { out += d })
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      // /health 同样受 token 保护，探测时要带上。
      const r = await fetch(`http://127.0.0.1:${port}/health`, token
        ? { headers: { authorization: `Bearer ${token}` } }
        : undefined)
      if (r.ok) return { child, out: () => out }
    } catch {}
    await sleep(30)
  }
  throw new Error(`bridge did not start: ${out}`)
}
const stop = (s) => { s.child.kill('SIGTERM') }

try {
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  const s = await start(port)
  const base = `http://127.0.0.1:${port}`

  const health = await (await fetch(`${base}/health`)).json()
  check('/health 返回 ok', health.ok === true, JSON.stringify(health).slice(0, 60))

  const list = await (await fetch(`${base}/missions`)).json()
  check('/missions 列出 1 条', list.count === 1 && list.missions[0].id === ticket.id, `count ${list.count}`)
  check('/missions 带 attempts 与 assignment', list.missions[0].attempts === 2 && list.missions[0].assignment.status === 'ended')

  const one = await (await fetch(`${base}/missions/${ticket.id}`)).json()
  check('/missions/:id 返回 Mandate 与 journal', one.mission.title === ticket.title && one.mission.journal.length === 2)

  const allEvents = await (await fetch(`${base}/missions/${ticket.id}/events?after=0`)).json()
  check('events?after=0 返回全部事件', allEvents.events.length === 2 && allEvents.events[0].event_id === 1)
  const later = await (await fetch(`${base}/missions/${ticket.id}/events?after=1`)).json()
  check('events?after=1 只返回增量', later.events.length === 1 && later.events[0].event_id === 2)

  const missing = await fetch(`${base}/missions/t-missing`)
  check('未知 mission 返回 404', missing.status === 404, String(missing.status))
  const post = await fetch(`${base}/missions/${ticket.id}`, { method: 'POST' })
  check('写请求被拒（只读）', post.status === 405, String(post.status))
  stop(s)

  // token 鉴权
  const port2 = port + 1
  const authed = await start(port2, 'secret-123')
  const base2 = `http://127.0.0.1:${port2}`
  const denied = await fetch(`${base2}/missions`)
  check('无 token 返回 401', denied.status === 401, String(denied.status))
  const granted = await fetch(`${base2}/missions`, { headers: { authorization: 'Bearer secret-123' } })
  check('带 token 返回 200', granted.status === 200, String(granted.status))
  stop(authed)
} finally {
  await rm(dir, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.log(`\nBRIDGE FAILED: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nALL PASS')
