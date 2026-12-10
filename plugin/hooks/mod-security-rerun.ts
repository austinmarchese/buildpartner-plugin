// BuildPartner.ai mod, security audit re-run (#1167 A): what the member's setup looks like as hashes, and whether something risky
// is new since the last audit. Pure: no engine, no clock, no disk, no network. self-improving.tsx reads the files and hands the
// raw texts in; this module only parses and hashes them.
//
// Privacy: a snapshot holds FNV-1a hashes of names, commands and paths, never the names themselves. The store is keyed by a hash of
// the session folder. Nothing here leaves the machine.

export type Category = 'mcp' | 'plugins' | 'hooks' | 'rls' | 'deps' | 'routes'
export type Snapshot = { at: number; mcp: string[]; plugins: string[]; hooks: string[]; deps: string[]; migrations: string[]; rls: string[]; routes: string[] }
export type SnapshotInput = {
  cwd: string
  claudeJson?: unknown
  userSettings?: unknown
  mcpJson?: unknown
  projectSettings?: readonly unknown[]
  packageJson?: unknown
  requirements?: unknown
  migrations?: readonly { name: string; text?: string | null }[]
  routes?: readonly string[]
}

const MAX_TEXT = 2 * 1024 * 1024
const MAX_MIGRATION_TEXT = 256 * 1024
const MAX_MIGRATIONS_TESTED = 50
const MAX_ENTRIES = 5000
const MAX_PROJECTS = 20
const MAX_DEPTH = 8
const RLS_RE = /(disable|enable)\s+row\s+level\s+security|(create|alter|drop)\s+policy\b/i
const FIELDS = ['mcp', 'plugins', 'hooks', 'deps', 'migrations', 'rls', 'routes'] as const

/** FNV-1a 32-bit over the UTF-8 bytes, as 8 lowercase hex digits. */
export function hashOf(s: string): string {
  let h = 0x811c9dc5
  for (const b of new TextEncoder().encode(s)) {
    h ^= b
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** A file's JSON as an object, or null: not a string, over 2 MB, unparsable, or not an object. */
function parse(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT) return null
  try {
    const v: unknown = JSON.parse(text)
    return isObj(v) ? v : null
  } catch {
    return null
  }
}

const keysOf = (v: unknown): string[] => (isObj(v) ? Object.keys(v) : [])

/** Every string under a "command" key, at any depth below hooks. */
function commandsIn(v: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > MAX_DEPTH || !v || typeof v !== 'object') return out
  if (Array.isArray(v)) {
    for (const x of v) commandsIn(x, depth + 1, out)
    return out
  }
  for (const [k, x] of Object.entries(v)) {
    if (k === 'command' && typeof x === 'string') out.push(x)
    else commandsIn(x, depth + 1, out)
  }
  return out
}

const uniq = (names: readonly string[]): string[] => [...new Set(names)].sort().slice(0, MAX_ENTRIES)

/**
 * The snapshot of one project's setup. Every name is hashed. A migration counts as new, and its text is tested for row level
 * security changes, only when the stored snapshot (prev) does not already hold it; at most 50 new ones, each at most 256 KB.
 * Never mutates its arguments.
 */
