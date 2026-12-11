import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { StreamFn } from '@mariozechner/pi-agent-core'
import type { Store, Ticket, Auth } from '../db/store.js'

export type Kind = 'EMAIL' | 'EMP' | 'NAME' | 'PHONE' | 'SECRET'
export type Span = { start: number; end: number; kind: Kind; ref?: string }
export interface EntityDetector { detect(text: string): Span[] }
export interface VaultOptions { extraDetectors?: readonly EntityDetector[]; extraFieldKinds?: Record<string, Kind> }

const SENSITIVE_KEY = /^(secret|password|passwd|api[_-]?key|authorization|token)$/i
const DIAGNOSTIC_KEYS = new Set(['traceId', 'commitHash', 'errorCode', 'httpStatus', 'version', 'port', 'date'])
const PREVIEW_CUE = /secret|passw(?:or)?d|api[_-]?key|token|authorization|bearer|密码|口令|密钥/i
const PLACEHOLDER_RE = /\[(?:EMAIL|EMP|NAME|PHONE)_\d+\]/g
const FAST_SKIP = /[@:=]|(?<![\w-])1[3-9]\d{9}|\b(?:emp|sk-|ghp_|bearer|authorization|token|api[_-]?key|passw|secret)|密码|口令|密钥/i
const RULE_PATTERNS: readonly [RegExp, Kind][] = [
  [/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/gi, 'EMAIL'],
  [/(?<![\w-])(?:\+?86[- ]?)?1[3-9]\d{9}(?![\w-])/g, 'PHONE'],
  [/(?<!\[)\bEMP[-_]?\d+\b/gi, 'EMP'],
  [/["'](?:secret|password|passwd|api[_-]?key|token|authorization)["']\s*:\s*"(?:\\.|[^"\\])*"/gi, 'SECRET'],
  [/\b(?:sk-|ghp_)[\w-]{8,}/g, 'SECRET'],
  [/(?:authorization\s*:\s*(?:bearer\s+)?|bearer\s+|(?:\b(?:password|passwd|secret|token|api[_-]?key)["']?\s*[:=]|(?:密码|口令|密钥)\s*(?:是|为|[:：=]))\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;，；。}]+)/gi, 'SECRET'],
]
const ENTROPY_RE = /\b(?:authorization|bearer|token|api[_-]?key)\s+([\w+./=~-]{16,})/gi
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const isAsciiName = (ref: string, raw: string) => ref.startsWith('[NAME_') && /^[a-z]+$/i.test(raw)

export class Rules implements EntityDetector {
  detect(text: string): Span[] {
    if (!FAST_SKIP.test(text)) return []
    const spans: Span[] = []
    for (const [re, kind] of RULE_PATTERNS) {
      re.lastIndex = 0
      for (const m of text.matchAll(re)) spans.push({ start: m.index!, end: m.index! + m[0].length, kind })
    }
    ENTROPY_RE.lastIndex = 0
    for (const m of text.matchAll(ENTROPY_RE)) {
      const tok = m[1], counts = new Map<string, number>()
      for (const ch of tok) counts.set(ch, (counts.get(ch) ?? 0) + 1)
      let h = 0
      for (const n of counts.values()) h -= (n / tok.length) * Math.log2(n / tok.length)
      if (h >= 3.5) spans.push({ start: m.index! + m[0].length - tok.length, end: m.index! + m[0].length, kind: 'SECRET' })
    }
    return spans
  }
}

const defaultRules = new Rules()

export class Vault {
  private values = new Map<string, string>()
  private rawToRef = new Map<string, string>()
  private counts = new Map<Kind, number>()
  private binding = Promise.resolve()
  private matchers: { re: RegExp; exact: Map<string, [string, Kind]>; ci: Map<string, [string, Kind]> } | null | undefined = undefined
  private wireChecks: { exact: string[]; ci: RegExp | null } | null = null

  private constructor(
    private db: Store, readonly ticket: Ticket, private key: Buffer,
    private detector: EntityDetector, private fields: ReadonlyMap<string, Kind>, private allowPreview: boolean,
  ) {}

  static async open(db: Store, ticket: Ticket, key: Buffer, detector: EntityDetector | VaultOptions = {}, options: VaultOptions = {}) {
    if (key.length !== 32) throw Error('MASK_KEY must contain 32 bytes')
    const legacy = 'detect' in detector, ext = legacy ? options : { ...options, ...detector }
    const detectors = [...(legacy ? [detector] : []), ...(ext.extraDetectors ?? [])]
    const combined: EntityDetector = detectors.length ? { detect: (t) => [...defaultRules.detect(t), ...detectors.flatMap((d) => d.detect(t))] } : defaultRules
    const allowPreview = detectors.every((d) => d.detect === Rules.prototype.detect && Object.getPrototypeOf(d) === Rules.prototype)
    const fields = new Map<string, Kind>(Object.entries(ext.extraFieldKinds ?? {})).set('email', 'EMAIL').set('employeeId', 'EMP').set('name', 'NAME')
    const v = new Vault(db, ticket, key, combined, fields, allowPreview)
    for (const row of await db.rows('mask_bindings', v.scope())) v.remember(row.ref, v.decrypt(row.ref, row.cipher))
    return v
  }

  private remember(ref: string, raw: string) {
    const kind = ref.slice(1, ref.indexOf('_')) as Kind
    this.values.set(ref, raw); this.rawToRef.set(kind + '\0' + raw, ref)
    this.counts.set(kind, (this.counts.get(kind) ?? 0) + 1)
    this.matchers = undefined; this.wireChecks = null
  }
  private getMatchers() {
    if (this.matchers !== undefined) return this.matchers
    if (!this.values.size) return (this.matchers = null)
    const exact = new Map<string, [string, Kind]>(), ci = new Map<string, [string, Kind]>(), parts: string[] = []
    for (const [ref, raw] of [...this.values.entries()].sort((a, b) => b[1].length - a[1].length)) {
      const kind = ref.slice(1, ref.indexOf('_')) as Kind
      ;(isAsciiName(ref, raw) ? ci.set(raw.toLowerCase(), [ref, kind]) : exact.set(raw, [ref, kind]))
      parts.push(escRe(raw))
    }
    return (this.matchers = { re: new RegExp(parts.join('|'), 'gi'), exact, ci })
  }
  private scope() { return { tenant_id: this.ticket.tenant_id, ticket_id: this.ticket.id } }
  private aad(label: string) { return Buffer.from(JSON.stringify([this.ticket.tenant_id, this.ticket.id, label])) }
  private encrypt(label: string, text: string) {
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', this.key, iv).setAAD(this.aad(label))
    const data = Buffer.concat([c.update(text, 'utf8'), c.final()])
    return [iv, c.getAuthTag(), data].map((x) => x.toString('base64')).join('.')
  }
  private decrypt(label: string, encoded: string) {
    const [iv, tag, data] = encoded.split('.').map((x) => Buffer.from(x, 'base64'))
    const c = createDecipheriv('aes-256-gcm', this.key, iv).setAAD(this.aad(label)).setAuthTag(tag)
    return Buffer.concat([c.update(data), c.final()]).toString()
  }
  sealCheckpoint(run: string, turn: number, messages: unknown) {
    this.assertSafe(messages)
    return { cipher: this.encrypt(`checkpoint/${run}/${turn}`, JSON.stringify(messages)) }
  }
  openCheckpoint(run: string, turn: number, envelope: { cipher: string }): unknown {
    return JSON.parse(this.decrypt(`checkpoint/${run}/${turn}`, envelope.cipher))
  }
  bind(kind: Kind, value: string) {
    if (!value) throw Error('Empty binding value')
    const hit = this.rawToRef.get(kind + '\0' + value)
    if (hit) return Promise.resolve(hit)
    const res = this.binding.then(() => this.allocate(kind, value))
    this.binding = res.then(() => {}, () => {})
    return res
  }
  private async allocate(kind: Kind, value: string) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const hit = this.rawToRef.get(kind + '\0' + value)
      if (hit) return hit
      const ref = `[${kind}_${(this.counts.get(kind) ?? 0) + 1}]`
      try {
        await this.db.add('mask_bindings', { ...this.scope(), ref, cipher: this.encrypt(ref, value) })
        this.remember(ref, value)
        return ref
      } catch (err) {
        if ((err as { code?: string })?.code !== '23505') throw err
        for (const row of await this.db.rows('mask_bindings', this.scope()))
          if (!this.values.has(row.ref)) this.remember(row.ref, this.decrypt(row.ref, row.cipher))
      }
    }
    throw Error('Failed to allocate binding reference')
  }
  resolve(auth: Auth, scope: string, ref: string, kind: Kind) {
    const value = this.values.get(ref)
    if (scope !== this.ticket.id || auth.actor_id !== this.ticket.actor_id || auth.tenant_id !== this.ticket.tenant_id || !ref.startsWith(`[${kind}_`) || !value)
      throw Error('Invalid scoped reference')
    return value
  }
  private textSyncOrAsync(input: string): string | Promise<string> {
    const spans = this.detector.detect(input)
    for (const s of spans)
      if (!Number.isInteger(s.start) || !Number.isInteger(s.end) || s.start < 0 || s.end <= s.start || s.end > input.length) throw Error('Invalid detector span')
    const m = this.getMatchers()
    if (m) {
      const guarded: [number, number][] = []
      if (input.includes('[')) {
        PLACEHOLDER_RE.lastIndex = 0
        for (const p of input.matchAll(PLACEHOLDER_RE)) if (this.values.has(p[0])) guarded.push([p.index!, p.index! + p[0].length])
      }
      m.re.lastIndex = 0
      for (const hit of input.matchAll(m.re)) {
        const start = hit.index!, end = start + hit[0].length
        if (guarded.some(([a, b]) => start >= a && end <= b)) continue
        const entry = m.exact.get(hit[0]) ?? m.ci.get(hit[0].toLowerCase())
        if (entry) spans.push({ start, end, kind: entry[1], ref: entry[0] })
      }
    }
    if (!spans.length) return input
    spans.sort((a, b) => a.start - b.start || b.end - a.end)
    const parts: (string | Promise<string>)[] = []
    let cursor = 0, async = false
    for (const s of spans) {
      if (s.start < cursor) { if (s.end > cursor) { parts.push('[REDACTED]'); cursor = s.end }; continue }
      if (s.start > cursor) parts.push(input.slice(cursor, s.start))
      const raw = input.slice(s.start, s.end)
      const tok = s.kind === 'SECRET' ? '[REDACTED]' : (s.ref ?? this.rawToRef.get(s.kind + '\0' + raw) ?? ((async = true), this.bind(s.kind, raw)))
      parts.push(tok)
      cursor = s.end
    }
    if (cursor < input.length) parts.push(input.slice(cursor))
    return async ? Promise.all(parts).then((xs) => xs.join('')) : (parts as string[]).join('')
  }
  async text(input: string) { return this.textSyncOrAsync(input) }
  async preview(input: string) {
    if (!this.allowPreview) return ''
    const cue = input.search(PREVIEW_CUE), prefix = cue < 0 ? input : input.slice(0, cue)
    const end = Math.max(-1, ...['。', '\n'].filter((mk) => ![...this.values.values()].some((r) => r.includes(mk))).map((mk) => prefix.lastIndexOf(mk)))
    return end < 0 ? '' : this.text(prefix.slice(0, end + 1))
  }
  private walk(obj: unknown, field: string, structured: boolean): unknown {
    if (typeof obj === 'string') {
      if (structured) {
        const kind = this.fields.get(field)
        if (kind === 'SECRET') return '[REDACTED]'
        if (kind && obj && !this.values.has(obj)) return this.bind(kind, obj)
      }
      return this.textSyncOrAsync(obj)
    }
    if (Array.isArray(obj)) {
      const out = obj.map((x) => this.walk(x, field, structured))
      return out.some((v) => v instanceof Promise) ? Promise.all(out) : out
    }
    if (obj && typeof obj === 'object') {
      const pairs: [unknown, unknown][] = []
      let async = false
      for (const [k, v] of Object.entries(obj)) {
        if (SENSITIVE_KEY.test(k) || (structured && field === 'diagnostic' && !DIAGNOSTIC_KEYS.has(k))) continue
        const rk = this.textSyncOrAsync(k), rv = this.walk(v, k, structured)
        if (rk instanceof Promise || rv instanceof Promise) async = true
        pairs.push([rk, rv])
      }
      const build = (ps: [unknown, unknown][]) => { const o: Record<string, unknown> = Object.create(null); for (const [k, v] of ps) o[k as string] = v; return o }
      return async ? Promise.all(pairs.map(async ([k, v]) => [await k, await v] as [unknown, unknown])).then(build) : build(pairs)
    }
    return obj
  }
  async project(obj: unknown, field = ''): Promise<unknown> { return this.walk(obj, field, true) }
  async scrub(x: unknown): Promise<unknown> { return this.walk(x, '', false) }
  assertSafe(payload: unknown) {
    let wire = JSON.stringify(payload) ?? ''
    if (wire.includes('[')) wire = wire.replace(PLACEHOLDER_RE, (m) => (this.values.has(m) ? '' : m))
    if (!this.wireChecks) {
      const exact: string[] = [], ci: string[] = []
      for (const [ref, v] of this.values) {
        const esc = JSON.stringify(v).slice(1, -1)
        ;(isAsciiName(ref, v) ? ci : exact).push(isAsciiName(ref, v) ? escRe(esc) : esc)
      }
      this.wireChecks = { exact, ci: ci.length ? new RegExp(ci.join('|'), 'i') : null }
    }
    if (this.wireChecks.exact.some((s) => wire.includes(s)) || (this.wireChecks.ci && this.wireChecks.ci.test(wire)) || this.detector.detect(wire).length)
      throw Error('Outbound privacy check failed')
  }
  private async verifyClean(val: unknown) {
    this.assertSafe(val)
    if (JSON.stringify(await this.scrub(val)) !== JSON.stringify(val)) throw Error('Outbound privacy check failed')
  }
  gateway(next: StreamFn, observe?: (summary: string) => Promise<void>): StreamFn {
    return async (model, context, options) => {
      const safe = (await this.scrub({ ...context, tools: context.tools?.map(({ name, description, parameters }) => ({ name, description, parameters })) })) as typeof context
      this.assertSafe(safe)
      const routing = structuredClone({ sessionId: options?.sessionId, headers: options?.headers, metadata: options?.metadata })
      await this.verifyClean(routing)
      await observe?.(JSON.stringify({ messages: safe.messages.length, tools: safe.tools?.map((t) => t.name), latest: safe.messages.at(-1)?.content }).slice(0, 3000))
      return next(model, safe, {
        apiKey: options?.apiKey, signal: options?.signal, ...routing, onResponse: options?.onResponse,
        onPayload: options?.onPayload && (async (payload, target) => {
          const outgoing = JSON.parse(JSON.stringify((await options.onPayload!(payload, structuredClone(target))) ?? payload))
          await this.verifyClean(outgoing)
          return outgoing
        }),
        reasoning: options?.reasoning, thinkingBudgets: options?.thinkingBudgets, temperature: options?.temperature,
        maxTokens: options?.maxTokens, cacheRetention: options?.cacheRetention, transport: options?.transport,
        timeoutMs: options?.timeoutMs, maxRetries: options?.maxRetries, maxRetryDelayMs: options?.maxRetryDelayMs,
      })
    }
  }
}
