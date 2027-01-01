// Write-time security warnings for the BuildPartner.ai mod (#1167). PURE: functions over strings, no engine, no I/O, no network.
// The hook in self-improving.tsx re-reads the file, runs these, confirms with local git, then shows one line.
//
// Rules held here:
//  - A signal is { kind, line } and nothing else. The matched text is never returned, stored or logged.
//  - Every scan is linear in the input: lines are split once, each pattern runs per line, and a long name is read as one
//    token (a lazy or nested pattern over a 1 MB line would be quadratic).

// The product name as the other mod toasts spell it.
const NAME = 'BuildPartner.ai'

// The four kinds that show a toast. bypass_permissions never toasts: it is counted as a shadow event (SECURITY_SHADOW_KEYS).
export const SECURITY_WARN_KEYS = ['secret_literal', 'client_secret_env', 'client_secret_read', 'git_add_env'] as const
export const SECURITY_SHADOW_KEYS = ['bypass_permissions'] as const
export type SecurityKind = (typeof SECURITY_WARN_KEYS)[number]
export type ShadowKind = (typeof SECURITY_SHADOW_KEYS)[number]

export type WriteSignal = { kind: 'secret_literal' | 'client_secret_env' | 'client_secret_read' | 'bypass_permissions'; line: number }
// A git_add_env signal with a path asks git about that path; without one, about everything staged.
export type BashSignal = { kind: 'git_add_env'; path: string } | { kind: 'git_add_env'; needs: 'staged-env'; path?: string } | { kind: 'bypass_permissions' }

// ---- paths ----

const baseOf = (p: string): string => {
  const i = p.lastIndexOf('/')
  return i < 0 ? p : p.slice(i + 1)
}
const norm = (p: string): string => p.replace(/\\/g, '/')

const TEMPLATE_RE = /\.(example|sample|template|dist)$|\.(example|sample|template)\./i
const TESTISH_RE = new RegExp(
  [
    String.raw`(^|/)(__tests__|__mocks__|__fixtures__|spec|specs|fixtures?|testdata|test-data|mocks?|e2e|cypress|stubs?)(/|$)`,
    String.raw`(^|/)([\w.-]*[._-])?tests?([._-][\w.-]*)?/`,
    String.raw`\.(test|spec|stories)\.[a-z]+$`,
    String.raw`(^|/)test_[\w]+\.py$`,
    String.raw`_test\.(go|py)$`,
  ].join('|'),
  'i',
)
const DOCISH_RE = /\.(md|mdx|rst|txt|ipynb|snap|lock|map)$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i
const CODE_EXT = /\.(m?[jt]sx?|cjs|vue|svelte|astro|py|rb|go|rs|java|kt|php|sh|bash|zsh|ya?ml|json|toml|env|cfg|ini|conf|tf|sql|swift|cs|dart)$|(^|\/)\.env[^/]*$|(^|\/)Dockerfile[^/]*$|(^|\/)Makefile$/i
const CLIENT_EXT = /\.(m?[jt]sx?|vue|svelte)$/i

// ---- lines ----