export function snapshotOf(input: SnapshotInput, prev: Snapshot | null, now: number): Snapshot {
  const mcp: string[] = []
  const plugins: string[] = []
  const hooks: string[] = []
  const deps: string[] = []

  const claude = parse(input.claudeJson)
  if (claude) {
    mcp.push(...keysOf(claude.mcpServers))
    const projects = claude.projects
    if (isObj(projects) && Object.prototype.hasOwnProperty.call(projects, input.cwd)) {
      const mine = projects[input.cwd]
      if (isObj(mine)) mcp.push(...keysOf(mine.mcpServers))
    }
  }

  const settings = (text: unknown, withMcp: boolean) => {
    const o = parse(text)
    if (!o) return
    if (isObj(o.enabledPlugins)) plugins.push(...Object.keys(o.enabledPlugins).filter(k => (o.enabledPlugins as Record<string, unknown>)[k] === true))
    hooks.push(...commandsIn(o.hooks))
    if (withMcp) mcp.push(...keysOf(o.mcpServers))
  }
  settings(input.userSettings, false)
  for (const t of Array.isArray(input.projectSettings) ? input.projectSettings : []) settings(t, true)

  const mcpJson = parse(input.mcpJson)
  if (mcpJson) mcp.push(...keysOf(mcpJson.mcpServers))

  const pkg = parse(input.packageJson)
  if (pkg) deps.push(...keysOf(pkg.dependencies), ...keysOf(pkg.devDependencies))

  if (typeof input.requirements === 'string' && input.requirements.length <= MAX_TEXT) {
    for (const raw of input.requirements.split('\n')) {
      const line = raw.trim()
      if (line === '' || line.startsWith('#') || /^(git\+|-e|-r|--|https?:\/\/)/.test(line)) continue
      const name = /^[A-Za-z0-9][A-Za-z0-9._-]*/.exec(line)?.[0]
      if (name) deps.push(name)
    }
  }

  const known = new Set(prev?.migrations ?? [])
  const migrations: string[] = []
  const rls: string[] = []
  let tested = 0
  for (const m of Array.isArray(input.migrations) ? input.migrations : []) {
    if (!m || typeof m.name !== 'string') continue
    const h = hashOf(m.name)
    migrations.push(h)
    if (known.has(h) || typeof m.text !== 'string' || m.text.length > MAX_MIGRATION_TEXT || tested >= MAX_MIGRATIONS_TESTED) continue
    tested++
    if (RLS_RE.test(m.text)) rls.push(h)
  }

  return {
    at: now,
    mcp: uniq(mcp.map(hashOf)),
    plugins: uniq(plugins.map(hashOf)),
    hooks: uniq(hooks.map(hashOf)),
    deps: uniq(deps.map(hashOf)),
    migrations: uniq(migrations),
    rls: uniq(rls),
    routes: uniq((Array.isArray(input.routes) ? input.routes : []).filter(r => typeof r === 'string').map(hashOf)),
  }
}

/**
 * What is new in cur compared with prev, never what went away. Any new mcp, plugins, hooks or rls entry fires. New deps count
 * from 3, new routes from 2, and those two fire only together. Categories come back in the nudge's order.
 */
export function riskDiff(prev: Snapshot | null, cur: Snapshot): { fire: boolean; categories: Category[] } {
  if (!prev) return { fire: false, categories: [] }
  const fresh = (k: (typeof FIELDS)[number]) => {
    const had = new Set(prev[k])
    return cur[k].filter(x => !had.has(x)).length
  }
  const categories: Category[] = []
  let low = false
  for (const c of ['mcp', 'plugins', 'hooks', 'rls'] as const) {
    if (fresh(c) > 0) {
      categories.push(c)
      low = true
    }
  }
  const deps = fresh('deps') >= 3
  const routes = fresh('routes') >= 2
  if (deps) categories.push('deps')
  if (routes) categories.push('routes')
  return { fire: low || (deps && routes), categories }
}

function wellFormed(v: unknown): v is Snapshot {
  if (!isObj(v) || typeof v.at !== 'number' || !Number.isFinite(v.at)) return false
  return FIELDS.every(k => Array.isArray(v[k]) && (v[k] as unknown[]).every(x => typeof x === 'string'))
}

/** The stored snapshot for a session folder, or null when there is none or the entry is malformed. */
export function getSnapshot(store: unknown, cwd: string): Snapshot | null {
  if (!isObj(store)) return null
  const key = hashOf(cwd)
  if (!Object.prototype.hasOwnProperty.call(store, key)) return null
  const v = store[key]
  return wellFormed(v) ? v : null
}

/** The store with this folder's snapshot set, at most 20 projects: a 21st drops the oldest `at` (never the one just added). Never mutates. */
export function putSnapshot(store: unknown, cwd: string, snap: Snapshot): Record<string, Snapshot> {
  const next: Record<string, Snapshot> = {}
  if (isObj(store)) for (const [k, v] of Object.entries(store)) if (wellFormed(v)) next[k] = v
  const key = hashOf(cwd)
  next[key] = { ...snap }
  const others = Object.keys(next).filter(k => k !== key)
  while (Object.keys(next).length > MAX_PROJECTS && others.length > 0) {
    others.sort((a, b) => (next[a] as Snapshot).at - (next[b] as Snapshot).at)
    delete next[others.shift() as string]
  }
  return next
}
