// Trigger 修剪测试：FIFO 修剪不能剪掉仍 open 的 Ticket 的 trigger key。
//
// 旧实现只保留最近 MAX_TRIGGERS 个 key。最老的那个如果属于一张 open 的票，
// 被剪掉后再提同样的请求会重新开一张票（幂等性丢失）。修复后 open 票的 key
// 不受修剪影响，MAX_TRIGGERS 对已结束的工作仍是软上限。
//
//   node test/trigger-prune.mjs
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'sa-prune-'))
process.env.DSH_SUPERAGENT_MINI_DIR = dir
const { apply } = await import('../index.js')

const failures = []
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}

// 5001 个 trigger key，k0 最老且属于一张 open 的 Ticket。
const triggers = {}
for (let i = 0; i <= 5000; i++) triggers[`k${i}`] = `t-${i}`
const base = (id, status, trigger) => ({
  id, status, trigger, title: `ticket ${id}`, text: 'x', sender: 'u', source: 'tool', thread: 'default',
  mandate: {}, assignment: { executor: null, status: status === 'open' ? 'pending' : 'ended' },
  report: null, journal: [], created_at: '2026-12-04T00:00:00.000Z',
})
const tickets = [base('t-0', 'open', 'k0')]
for (let i = 1; i <= 500; i++) tickets.push(base(`t-${i}`, 'ended', `k${i}`))
await writeFile(join(dir, 'tickets.json'), JSON.stringify({ tickets, triggers }, null, 2))

const tools = new Map()
const subagents = {
  list: () => ['mock-provider'],
  startActivation: async () => ({
    childId: 'child-1',
    result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'done' }),
  }),
  interrupt: () => {},
}
apply({
  tools: { register: tool => tools.set(tool.name, tool) },
  get: key => (key === 'subagents' ? subagents
    : key === 'agents' ? { currentInitiator: () => ({ id: 'parent' }) } : undefined),
  logger: { info: () => {}, warn: () => {} },
}, { autoDispatch: true, startupDelayMs: 0, maxConcurrent: 1 })

// 等启动恢复 + dispatch 落盘。
await new Promise(resolve => setTimeout(resolve, 800))

const store = JSON.parse(await readFile(join(dir, 'tickets.json'), 'utf8'))
check('open 票的 trigger 在修剪后保留', 'k0' in store.triggers, 'k0 ' + ('k0' in store.triggers ? '在' : '被剪掉'))
check('最新 trigger 保留', 'k5000' in store.triggers)
check('已结束票的 trigger 仍在', 'k1' in store.triggers)
check('修剪没有误删其余键', Object.keys(store.triggers).length === 5001, String(Object.keys(store.triggers).length))

await rm(dir, { recursive: true, force: true })
if (failures.length > 0) {
  console.log(`\nTRIGGER-PRUNE FAILED: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nALL PASS')