/** The 1-based line of each entry, from one split (a CRLF file counts the same). */
const linesOf = (text: string): string[] => text.split('\n')
const isComment = (l: string): boolean => /^\s*(\/\/|#|\*|\/\*|--)/.test(l)

/** A match's character span in the text, end exclusive. Never the matched text. */
type Hit = { s: number; e: number }
/** Lines plus the offset each starts at in the text they came from (so a match has a span, not only a line). */
type Ctx = { lines: string[]; starts: number[]; memo: Map<number, Hit[]> }
const MAX_HITS_PER_LINE = 50
function ctxOf(text: string): Ctx {
  const lines = linesOf(text)
  const starts: number[] = new Array(lines.length)
  let o = 0
  for (let i = 0; i < lines.length; i++) {
    starts[i] = o
    o += (lines[i] as string).length + 1
  }
  return { lines, starts, memo: new Map() }
}

// ---- B1: a live secret written as a literal ----

const PREFIXED: RegExp[] = [
  /\b[sr]k_live_[A-Za-z0-9]{24,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{32,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{50,}/g,
  /\bxox[bp]-\d{8,}-\d{8,}(?:-\d{8,})?-[A-Za-z0-9]{20,}/g,
]
const PLACEHOLDER = /x{4,}|\*{3,}|\.{3}|example|your[_-]?|placeholder|dummy|fake|redacted|changeme|replace|insert|0{6,}/i
const KEY_PREFIX = /^(?:[sr]k_live_|sk-ant-(?:api\d+-|admin\d+-)?|gh[pousr]_|github_pat_|xox[bp]-)/

function bodyLooksReal(match: string): boolean {
  const body = match.replace(KEY_PREFIX, '')
  if (PLACEHOLDER.test(body)) return false
  return new Set(body.toLowerCase()).size >= 10
}

const AWS_ID = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/
const AWS_SECRET_LINE = /secret[^\n]{0,40}[:=\s"']\s*["']?[A-Za-z0-9/+=]{40}\b/i
// A start only at the beginning of a run of token characters: a start inside a run would rescan the run (quadratic).
const JWT_RE = /(?:^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g

function decodeB64Url(s: string): string | null {
  try {
    let t = s.replace(/-/g, '+').replace(/_/g, '/')
    while (t.length % 4) t += '='
    const g = globalThis as unknown as { atob?: (x: string) => string; Buffer?: { from(x: string, e: string): { toString(e: string): string } } }
    if (typeof g.atob === 'function') return g.atob(t)
    if (g.Buffer) return g.Buffer.from(t, 'base64').toString('utf8')
  } catch {
    // not base64
  }
  return null
}

function isServiceRoleJwt(token: string): boolean {
  const part = token.split('.')[1]
  const json = part ? decodeB64Url(part) : null
  if (!json) return false
  try {
    const p = JSON.parse(json) as { role?: unknown; iss?: unknown } | null
    return !!p && p.role === 'service_role' && p.iss !== 'supabase-demo' && p.iss !== 'supabase-local'
  } catch {
    return false
  }
}

/** The secret matches that START on line i (an AWS pair is reported on its id's line). Spans are absolute; the count is capped per line. */
function secretHitsAt(c: Ctx, i: number): Hit[] {
  const cached = c.memo.get(i)
  if (cached) return cached
  const lines = c.lines
  const l = lines[i] as string
  const base = c.starts[i] as number
  const out: Hit[] = []
  // Cheap gates first: a line with none of these characters cannot hold a key.
  if (l.length >= 20) {
    for (const re of PREFIXED) {
      re.lastIndex = 0
      let m: RegExpExecArray | null
      while (out.length < MAX_HITS_PER_LINE && (m = re.exec(l))) if (bodyLooksReal(m[0])) out.push({ s: base + m.index, e: base + m.index + m[0].length })
    }
    if (out.length < MAX_HITS_PER_LINE && (l.includes('AKIA') || l.includes('ASIA'))) {
      const id = AWS_ID.exec(l)
      if (id && !PLACEHOLDER.test(id[0].slice(4))) {
        const is = base + id.index
        const ie = is + id[0].length
        for (let j = Math.max(0, i - 3); j <= Math.min(lines.length - 1, i + 3); j++) {
          const sm = AWS_SECRET_LINE.exec(lines[j] as string)
          if (sm) {
            const ss = (c.starts[j] as number) + sm.index
            out.push({ s: Math.min(is, ss), e: Math.max(ie, ss + sm[0].length) })
          }
        }
      }
    }
    if (out.length < MAX_HITS_PER_LINE && l.includes('eyJ')) {
      JWT_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while (out.length < MAX_HITS_PER_LINE && (m = JWT_RE.exec(l))) {
        const tok = m[1] as string
        if (isServiceRoleJwt(tok)) out.push({ s: base + m.index + m[0].length - tok.length, e: base + m.index + m[0].length })
      }
    }
  }
  c.memo.set(i, out)
  return out
}

// ---- B2: a secret a browser can read ----

const PUBLIC_NAME = /^(?:NEXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC)_[A-Z0-9_]*/
const ENV_READ = /(?:process\.env\.|import\.meta\.env\.)([A-Z0-9_]*)/g
const TOKEN = /[A-Za-z0-9_]+/g
const badPublic = (n: string): boolean => n.includes('SECRET') || n.includes('SERVICE_ROLE') || n.includes('PRIVATE_KEY')
const badRead = (n: string): boolean => n.includes('SERVICE_ROLE') || n.includes('SECRET_KEY') || n.includes('PRIVATE_KEY')

/** True when the first statement of the file is the 'use client' directive (comments and blank lines may come before it). */
function hasUseClient(lines: string[]): boolean {
  let inBlock = false
  for (let i = 0; i < lines.length; i++) {
    const t = (lines[i] as string).trim()
    if (inBlock) {
      if (t.includes('*/')) inBlock = false
      continue
    }
    if (t === '' || t.startsWith('//')) continue
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true
      continue
    }
    return /^(['"])use client\1/.test(t.replace(/^﻿/, ''))
  }
  return false
}

/** True for a client-side code file: its first statement is 'use client' (`context` is the whole file's lines). */
const isClientFile = (file: string, context: string[]): boolean => !/(^|\/)\.env/.test(file) && CLIENT_EXT.test(baseOf(file)) && hasUseClient(context)

/** A NEXT_PUBLIC_/VITE_/REACT_APP_/EXPO_PUBLIC_ name that holds SECRET, SERVICE_ROLE or PRIVATE_KEY on line i of `c` (client_secret_env). */
function publicHitsAt(c: Ctx, i: number): Hit[] {
  const l = c.lines[i] as string
  const base = c.starts[i] as number
  const out: Hit[] = []
  if (isComment(l)) return out
  if (/(NEXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC)_/.test(l)) {
    TOKEN.lastIndex = 0
    let m: RegExpExecArray | null
    while (out.length < MAX_HITS_PER_LINE && (m = TOKEN.exec(l))) {
      const t = m[0]
      const p = PUBLIC_NAME.exec(t)
      if (p && badPublic(p[0])) out.push({ s: base + m.index, e: base + m.index + t.length })
    }
  }
  return out
}

/** A non-public secret read (process.env.X, import.meta.env.X) on line i of `c`, in a 'use client' file (client_secret_read). */
function readHitsAt(c: Ctx, i: number, client: boolean): Hit[] {
  const l = c.lines[i] as string
  const base = c.starts[i] as number
  const out: Hit[] = []
  if (!client || isComment(l)) return out
  if (l.includes('process.env') || l.includes('import.meta.env')) {
    ENV_READ.lastIndex = 0
    let m: RegExpExecArray | null
    while (out.length < MAX_HITS_PER_LINE && (m = ENV_READ.exec(l))) {
      const name = m[1] as string
      if (/^(NEXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC)_/.test(name)) continue
      if (badRead(name)) out.push({ s: base + m.index, e: base + m.index + m[0].length })
    }
  }
  return out
}

// ---- B5: Claude set to run without permission checks ----

const FLAG = '--dangerously-skip-permissions'
const SETTINGS_FILE = /(^|\/)\.claude\/settings(\.local)?\.json$/
const SCRIPT_FILE = /\.(sh|bash|zsh|zshrc|bashrc|profile)$|(^|\/)\.(zshrc|bashrc|bash_profile|zprofile|profile)$|(^|\/)(Makefile|package\.json)$|\.ya?ml$/

/** A headless run: -p or --print as a separate token after the `claude` token (the caller passes one segment). Linear. */
function isHeadlessAfterClaude(seg: string, claudeEnd: number): boolean {
  for (const t of seg.slice(claudeEnd).split(/\s+/)) if (t === '-p' || t === '--print') return true
  return false
}

/** The line without a trailing # comment (a # that starts a word, outside quotes). One pass. */
function stripComment(l: string): string {
  let q = ''
  for (let i = 0; i < l.length; i++) {
    const c = l[i] as string
    if (q) {
      if (c === q) q = ''
      else if (c === '\\' && q === '"') i++
    } else if (c === '"' || c === "'") q = c
    else if (c === '#' && (i === 0 || l[i - 1] === ' ' || l[i - 1] === '\t')) return l.slice(0, i)
  }
  return l
}

/** True when a segment of the line (split at ; && || | &) sets the flag on a claude run that is not headless, or in an alias. */
function bypassLine(l: string): boolean {
  for (const seg of segmentsOf(stripComment(l), true)) {
    const at = seg.lastIndexOf(FLAG)
    if (at < 0) continue
    const before = seg.slice(0, at)
    const m = /\bclaude\b/.exec(before)
    const alias = /\balias\s/.test(seg)
    if (!alias && !m) continue
    if (m && isHeadlessAfterClaude(seg, m.index + 6)) continue
    return true
  }
  return false
}

function bypassInFile(file: string, lines: string[]): number[] {
  const out: number[] = []
  const settings = SETTINGS_FILE.test(file)
  const script = !settings && SCRIPT_FILE.test(file)
  if (!settings && !script) return out
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string
    if (settings) {
      if (/"defaultMode"\s*:\s*"bypassPermissions"/.test(l) || /"skipDangerousModePermissionPrompt"\s*:\s*true/.test(l)) out.push(i + 1)
    } else if (l.includes(FLAG) && !isComment(l) && bypassLine(l)) {
      out.push(i + 1)
    }
  }
  return out
}

// ---- the three entry points ----

/** What a file's new content holds that deserves a warning. Lines are 1-based. Never the matched text. */
export function detectWrite(path: string, content: string): WriteSignal[] {
  if (typeof path !== 'string' || typeof content !== 'string' || !content) return []
  const file = norm(path)
  const out: WriteSignal[] = []
  const skipDocs = DOCISH_RE.test(file) || TESTISH_RE.test(file)
  if (skipDocs) return out
  const c = ctxOf(content)
  const templ = TEMPLATE_RE.test(baseOf(file))
  if (!templ) {
    for (let i = 0; i < c.lines.length; i++) if (secretHitsAt(c, i).length) out.push({ kind: 'secret_literal', line: i + 1 })
    if (CODE_EXT.test(file)) {
      const client = isClientFile(file, c.lines)
      for (let i = 0; i < c.lines.length; i++) {
        if (publicHitsAt(c, i).length) out.push({ kind: 'client_secret_env', line: i + 1 })
        if (readHitsAt(c, i, client).length) out.push({ kind: 'client_secret_read', line: i + 1 })
      }
    }
  }
  for (const line of bypassInFile(file, c.lines)) out.push({ kind: 'bypass_permissions', line })
  return out
}

/** A signal from an edit: `line` is missing when the new text could not be found in the file (the toast then names the file only). */
export type EditSignal = { kind: WriteSignal['kind']; line?: number }
const MAX_EDITS = 50
const MAX_OCCURRENCES = 20
// A match counts as touched by an edit only when the edit's text covers at least this much of it: a one-character new_string that
// happens to sit inside an old key is not the key being written.
const MIN_OVERLAP = 4
const overlaps = (h: Hit, a: number, b: number): boolean => Math.min(h.e, b) - Math.max(h.s, a) >= MIN_OVERLAP

/** The line index (0-based) that holds offset `at`. */
function lineIndexAt(starts: number[], at: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if ((starts[mid] as number) <= at) lo = mid
    else hi = mid - 1
  }
  return lo
}

/**
 * What the new text of an Edit or MultiEdit holds (S-A19, S-A20). `text` is the post-edit file; each new_string is found in
 * it (CRLF read as LF in both) and the detectors run over the FILE's lines around it, keeping only a match whose span overlaps
 * the new text, so a key typed in pieces is caught and a key already there and untouched is not. A new_string the file no
 * longer holds is scanned alone and gives a signal with no line. The first occurrence that yields a match is the one reported.
 */
export function detectEdits(path: string, text: string, news: string[]): EditSignal[] {
  if (typeof path !== 'string' || typeof text !== 'string' || !Array.isArray(news)) return []
  const file = norm(path)
  if (DOCISH_RE.test(file) || TESTISH_RE.test(file)) return []
  const templ = TEMPLATE_RE.test(baseOf(file))
  const t = text.replace(/\r\n/g, '\n')
  const c = ctxOf(t)
  const codeFile = !templ && CODE_EXT.test(file)
  const client = codeFile && isClientFile(file, c.lines)
  const bypassLines = bypassInFile(file, c.lines)
  const out: EditSignal[] = []
  for (const raw of news.slice(0, MAX_EDITS)) {
    if (typeof raw !== 'string' || !raw) continue
    const ns = raw.replace(/\r\n/g, '\n')
    const occ: number[] = []
    for (let k = t.indexOf(ns); k >= 0 && occ.length < MAX_OCCURRENCES; k = t.indexOf(ns, k + 1)) occ.push(k)
    if (occ.length === 0) {
      const n = ctxOf(ns)
      if (!templ) {
        if (n.lines.some((_, i) => secretHitsAt(n, i).length)) out.push({ kind: 'secret_literal' })
        if (codeFile && n.lines.some((_, i) => publicHitsAt(n, i).length)) out.push({ kind: 'client_secret_env' })
        if (codeFile && n.lines.some((_, i) => readHitsAt(n, i, client).length)) out.push({ kind: 'client_secret_read' })
      }
      if (bypassInFile(file, n.lines).length) out.push({ kind: 'bypass_permissions' })
      continue
    }
    let secretLine = 0
    let clientLine = 0
    let readLine = 0
    let bypassLine = 0
    for (const a of occ) {
      const b = a + ns.length
      const first = lineIndexAt(c.starts, a)
      const last = lineIndexAt(c.starts, b - 1)
      if (!templ && !secretLine) {
        for (let i = Math.max(0, first - 3); i <= Math.min(c.lines.length - 1, last + 3) && !secretLine; i++) {
          if (secretHitsAt(c, i).some((h) => overlaps(h, a, b))) secretLine = i + 1
        }
      }
      if (codeFile && !clientLine) {
        for (let i = first; i <= last && !clientLine; i++) {
          if (publicHitsAt(c, i).some((h) => overlaps(h, a, b))) clientLine = i + 1
        }
      }
      if (codeFile && !readLine) {
        for (let i = first; i <= last && !readLine; i++) {
          if (readHitsAt(c, i, client).some((h) => overlaps(h, a, b))) readLine = i + 1
        }
      }
      if (!bypassLine) {
        const hit = bypassLines.find((ln) => ln - 1 >= first && ln - 1 <= last)
        if (hit) bypassLine = hit
      }
    }
    if (secretLine) out.push({ kind: 'secret_literal', line: secretLine })
    if (clientLine) out.push({ kind: 'client_secret_env', line: clientLine })
    if (readLine) out.push({ kind: 'client_secret_read', line: readLine })
    if (bypassLine) out.push({ kind: 'bypass_permissions', line: bypassLine })
  }
  return out.sort((x, y) => (x.line ?? 1e12) - (y.line ?? 1e12))
}

const ENVFILE = /^(?:\.env(?:\.[\w.-]+)?|[\w.-]+\.env)$/
const ENV_OK = /\.(example|sample|template|dist)$/i

/** An .env style file name (not an example or template). The path may be a plain name or a path. */
export function isEnvPath(p: string): boolean {
  const b = baseOf(norm(p))
  return ENVFILE.test(b) && !ENV_OK.test(b)
}

/** Splits on && || ; | and newlines, outside quotes (and on a single & when `amp`). One pass. */
function segmentsOf(cmd: string, amp = false): string[] {
  const out: string[] = []
  let q = ''
  let start = 0
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] as string
    if (q) {
      if (c === q) q = ''
      else if (c === '\\' && q === '"') i++
      continue
    }
    if (c === '"' || c === "'") q = c
    else if (c === ';' || c === '\n' || c === '|' || c === '&') {
      if (c === '&' && !amp && cmd[i + 1] !== '&') continue
      out.push(cmd.slice(start, i))
      if ((c === '|' || c === '&') && cmd[i + 1] === c) i++
      start = i + 1
    }
  }
  out.push(cmd.slice(start))
  return out
}

/** A combined short flag holding A (-A, -Av, -vA): git add -A with more letters. A loop, so a long run is read once. */
function isAllFlag(a: string): boolean {
  if (a.length < 2 || a.charCodeAt(0) !== 45 || a.charCodeAt(1) === 45) return false
  let hasA = false
  for (let i = 1; i < a.length; i++) {
    const c = a.charCodeAt(i)
    if (c === 65) hasA = true
    else if (!(c >= 97 && c <= 122) && !(c >= 65 && c <= 90)) return false
  }
  return hasA
}

/** A path whose last segment has no dot reads as a folder (a directory add). */
function isDirLike(p: string): boolean {
  const t = p.endsWith('/') ? p.slice(0, -1) : p
  return t.length > 0 && !baseOf(t).includes('.')
}

/** Splits a shell segment into words, respecting quotes and backslash escapes. One pass. */
function tokensOf(seg: string): string[] {
  const out: string[] = []
  let cur = ''
  let has = false
  let q = ''
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i] as string
    if (q) {
      if (c === q) q = ''
      else if (c === '\\' && q === '"' && /[$`"\\]/.test(seg[i + 1] ?? '')) cur += (seg[++i] as string)
      else if (c === '\\' && q === '"' && seg[i + 1] === '\n') i++
      else cur += c
      continue
    }
    if (c === '"' || c === "'") { q = c; has = true; continue }
    // Before a letter, a digit, a dot or a dash the backslash stays: it is a Windows path more often than an escape.
    if (c === '\\' && /[^\w.-]/.test(seg[i + 1] ?? 'a')) { cur += (seg[++i] as string); has = true; continue }
    if (/\s/.test(c)) {
      if (cur.length > 0 || has) { out.push(cur); cur = ''; has = false }
      continue
    }
    cur += c
    has = true
  }
  if (cur.length > 0 || has) out.push(cur)
  return out
}

/** The git subcommand of a segment and its arguments, or null when the segment is not a git command. */
function gitSub(seg: string): { sub: string; args: string[] } | null {
  const toks = tokensOf(seg)
  let gi = 0
  while (gi < toks.length && /^[A-Za-z_]\w*=/.test(toks[gi] as string)) gi++
  if (toks[gi] !== 'git') return null
  let i = gi + 1
  while (i < toks.length && (toks[i] as string).startsWith('-')) {
    i += (toks[i] === '-C' || toks[i] === '-c') && i + 1 < toks.length ? 2 : 1
  }
  return i < toks.length ? { sub: toks[i] as string, args: toks.slice(i + 1) } : null
}

/** True when a `git commit` segment comes after a `git add` segment in the command (S-A18). */
export function commitsAfterAdd(command: string): boolean {
  if (typeof command !== 'string' || command.length > BASH_MAX_CHARS || !command.includes('commit')) return false
  let added = false
  for (const seg of segmentsOf(command)) {
    if (!seg.includes('git')) continue
    const g = gitSub(seg)
    if (!g) continue
    if (g.sub === 'add') added = true
    else if (g.sub === 'commit' && added) return true
  }
  return false
}

function gitAdd(seg: string): BashSignal[] {
  const g = gitSub(seg)
  if (!g || g.sub !== 'add') return []
  const args = g.args
  const paths = args.filter((a) => !a.startsWith('-')).map((a) => a.replace(/^['"]|['"]$/g, ''))
  // `-A` with named paths stages only those paths; with none it stages everything. A path that is the tree itself stages everything.
  const flagAll = args.some((a) => a === '--all' || isAllFlag(a))
  const all = (flagAll && paths.length === 0) || paths.some((p) => p === '.' || p === './' || p === '*' || p === ':/' || p.endsWith('/.'))
  // A bulk add covers every path it names: one signal, with no path (S-A22).
  if (all) return [{ kind: 'git_add_env', needs: 'staged-env' }]
  const out: BashSignal[] = []
  for (const p of paths) {
    if (isEnvPath(p)) out.push({ kind: 'git_add_env', path: p })
    else if (isDirLike(p)) out.push({ kind: 'git_add_env', needs: 'staged-env', path: p })
  }
  return out
}

export const BASH_MAX_CHARS = 65_536
const RC_BASENAMES = new Set(['.zshrc', '.bashrc', '.profile', '.zprofile', '.bash_profile'])
const stopsToken = (c: string): boolean => c === ' ' || c === '\t' || c === '\r' || c === ';' || c === '&' || c === '|' || c === '<' || c === '>' || c === '"' || c === "'" || c === '`' || c === '(' || c === ')'

/** True when the line redirects (> or >>, spaced or glued) into a shell startup file or a .sh file. One pass: a quoted target is read to its matching quote once, and a quote with no match is not searched for again. */
function persistsToRc(l: string): boolean {
  let i = 0
  const noClose = { '"': false, "'": false }
  const hit = (target: string): boolean => {
    const b = baseOf(norm(target))
    return RC_BASENAMES.has(b) || b.endsWith('.sh')
  }
  while (i < l.length) {
    if (l[i] !== '>') {
      i++
      continue
    }
    while (i < l.length && l[i] === '>') i++
    while (i < l.length && (l[i] === ' ' || l[i] === '\t')) i++
    const q = l[i]
    if (q === '"' || q === "'") {
      if (noClose[q]) continue
      const j = l.indexOf(q, i + 1)
      if (j < 0) {
        noClose[q] = true
        continue
      }
      if (hit(l.slice(i + 1, j))) return true
      i = j + 1
      continue
    }
    const start = i
    while (i < l.length && !stopsToken(l[i] as string)) i++
    if (i > start && hit(l.slice(start, i))) return true
  }
  return false
}

/** A Bash command that stages an .env file, or persists the skip-permissions flag. null when it is too long to read (#1167 S-A1). */
export function detectBash(command: string): BashSignal[] | null {
  if (typeof command !== 'string') return []
  if (command.length > BASH_MAX_CHARS) return null
  if (!command.trim()) return []
  const out: BashSignal[] = []
  for (const seg of segmentsOf(command)) {
    if (seg.includes('git')) out.push(...gitAdd(seg))
  }
  if (command.includes(FLAG)) {
    let persists = false
    for (const l of command.split('\n')) {
      if (!l.includes(FLAG)) continue
      if (/\balias\s+\w+=/.test(l) || persistsToRc(l)) persists = true
    }
    if (persists) out.push({ kind: 'bypass_permissions' })
  } else if (command.includes('bypassPermissions') && /settings(\.local)?\.json/.test(command) && /(jq|sed|>|tee|python|node)/.test(command)) {
    out.push({ kind: 'bypass_permissions' })
  }
  return out
}

/** The one line a warning shows. `file` is the path relative to the project, shown on this machine only. */
export function warningText(kind: string, file?: string, line?: number): string {
  const at = (f: string | undefined): string => `${f ?? 'your project'}${line !== undefined ? ':' + line : ''}`
  switch (kind) {
    case 'secret_literal':
      return `${NAME}: a secret key was just written to ${at(file)}. Ask Claude to move it to .env and keep it out of git.`
    case 'client_secret_env':
      return `${NAME}: a secret key is now readable by browser code in ${at(file)}. Ask Claude to keep it server side.`
    case 'client_secret_read':
      return `${NAME}: ${at(file)} reads a secret key in browser code. It won't work there, and making it public would expose it. Ask Claude to move that call server side.`
    case 'git_add_env_committed':
      return `${NAME}: a .env file was just committed. Ask Claude to take it out of git, add it to .gitignore and rotate the keys in it.`
    case 'git_add_env':
      return `${NAME}: a .env file was just staged for commit. Ask Claude to unstage it and add it to .gitignore.`
    default:
      // bypass_permissions and anything unknown: no toast, so no text.
      return ''
  }
}

// ---- limits ----

export const SECURITY_WARNINGS_PER_DAY = 3

export type WarnState = { seen: Set<string>; warnDay: unknown }

/**
 * May this (kind, file) warn now? Once per pair per session (`seen`), and at most 3 a local day (`warnDay`, as stored:
 * anything but { day: string, count: whole number >= 0 } reads as 0, and so does another day). Pure: the state is copied.
 */
export function mayWarn(state: WarnState, kind: string, file: string, day: string): { ok: boolean; state: WarnState } {
  const key = JSON.stringify([kind, file])
  const w = state.warnDay as { day?: unknown; count?: unknown } | null | undefined
  const stored = !!w && typeof w === 'object' && !Array.isArray(w) && typeof w.day === 'string' && typeof w.count === 'number' && Number.isInteger(w.count) && w.count >= 0
  const count = stored && (w as { day: string }).day === day ? (w as { count: number }).count : 0
  if (state.seen.has(key) || count >= SECURITY_WARNINGS_PER_DAY) return { ok: false, state }
  return { ok: true, state: { seen: new Set([...state.seen, key]), warnDay: { day, count: count + 1 } } }
}
