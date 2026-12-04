// Retry-state consistency tests.
//
// Two states the earlier suites did not pin down:
//   1. A reopened Ticket must get its own retry budget. The counter is persisted on the row,
//      so without an explicit reset a Ticket that already exhausted its retries would be
//      reopened and then fail terminally on the very first error.
//   2. A retry waiting in its backoff window must not fire after the Ticket is cancelled.
//      The timer re-reads the store before requeueing; this pins that down.
//
// Like the other suites, each scenario runs in its own child process because the store
// directory is a module-level constant.
//
//   node test/retry-consistency.mjs
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const scenario = process.argv[2]

if (scenario) {
  await runScenario(scenario)
} else {
  let failed = 0
  for (const name of ['reopen-resets-retry-budget', 'cancel-during-backoff']) {
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [self, name], { stdio: 'inherit' })
      child.on('exit', resolve)
    })
    if (code !== 0) failed++
  }
  console.log(failed === 0 ? '\nALL PASS' : `\nFAILED scenarios: ${failed}`)
  process.exit(failed === 0 ? 0 : 1)
}

async function runScenario(name) {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const dir = await mkdtemp(join(tmpdir(), `sa-retry-${name}-`))
  process.env.DSH_SUPERAGENT_MINI_DIR = dir
  const { apply } = await import('../index.js')

  const failures = []
  const check = (label, ok, detail) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  [${name}] ${label}${detail ? ` — ${detail}` : ''}`)
    if (!ok) failures.push(label)
  }

  const tools = new Map()
  let activations = 0
  const failLater = () => new Promise((_, reject) => {
    // Reject on a later tick so dispatchTicket can attach its handler first.
    setTimeout(() => reject(new Error(`boom #${activations}`)), 0)
  })
  const subagents = {
    list: () => ['mock-provider'],
    startActivation: async () => {
      activations++
      return { childId: `child-${activations}`, result: failLater() }
    },
    interrupt: () => {},
  }
  apply({
    tools: { register: (tool) => tools.set(tool.name, tool) },
    get: (key) => (key === 'subagents' ? subagents
      : key === 'agents' ? { currentInitiator: () => ({ id: 'parent' }) } : undefined),
    logger: { info: () => {}, warn: () => {} },
  }, { autoDispatch: true, maxConcurrent: 1, startupDelayMs: 0, executorTimeoutMs: 1_000, maxRetries: 1 })

  const request = tools.get('superagent_request')
  const ticketTool = tools.get('superagent_ticket')
  const accepted = await request.execute({ text: `retry ${name}`, sender: 'u', title: name })
  const ticketId = accepted.ticket?.ticket_id
  check('request accepted', accepted.decision === 'accept', accepted.decision)

  const readTicket = async () => {
    const store = JSON.parse(await readFile(join(dir, 'tickets.json'), 'utf8'))
    return store.tickets.find(t => t.id === ticketId)
  }
  const waitFor = async (predicate, timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    let last
    while (Date.now() < deadline) {
      last = await readTicket()
      if (last && predicate(last)) return last
      await new Promise(r => setTimeout(r, 40))
    }
    return last
  }
  const terminal = t => t && t.status === 'ended'

  if (name === 'reopen-resets-retry-budget') {
    const first = await waitFor(terminal, 10_000)
    check('first round ended', first?.assignment?.status === 'failed', first?.assignment?.status)
    check('first round used both attempts', activations === 2, `activations: ${activations}`)
    check('_attempts persisted after exhaustion', first?._attempts === 2, String(first?._attempts))

    const reopened = await ticketTool.execute({ action: 'reply', ticket_id: ticketId, text: '再试一次' })
    check('reply reopened the ticket', reopened?.outcome === 'redispatched', reopened?.outcome ?? reopened?.error)
    const stored = await readTicket()
    check('reopen cleared _attempts', stored._attempts === undefined, String(stored._attempts))

    const second = await waitFor(terminal, 10_000)
    check('second round ended', second?.assignment?.status === 'failed', second?.assignment?.status)
    // A fresh budget means two more activations, not one.
    check('second round got its own retry budget', activations === 4, `activations: ${activations}`)
  }

  if (name === 'cancel-during-backoff') {
    const waiting = await waitFor(t => t.assignment?.status === 'pending' && t.assignment?.retry_at, 5_000)
    check('failure scheduled a retry', Boolean(waiting?.assignment?.retry_at), waiting?.assignment?.status)
    check('only one activation so far', activations === 1, `activations: ${activations}`)

    const cancelled = await ticketTool.execute({ action: 'cancel', ticket_id: ticketId, reason: 'stop during backoff' })
    check('cancel accepted', cancelled?.outcome !== undefined || cancelled?.ticket_id !== undefined, JSON.stringify(cancelled).slice(0, 80))

    // Backoff for attempt 1 is 1s. Wait past it: the timer must re-read the store and bail.
    await new Promise(r => setTimeout(r, 1_600))
    const after = await readTicket()
    check('no retry fired after cancel', activations === 1, `activations: ${activations}`)
    check('ticket stayed ended', after?.status === 'ended', after?.status)
    check('assignment stayed cancelled', after?.assignment?.status === 'cancelled', after?.assignment?.status)
  }

  await rm(dir, { recursive: true, force: true })
  if (failures.length > 0) {
    console.log(`\n${name}: FAILED → ${failures.join(', ')}`)
    process.exit(1)
  }
  console.log(`${name}: ok\n`)
}
