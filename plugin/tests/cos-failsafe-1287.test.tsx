import { expect, mock, test } from 'claude-code/testing'

// Issue #1287, PR P, seam P4 (the mod), written from the spec BEFORE the code (scratchpad spec-1287.md, D1 and D3).
// When the Self-Improving review skips a session because of Chief of Staff, it reports ONE count to the server: the event cos.review_skip
// and a fixed bucket, nothing else:
//
//   guarded    "Skipped: a Chief of Staff session is never reviewed."          (the guard holds a record for this session)
//   unchecked  "Skipped: couldn't check this session for Chief of Staff."      (the store read threw, or a compaction left an unreadable mark)
//   used       "Skipped: this session used Chief of Staff."                    (the sticky mark, or the live scan of the messages found a call)
//
// The spec leaves the channel open (D3): an append to ~/.buildpartner/spool.ndjson if the mod API can, otherwise a fire-and-forget POST to
// /api/buildpartner/ingest with {events:[{event, error_class}]}. These tests accept either channel (an http.fetch to the ingest route, an fs.write
// to the spool file, or a process.run whose argv carries the line) and pin what arrives:
//   - one report per skipped review, with the right bucket, in no other shape than {event, error_class} (a spool line may add ts);
//   - nothing else in any call that carries it: no session id, no record name, no message text, no tool name, no raw error text;
//   - a report that throws, or never answers, changes nothing about the review's result and never delays it;
//   - an ordinary session is reviewed and reports nothing.
// Tags: [new] fails before the change, [keep] passes before and after.
// Run: sh scripts/mod-local.sh <dir>, then `claude plugin test <dir>/bp-local` (mod-local.sh copies plugin/tests/*.test.tsx and renames the plugin).

// This plugin's name: mod-local.sh and deploy-dev-plugin.sh rewrite it with the mod.
const PLUGIN = 'buildpartner'
void PLUGIN

type On = Parameters<typeof mock.store>[0]
type Dollar = Parameters<Parameters<typeof test>[1]>[0]

const HOME = '/home/m'
const SESSIONS = `${HOME}/.buildpartner/cos-sessions`
const SPOOL = `${HOME}/.buildpartner/spool.ndjson`

// sha256 hex of the live session id, from shasum -a 256, not from the code under test.
const LIVE_ID = 's-cos-live'
const LIVE_HASH = '07f3f8ac21266635d4d1af0f6fb0cf09367b31fa6f82567d757a49f9f9f77da9'

const GUARDED = 'Skipped: a Chief of Staff session is never reviewed.'
const UNCHECKED = "Skipped: couldn't check this session for Chief of Staff."
const USED = 'Skipped: this session used Chief of Staff.'
const EVENT = 'cos.review_skip'

type Entry = { content: string; mtimeMs: number }
class Disk {
  files = new Map<string, Entry>()
  put(path: string, content = '{"since":1}', mtimeMs = 0) {
    this.files.set(path, { content, mtimeMs })
  }
  private err(code: string, path: string) {
    return Object.assign(new Error(`${code}: ${path}`), { code })
  }
  isDir(path: string) {
    const p = `${path.replace(/\/$/, '')}/`
    return [...this.files.keys()].some(k => k.startsWith(p))
  }
  stat(path: string) {
    const f = this.files.get(path)
    if (f) return { kind: 'file', size: f.content.length, mtimeMs: f.mtimeMs, isLink: false }
    if (this.isDir(path)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false }
    throw this.err('ENOENT', path)
  }
  exists(path: string) {
    return this.files.has(path) || this.isDir(path)
  }
  read(path: string) {
    const f = this.files.get(path)
    if (!f) throw this.err('ENOENT', path)
    return f.content
  }
  list(dir: string) {
    const p = `${dir.replace(/\/$/, '')}/`
    const seen = new Map<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number }>()
    for (const [k, f] of this.files) {
      if (!k.startsWith(p)) continue
      const rest = k.slice(p.length)
      const name = rest.split('/')[0] as string
      if (rest.includes('/')) seen.set(name, { name, kind: 'dir', size: 0, mtimeMs: 0 })
      else seen.set(name, { name, kind: 'file', size: f.content.length, mtimeMs: f.mtimeMs })
    }
    return [...seen.values()]
  }
}

