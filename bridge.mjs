#!/usr/bin/env node
/**
 * DSH Bridge — 最小只读版。
 *
 * 读 <store>/tickets.json，通过 loopback HTTP 暴露 Mission 状态与事件。
 * 只读：没有任何写接口。Ticket store 的唯一写者是 dsh-superagent-mini，
 * Bridge 不做第二个写者——跨进程探针已经证明多写者会丢更新。
 *
 * 用法:
 *   node bridge.mjs [--port=7788] [--token=<secret>]
 *
 * 接口:
 *   GET /health
 *   GET /missions[?status=open|ended]
 *   GET /missions/:id
 *   GET /missions/:id/events?after=<event_id>
 *
 * 有 token 时要求 Authorization: Bearer <token>。
 * 只监听 127.0.0.1，并校验 Host 为 loopback。
 */
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const flag = (name) => {
  const value = args.find(a => a.startsWith(`--${name}=`))
  return value ? value.slice(name.length + 3) : undefined
}
const PORT = Number(flag('port') ?? 7788)
const TOKEN = flag('token') ?? process.env.DSH_BRIDGE_TOKEN ?? null
const STORE_FILE = process.env.DSH_SUPERAGENT_MINI_DIR
  ? join(process.env.DSH_SUPERAGENT_MINI_DIR, 'tickets.json')
  : join(process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh'), 'superagent-mini', 'tickets.json')

async function readStore() {
  try {
    return JSON.parse(await readFile(STORE_FILE, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return { tickets: [], triggers: {} }
    throw error
  }
}

// event_id 用 journal 下标 + 1：journal 是 append-only，下标单调，够客户端做增量拉取。
const eventsOf = (ticket) => (ticket.journal ?? []).map((entry, index) => ({ event_id: index + 1, ...entry }))
const summarize = (ticket) => ({
  id: ticket.id,
  status: ticket.status,
  title: ticket.title,
  sender: ticket.sender,
  thread: ticket.thread,
  attempts: ticket._attempts ?? 0,
  assignment: ticket.assignment
    ? { executor: ticket.assignment.executor ?? null, status: ticket.assignment.status ?? null }
    : null,
  created_at: ticket.created_at,
})

const send = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host ?? ''
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(res, 403, { error: 'loopback only' })
    if (TOKEN && (req.headers.authorization ?? '') !== `Bearer ${TOKEN}`) {
      return send(res, 401, { error: 'unauthorized' })
    }
    if (req.method !== 'GET') return send(res, 405, { error: 'read-only bridge' })

    const url = new URL(req.url, `http://${host}`)
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts.length === 1 && parts[0] === 'health') return send(res, 200, { ok: true, store: STORE_FILE })
    if (parts[0] !== 'missions') return send(res, 404, { error: 'not found' })

    const store = await readStore()
    const tickets = store.tickets ?? []

    if (parts.length === 1) {
      const status = url.searchParams.get('status')
      const rows = tickets
        .filter(t => !status || t.status === status)
        .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
      return send(res, 200, { count: rows.length, missions: rows.map(summarize) })
    }

    const id = parts[1]
    const ticket = tickets.find(t => t.id === id)
    if (!ticket) return send(res, 404, { error: 'mission not found', id })

    if (parts[2] === 'events') {
      const after = Number(url.searchParams.get('after') ?? 0)
      return send(res, 200, {
        mission_id: id,
        events: eventsOf(ticket).filter(event => event.event_id > after),
      })
    }
    if (parts.length === 2) {
      return send(res, 200, { mission: { ...summarize(ticket), journal: eventsOf(ticket).slice(-20) } })
    }
    return send(res, 404, { error: 'not found' })
  } catch (error) {
    send(res, 500, { error: String(error?.message ?? error) })
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`dsh bridge (read-only) on http://127.0.0.1:${PORT}`)
})
