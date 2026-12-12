// Config-boundary test for dsh-superagent-mini.
//
// Bug this guards against: `Math.max(1, Number(config.maxConcurrent ?? 2))` with
// maxConcurrent = NaN evaluates to NaN. `runningCount < NaN` is always false, so
// pump() never dispatches anything and the queue stalls with no error at all.
//
// STORE_DIR / STORE_FILE are module-level constants read at import time, so every
// case runs in its own child process — same reason as test/stress.mjs.
//
//   node test/config.mjs            # all cases
//   node test/config.mjs 'maxConcurrent=NaN'   # one case
//
// Exit code: 0 all pass / 1 any case failed.
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const one = process.argv.find(a => a.startsWith('--one='))
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const now = () => Date.now()

const CASES = [
  { name: 'maxConcurrent=NaN', config: { maxConcurrent: NaN }, expect: { maxConcurrent: 2 }, warn: true },
  { name: 'maxConcurrent=Infinity', config: { maxConcurrent: Infinity }, expect: { maxConcurrent: 2 }, warn: true },
  { name: 'maxConcurrent=-5', config: { maxConcurrent: -5 }, expect: { maxConcurrent: 1 }, warn: true },
  { name: 'maxConcurrent=2.5', config: { maxConcurrent: 2.5 }, expect: { maxConcurrent: 2 }, warn: true },
  { name: 'maxConcurrent="3"', config: { maxConcurrent: '3' }, expect: { maxConcurrent: 3 }, warn: false },
  { name: 'maxConcurrent=null', config: { maxConcurrent: null }, expect: { maxConcurrent: 1 }, warn: true },
  { name: 'maxConcurrent=1e9', config: { maxConcurrent: 1e9 }, expect: { maxConcurrent: 64 }, warn: true },
  { name: 'maxConcurrent="abc"', config: { maxConcurrent: 'abc' }, expect: { maxConcurrent: 2 }, warn: true },
  { name: 'executorTimeoutMs=NaN', config: { executorTimeoutMs: NaN }, expect: { executorTimeoutMs: 1_800_000 }, warn: true },
  { name: 'executorTimeoutMs=-1', config: { executorTimeoutMs: -1 }, expect: { executorTimeoutMs: 1_000 }, warn: true },
  { name: 'maxRetries=NaN', config: { maxRetries: NaN }, expect: { maxRetries: 1 }, warn: true },
  { name: 'maxRetries=1e9', config: { maxRetries: 1e9 }, expect: { maxRetries: 100 }, warn: true },
  { name: 'startupDelayMs=NaN', config: { startupDelayMs: NaN }, expect: {}, warn: true },
]

// ================= 子进程模式：只跑一个 case =================
if (one) {
  const name = one.slice('--one='.length)
  const c = CASES.find(x => x.name === name)
  const failures = []
  const check = (label, ok, detail) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
    if (!ok) failures.push(label)
  }
  if (!c) { console.log(`FAIL  未知 case: ${name}`); process.exit(2) }

  const dir = await mkdtemp(join(tmpdir(), 'sa-cfg-'))
  process.env.DSH_SUPERAGENT_MINI_DIR = dir
  const { apply } = await import('../index.js')

  const tools = new Map()
  const logs = []
  const subagents = {
    list: () => ['mock-provider'],
    startActivation: async () => ({
      childId: 'child-1',
      result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'done' }),
    }),
    interrupt: () => {},
  }
  const t0 = now()
  apply({
    tools: { register: (tool) => tools.set(tool.name, tool) },
    get: (key) => (key === 'subagents' ? subagents
      : key === 'agents' ? { currentInitiator: () => ({ id: 'parent' }) } : undefined),
    logger: { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) },
  }, { autoDispatch: true, startupDelayMs: 0, ...c.config })

  try {
    // startupDelayMs 非法时回退 1500ms，pump 要等它。先等回退值再发请求，
    // 把「队列能不能动」和「启动延迟」两件事分开。
    if ('startupDelayMs' in c.config) await sleep(2_200)

    const request = tools.get('superagent_request')
    const accepted = await request.execute({ text: `cfg ${name}`, sender: 'u' })
    check('请求被接受', accepted?.decision === 'accept', accepted?.decision)

    // 核心回归：非法配置不能让队列停摆。
    let settled = false
    const deadline = now() + 8_000
    while (now() < deadline) {
      try {
        const store = JSON.parse(await readFile(join(dir, 'tickets.json'), 'utf8'))
        if (store.tickets.length > 0 && store.tickets.every(t => t.status === 'ended')) { settled = true; break }
      } catch {}
      await sleep(20)
    }
    check('请求最终完成（队列没有停摆）', settled, settled ? `${now() - t0}ms` : '8s 内未结束')

    const health = await tools.get('superagent_health').execute({})
    for (const [key, want] of Object.entries(c.expect)) {
      check(`health.config.${key}`, health.config[key] === want, `${health.config[key]} / 期望 ${want}`)
    }
    if (c.warn) {
      check('非法值有告警', logs.some(l => l.includes('config.') && (l.includes('默认值') || l.includes('超出'))),
        logs.filter(l => l.includes('config.')).slice(0, 1).join('') || '没有 config 告警')
    }
  } finally {
    await sleep(100)
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }

  const bad = [...new Set(failures)]
  console.log(bad.length ? `CASE FAILED: ${bad.join('; ')}` : 'CASE PASS')
  process.exit(bad.length === 0 ? 0 : 1)
}

// ================= 主进程模式：调度各 case =================
const want = process.argv.slice(2).filter(a => !a.startsWith('--'))
const todo = want.length ? CASES.filter(c => want.includes(c.name)) : CASES
let failed = 0
const t0 = now()
for (const c of todo) {
  console.log(`\n=== ${c.name} ===`)
  const r = spawnSync(process.execPath, [self, `--one=${c.name}`], { encoding: 'utf8', timeout: 30_000 })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  process.stdout.write(out.split('\n').filter(l => l.trim()).map(l => `  ${l}`).join('\n') + '\n')
  if (r.status !== 0) failed++
}
console.log(`\n总耗时 ${now() - t0}ms，${todo.length - failed}/${todo.length} 个配置用例通过`)
console.log(failed === 0 ? 'ALL PASS' : `CONFIG FAILED: ${failed} 个用例`)
process.exit(failed === 0 ? 0 : 1)