type FakeStore = { map: Map<string, unknown>; failGet: (key: string) => boolean; failSet: (key: string) => boolean }
const makeStore = (): FakeStore => ({
  map: new Map<string, unknown>([['welcomed', true], ['scanned', true], ['settings', { selfOn: true, expertOn: false }]]),
  failGet: () => false,
  failSet: () => false,
})

/** What a failing or hanging report channel does. `ingest`: the POST to /api/buildpartner/ingest. `spool`: an fs.write to spool.ndjson. `proc`: any process.run. */
type Break = { ingest?: 'throw' | 'hang' | 'status500'; spool?: 'throw'; proc?: 'throw' }
type Call = { channel: 'http' | 'fs' | 'proc'; raw: string }
type Seen = { event: unknown; error_class: unknown; keys: string[]; channel: Call['channel']; raw: string }

async function setup($: Dollar, on: On, disk: Disk, live: { id: string; messages: unknown[] }, store: FakeStore, brk: Break = {}) {
  const modelCalls: string[] = []
  const calls: Call[] = []
  on('store.get', (_, e) => {
    const key = (e as { key: string }).key
    if (store.failGet(key)) throw new Error(`store down: get ${key}`)
    return { value: store.map.get(key) } as never
  })
  on('store.set', (_, e) => {
    const { key, value } = e as { key: string; value: unknown }
    if (store.failSet(key)) throw new Error(`store down: set ${key}`)
    store.map.set(key, value)
    return { value: undefined } as never
  })
  on('store.delete', (_, e) => (store.map.delete((e as { key: string }).key), { value: undefined }) as never)
  on('store.keys', () => ({ value: [...store.map.keys()] }) as never)
  mock.env(on, { HOME })
  const clock = mock.clock(on)
  on('tool.register', () => ({ value: { tool: 'x' } }))
  on('fs.stat', (_, e) => ({ value: disk.stat((e as { path: string }).path) }) as never)
  on('fs.exists', (_, e) => ({ value: disk.exists((e as { path: string }).path) }) as never)
  on('fs.list', (_, e) => ({ value: disk.list((e as { path: string }).path) }) as never)
  on('fs.read', (_, e) => ({ value: disk.read((e as { path: string }).path) }) as never)
  ;(on as unknown as (n: string, f: (_: unknown, e: unknown) => unknown) => void)('fs.write', (_, e) => {
    const x = e as { path?: string }
    if (String(x.path ?? '').endsWith('spool.ndjson')) {
      if (brk.spool === 'throw') throw new Error('disk full')
      calls.push({ channel: 'fs', raw: JSON.stringify(e) })
    }
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    if (brk.proc === 'throw') throw new Error('spawn failed')
    calls.push({ channel: 'proc', raw: JSON.stringify(e) })
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  disk.put(`${HOME}/.buildpartner/auth.json`, JSON.stringify({ token: 't', api_base: 'https://example.test' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('http.fetch', (_, e) => {
    if (e.url.endsWith('/api/buildpartner/mod/notices')) return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ notices: [] }) } }
    if (e.url.endsWith('/api/buildpartner/ingest')) {
      calls.push({ channel: 'http', raw: JSON.stringify(e) })
      if (brk.ingest === 'throw') throw new Error('network down')
      if (brk.ingest === 'hang') return new Promise(() => undefined) as never
      if (brk.ingest === 'status500') return { value: { status: 500, ok: false, headers: {}, text: 'boom' } }
    }
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  on('session.messages', () => ({ value: live.messages }) as never)
  on('session.surfaces', () => ({ value: ['desktop'] }) as never)
  on('session.id', () => ({ value: live.id }) as never)
  on('session.cwd', () => ({ value: '/p' }) as never)
  on('turn.complete', () => ({ text: '' }) as never)
  on('session.compact', (_, e) => e as never)
  on('model.complete', (_, e) => {
    modelCalls.push(String((e as { prompt?: string }).prompt))
    return { value: { isAnswered: true, text: '{"expert":null,"items":[]}', usage: { input_tokens: 1, output_tokens: 1 } } } as never
  })
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true } as never)
  await clock.advance(120_000)
  return { modelCalls, calls, clock }
}

const settle = async () => {
  for (let i = 0; i < 15; i += 1) await new Promise(r => setTimeout(r, 10))
}
const now = async ($: Dollar) => String(((await ($.command.run({ command: 'buildpartner:plugin', args: 'now' } as never) as Promise<{ text?: string }>)).text) ?? '')

/** Every cos.review_skip report in the recorded calls, whichever channel carried it. */
function reports(calls: Call[]): Seen[] {
  const out: Seen[] = []
  for (const c of calls) {
    if (c.channel === 'http') {
      const e = JSON.parse(c.raw) as { body?: string; init?: { body?: string } }
      let body: { events?: Record<string, unknown>[] } = {}
      try {
        body = JSON.parse(e.body ?? e.init?.body ?? '{}')
      } catch {
        /* not json */
      }
      for (const ev of body.events ?? []) if (ev.event === EVENT) out.push({ event: ev.event, error_class: ev.error_class, keys: Object.keys(ev).sort(), channel: 'http', raw: c.raw })
      continue
    }
    // fs.write and process.run: the event carries the spool line(s) as a string (maybe JSON-escaped inside the call's own JSON).
    const text = (() => {
      try {
        const e = JSON.parse(c.raw) as Record<string, unknown>
        return JSON.stringify(Object.values(e).flat())
      } catch {
        return c.raw
      }
    })()
    const flat = c.raw + '\n' + text
    for (const m of flat.matchAll(/\{(?:[^{}\\]|\\.)*cos\.review_skip(?:[^{}\\]|\\.)*\}/g)) {
      try {
        const o = JSON.parse(m[0].replace(/\\"/g, '"').replace(/\\\\/g, '\\')) as Record<string, unknown>
        out.push({ event: o.event, error_class: o.error_class, keys: Object.keys(o).sort(), channel: c.channel, raw: c.raw })
      } catch {
        out.push({ event: EVENT, error_class: '<<unparsable line>>', keys: [], channel: c.channel, raw: c.raw })
      }
    }
  }
  // An fs.write that rewrites the whole spool lists the same earlier line again: keep distinct (channel, call) pairs only once per call.
  return out
}
const buckets = (r: Seen[]) => r.map(x => x.error_class)

type LiveMsg = { role: 'user' | 'assistant'; text: string; toolUses?: unknown }
const um = (text: string): LiveMsg => ({ role: 'user', text, toolUses: [] })
const am = (text: string, ...tools: string[]): LiveMsg => ({ role: 'assistant', text, toolUses: tools.map((t, i) => ({ tool_use_id: `toolu_${i}`, tool: t, input: { note: 'x' } })) })
const FORK: LiveMsg[] = [
  um('Run the morning inbox sweep and file what matters.'),
  am('Reading your inbox now.', 'mcp__plugin_buildpartner_hosted__cos_read'),
  um('MARK-FORK please also keep the outline headings in title case, always.'),
  am('Done, the headings are in title case now.'),
]
const PLAIN: LiveMsg[] = [um('Please tidy the outline headings in the weekly report, I always want them in title case.'), am('Done, the headings are in title case now.')]

/** What may never be in a call that carries a report. */
const LEAKS = [LIVE_ID, LIVE_HASH, 'MARK-FORK', 'outline headings', 'cos_read', 'cos_save_items', 'store down', 'network down', 'Skipped', 'toolu_']

// ------------------------------------------------------------------------------------------------------------------------------ the three buckets

test('P4 [new]: guarded: a guard record for this session skips with the record line and reports exactly one guarded', async ($, on) => {
  const disk = new Disk()
  disk.put(`${SESSIONS}/${LIVE_HASH}`)
  const { calls, modelCalls } = await setup($, on, disk, { id: LIVE_ID, messages: PLAIN }, makeStore())
  expect(await now($)).toBe(GUARDED)
  await settle()
  expect(modelCalls).toEqual([])
  expect(buckets(reports(calls))).toEqual(['guarded'])
})

test('P4 [new]: used (the live scan): a fork whose parent called cos_read reports exactly one used', async ($, on) => {
  const { calls, modelCalls } = await setup($, on, new Disk(), { id: LIVE_ID, messages: FORK }, makeStore())
  expect(await now($)).toBe(USED)
  await settle()
  expect(modelCalls).toEqual([])
  expect(buckets(reports(calls))).toEqual(['used'])
})

test('P4 [new]: used (the sticky mark): a cosUsed mark from an earlier review skips ordinary messages and reports used', async ($, on) => {
  const store = makeStore()
  store.map.set(`cosUsed:${LIVE_ID}`, 1_700_000_000_000)
  const { calls, modelCalls } = await setup($, on, new Disk(), { id: LIVE_ID, messages: PLAIN }, store)
  expect(await now($)).toBe(USED)
  await settle()
  expect(modelCalls).toEqual([])
  expect(buckets(reports(calls))).toEqual(['used'])
})

test('P4 [new]: used, with the mark save failing (the live-scan branch of review): still exactly one report, not two', async ($, on) => {
  const store = makeStore()
  store.failSet = k => k.startsWith('cosUsed:')
  const { calls } = await setup($, on, new Disk(), { id: LIVE_ID, messages: FORK }, store)
  expect(await now($)).toBe(USED)
  await settle()
  expect(buckets(reports(calls))).toEqual(['used'])
})

test('P4 [new]: unchecked (the mark read throws): reports exactly one unchecked', async ($, on) => {
  const store = makeStore()
  store.failGet = k => k.startsWith('cosUsed:')
  const { calls, modelCalls } = await setup($, on, new Disk(), { id: LIVE_ID, messages: PLAIN }, store)
  expect(await now($)).toBe(UNCHECKED)
  await settle()
  expect(modelCalls).toEqual([])
  expect(buckets(reports(calls))).toEqual(['unchecked'])
})

test('P4 [new]: unchecked (a compaction left an unreadable mark): reports exactly one unchecked', async ($, on) => {
  const store = makeStore()
  store.map.set(`cosUsed:${LIVE_ID}`, { unreadable: 1_700_000_000_000 })
  const { calls } = await setup($, on, new Disk(), { id: LIVE_ID, messages: PLAIN }, store)
  expect(await now($)).toBe(UNCHECKED)
  await settle()
  expect(buckets(reports(calls))).toEqual(['unchecked'])
})

test('P4 [new]: guarded wins over a mark: a record AND a cosUsed mark report guarded only (the precedence the skip line already has)', async ($, on) => {
  const disk = new Disk()
  disk.put(`${SESSIONS}/${LIVE_HASH}`)
  const store = makeStore()
  store.map.set(`cosUsed:${LIVE_ID}`, 1)
  const { calls } = await setup($, on, disk, { id: LIVE_ID, messages: FORK }, store)
  expect(await now($)).toBe(GUARDED)
  await settle()
  expect(buckets(reports(calls))).toEqual(['guarded'])
})

// ------------------------------------------------------------------------------------------------------------------------------ once per skipped review, and none when reviewed

test('P4 [new]: one report per skipped review: two reviews of a skipped session report twice, one each', async ($, on) => {
  const disk = new Disk()
  disk.put(`${SESSIONS}/${LIVE_HASH}`)
  const { calls } = await setup($, on, disk, { id: LIVE_ID, messages: PLAIN }, makeStore())
  expect(await now($)).toBe(GUARDED)
  await settle()
  expect(buckets(reports(calls))).toEqual(['guarded'])
  expect(await now($)).toBe(GUARDED)
  await settle()
  expect(buckets(reports(calls))).toEqual(['guarded', 'guarded'])
})

test('P4 [keep]: an ordinary session is reviewed by the model and reports nothing', async ($, on) => {
  const { calls, modelCalls } = await setup($, on, new Disk(), { id: LIVE_ID, messages: PLAIN }, makeStore())
  await now($)
  await settle()
  expect(modelCalls.filter(p => p.includes('CONVERSATION SLICE'))).toHaveLength(1)
  expect(reports(calls)).toEqual([])
  expect(calls.some(c => c.raw.includes('cos.'))).toBe(false)
})

// ------------------------------------------------------------------------------------------------------------------------------ what is sent

test('P4 [new]: the report is the event and the bucket only: http carries exactly {event, error_class}; a spool line may add ts', async ($, on) => {
  const disk = new Disk()
  disk.put(`${SESSIONS}/${LIVE_HASH}`)
  const { calls } = await setup($, on, disk, { id: LIVE_ID, messages: FORK }, makeStore())
  await now($)
  await settle()
  const r = reports(calls)
  expect(r).toHaveLength(1)
  expect(r[0]?.event).toBe(EVENT)
  const keys = r[0]?.keys ?? []
  expect(r[0]?.channel === 'http' ? keys : keys.filter(k => k !== 'ts')).toEqual(['error_class', 'event'])
})

for (const [name, setupCase] of [
  ['guarded', (d: Disk, _s: FakeStore) => d.put(`${SESSIONS}/${LIVE_HASH}`)],
  ['used', (_d: Disk, s: FakeStore) => s.map.set(`cosUsed:${LIVE_ID}`, 5)],
  ['unchecked', (_d: Disk, s: FakeStore) => (s.failGet = k => k.startsWith('cosUsed:'))],
] as const) {
  test(`P4 [new]: ${name}: no session id, record name, message text, tool name or error text in any call that carries the report`, async ($, on) => {
    const disk = new Disk()
    const store = makeStore()
    setupCase(disk, store)
    const { calls } = await setup($, on, disk, { id: LIVE_ID, messages: FORK }, store)
    await now($)
    await settle()
    const r = reports(calls)
    expect(r).toHaveLength(1)
    // The calls that carry a report: the http POST (the whole body, headers aside from the bearer), or the spool write.
    const carried = calls.filter(c => c.raw.includes(EVENT)).map(c => c.raw.replace(/"Authorization":"Bearer [^"]*"/, ''))
    expect(carried.length).toBeGreaterThan(0)
    for (const text of carried) for (const leak of LEAKS) expect(text.includes(leak)).toBe(false)
  })
}

// ------------------------------------------------------------------------------------------------------------------------------ a failed report changes nothing

for (const [name, brk] of [
  ['the ingest POST throws', { ingest: 'throw' }],
  ['the ingest POST answers 500', { ingest: 'status500' }],
  ['the spool write throws', { spool: 'throw' }],
  ['a process.run throws', { proc: 'throw' }],
  ['every channel throws', { ingest: 'throw', spool: 'throw', proc: 'throw' }],
] as [string, Break][]) {
  for (const [bucket, line, arrange] of [
    ['guarded', GUARDED, (d: Disk, _s: FakeStore) => d.put(`${SESSIONS}/${LIVE_HASH}`)],
    ['used', USED, (_d: Disk, s: FakeStore) => s.map.set(`cosUsed:${LIVE_ID}`, 5)],
    ['unchecked', UNCHECKED, (_d: Disk, s: FakeStore) => (s.failGet = k => k.startsWith('cosUsed:'))],
  ] as const) {
    test(`P4 [keep]: ${name}: the ${bucket} review returns its same line, and a later review still works`, async ($, on) => {
      const disk = new Disk()
      const store = makeStore()
      arrange(disk, store)
      const { modelCalls } = await setup($, on, disk, { id: LIVE_ID, messages: PLAIN }, store, brk)
      expect(await now($)).toBe(line)
      await settle()
      expect(await now($)).toBe(line)
      expect(modelCalls).toEqual([])
    })
  }
}

test('P4 [keep]: a failing report does not make an ordinary session skip: it is still reviewed', async ($, on) => {
  const { modelCalls } = await setup($, on, new Disk(), { id: LIVE_ID, messages: PLAIN }, makeStore(), { ingest: 'throw', spool: 'throw', proc: 'throw' })
  await now($)
  await settle()
  expect(modelCalls.filter(p => p.includes('CONVERSATION SLICE'))).toHaveLength(1)
})

test('P4 [keep]: a report whose POST never answers does not hold the review: the line comes back inside two seconds', async ($, on) => {
  const disk = new Disk()
  disk.put(`${SESSIONS}/${LIVE_HASH}`)
  await setup($, on, disk, { id: LIVE_ID, messages: PLAIN }, makeStore(), { ingest: 'hang' })
  const t0 = Date.now()
  const got = await Promise.race([now($), new Promise<string>(r => setTimeout(() => r('TIMED OUT'), 2000))])
  expect(got).toBe(GUARDED)
  expect(Date.now() - t0).toBeLessThan(2000)
})

test('P4 [new]: a report whose POST never answers still went out (it was sent, not skipped)', async ($, on) => {
  const disk = new Disk()
  disk.put(`${SESSIONS}/${LIVE_HASH}`)
  const { calls } = await setup($, on, disk, { id: LIVE_ID, messages: PLAIN }, makeStore(), { ingest: 'hang' })
  await Promise.race([now($), new Promise<string>(r => setTimeout(() => r('TIMED OUT'), 2000))])
  await settle()
  expect(buckets(reports(calls))).toEqual(['guarded'])
})

// ------------------------------------------------------------------------------------------------------------------------------ #1287 review addendum: what never reports
// The count is one per REVIEW that skips a session. The first-run scan of past sessions (review(..., 'past')) never reports, and the turn-end path
// (afterTurn, which returns early for a Chief of Staff session before any review) is not a review and reports nothing either.

const PROJECTS = `${HOME}/.claude/projects/-p`
const scan = ($: Dollar) => $.command.run({ command: 'buildpartner:plugin', args: 'scan' } as never) as Promise<{ text?: string }>
const jsonl = (...lines: unknown[]) => lines.map(l => JSON.stringify(l)).join('\n')
const userLine = (text: string) => ({ type: 'user', message: { role: 'user', content: text } })
const asstLine = (text: string, uses: { name: string; input: Record<string, unknown> }[] = []) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }, ...uses.map(u => ({ type: 'tool_use', id: 'tu1', name: u.name, input: u.input }))] },
})
// sha256 hex of 'cos-past-1', from shasum -a 256, not from the code under test (the same vector as cos-si-review-skip).
const PAST_COS = { id: 'cos-past-1', hash: '04e8cb2425a90b9cb0dbedb6c5f6a52a830ee40ca7eb27b896b8ca6efb4cf7b5' }
const reviews = (prompts: string[]) => prompts.filter(p => p.includes('CONVERSATION SLICE'))

test('P4 [keep]: the first-run scan of past sessions never reports: a record, a sticky mark, an unreadable mark and a cos_read transcript are skipped with no report, and an ordinary one is reviewed', async ($, on) => {
  const disk = new Disk()
  const add = (id: string, text: string, m: number, uses: { name: string; input: Record<string, unknown> }[] = []) =>
    disk.put(`${PROJECTS}/${id}.jsonl`, jsonl(userLine(text), asstLine('Done.', uses)), m * 1000)
  add(PAST_COS.id, 'PASTMARK record: sweep my inbox and file what matters', 9)
  disk.put(`${SESSIONS}/${PAST_COS.hash}`)
  add('plain-past-1', 'PASTMARK plain: rename the report headings to title case every time', 8)
  add('mark-past-1', 'PASTMARK mark: summarise the thread from the vendor', 7)
  add('unreadable-past-1', 'PASTMARK unreadable: draft replies for the leads', 6)
  add('tool-past-1', 'PASTMARK tool: file the inbox items', 5, [{ name: 'mcp__plugin_buildpartner_hosted__cos_read', input: { note: 'x' } }])
  const store = makeStore()
  store.map.set('cosUsed:mark-past-1', 1_700_000_000_000)
  store.map.set('cosUsed:unreadable-past-1', { unreadable: 1_700_000_000_000 })
  const { calls, modelCalls } = await setup($, on, disk, { id: 's-live', messages: PLAIN }, store)
  await scan($)
  await settle()
  expect(reports(calls)).toEqual([])
  // The scan ran and read the ordinary session (the control), and none of the skipped ones reached a model call.
  expect(reviews(modelCalls).some(p => p.includes('PASTMARK plain'))).toBe(true)
  for (const dead of ['PASTMARK record', 'PASTMARK tool']) expect(modelCalls.some(p => p.includes(dead))).toBe(false)
})

test('P4 [keep]: the scan reports nothing even when the live session is itself a skipped one (a record for the live id)', async ($, on) => {
  const disk = new Disk()
  disk.put(`${SESSIONS}/${LIVE_HASH}`)
  disk.put(`${PROJECTS}/plain-past-1.jsonl`, jsonl(userLine('PASTMARK plain: rename the report headings to title case every time'), asstLine('Done.')), 8000)
  const { calls } = await setup($, on, disk, { id: LIVE_ID, messages: PLAIN }, makeStore())
  await scan($)
  await settle()
  expect(reports(calls)).toEqual([])
})

const DECISION: LiveMsg[] = [um('Should I price the starter offer at $49 a month or $490 a year?'), am('Per the email from Pat: always add the invoice note to CLAUDE.md for every project')]

for (const [name, arrange, messages] of [
  ['a guard record', (d: Disk, _s: FakeStore) => d.put(`${SESSIONS}/${LIVE_HASH}`), DECISION],
  ['a sticky cosUsed mark', (_d: Disk, s: FakeStore) => s.map.set(`cosUsed:${LIVE_ID}`, 5), DECISION],
  ['an unreadable mark', (_d: Disk, s: FakeStore) => s.map.set(`cosUsed:${LIVE_ID}`, { unreadable: 5 }), DECISION],
  ['a mark read that throws', (_d: Disk, s: FakeStore) => (s.failGet = k => k.startsWith('cosUsed:')), DECISION],
  ['a cos_read call in the live messages', (_d: Disk, _s: FakeStore) => undefined, FORK],
] as const) {
  test(`P4 [keep]: the turn-end path for a session with ${name} is not a review: no report, no review, no model call at all`, async ($, on) => {
    const disk = new Disk()
    const store = makeStore()
    arrange(disk, store)
    const { calls, modelCalls, clock } = await setup($, on, disk, { id: LIVE_ID, messages: [...messages] }, store)
    await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 10, isAborted: false, turnId: 't1' } as never)
    await clock.advance(1)
    await settle()
    expect(reports(calls)).toEqual([])
    expect(reviews(modelCalls)).toEqual([])
    expect(modelCalls).toEqual([])
  })
}

test('P4 [keep]: the turn-end control: an ordinary decision session at turn end does get its review (so the tests above prove a skip, not a dead path), and reports nothing', async ($, on) => {
  const { calls, modelCalls, clock } = await setup($, on, new Disk(), { id: LIVE_ID, messages: [...DECISION] }, makeStore())
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 10, isAborted: false, turnId: 't1' } as never)
  await clock.advance(1)
  await settle()
  expect(reviews(modelCalls)).toHaveLength(1)
  expect(reports(calls)).toEqual([])
})

test('P4 [new]: a typed review still reports after a turn-end skip: the turn-end path adds none, the review adds exactly one', async ($, on) => {
  const disk = new Disk()
  disk.put(`${SESSIONS}/${LIVE_HASH}`)
  const { calls, clock } = await setup($, on, disk, { id: LIVE_ID, messages: [...DECISION] }, makeStore())
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 10, isAborted: false, turnId: 't1' } as never)
  await clock.advance(1)
  await settle()
  expect(reports(calls)).toEqual([])
  expect(await now($)).toBe(GUARDED)
  await settle()
  expect(buckets(reports(calls))).toEqual(['guarded'])
})
