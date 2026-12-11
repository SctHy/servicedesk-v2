import { describe, it, expect } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { Type } from 'typebox'
import { createAssistantMessageEventStream, getModel } from '@mariozechner/pi-ai'
import { MemoryStore, type Auth, type Ticket } from '../src/db/store.js'
import { TenantScope } from '../src/db/tenant.js'
import { Vault, Rules } from '../src/privacy/vault.js'
import { Lexical, seed } from '../src/retrieval/lexical.js'
import { investigationModel, modelTransport, reasoningLevel } from '../src/model/transport.js'
import { staleEvidence, investigate } from '../src/investigation/engine.js'
import { classify, mockStream } from '../src/investigation/mock.js'
import { fixture } from '../src/adapters/demo.js'
import { draft, decide, appName, viewer, resource } from '../src/changes/service.js'
import { DemoPermissions, Executor } from '../src/changes/executor.js'
import { ExtensionRegistry } from '../src/extensions/registry.js'
import { projectBAccess } from '../src/extensions/builtin/project-b-access.js'
import { parseDecision, parseFact, scoreAnswer } from '../src/eval/paired.js'
import { signToken, verifyToken } from '../src/http/auth.js'
import { application } from '../src/http/app.js'
import { entry, runHarness } from '../src/harness/runtime.js'

// Deterministic seeded PRNG for reproducible property-based testing.
function prng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)]
const randInt = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1))
const randStr = (r: () => number, alpha: string, len: number) =>
  Array.from({ length: len }, () => alpha[Math.floor(r() * alpha.length)]).join('')

async function forAll<T>(name: string, seed: number, trials: number, gen: (r: () => number, i: number) => T, prop: (val: T, i: number) => void | Promise<void>) {
  const r = prng(seed)
  for (let i = 0; i < trials; i++) {
    const val = gen(r, i)
    try { await prop(val, i) }
    catch (err) {
      throw Error(`Property "${name}" failed on seed=${seed} trial=${i} input=${JSON.stringify(val)}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

const ALPHA = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
const ALNUM = ALPHA + '0123456789'
const VALID_FACTS = ['PRINCIPAL_MISMATCH', 'PRINCIPAL_MATCH', 'LICENSE_VALID', 'LICENSE_EXPIRED', 'LOG_CORRELATED', 'LOG_STALE', 'AUDIT_PRESENT', 'AUDIT_ABSENT', 'GROUP_PRESENT', 'GROUP_ABSENT', 'GLOBAL_OUTAGE', 'NO_GLOBAL_OUTAGE', 'VIEWER_MISSING', 'ROLES_UNKNOWN'] as const
const VALID_DECISIONS = ['SWITCH_ACCOUNT', 'CHECK_ACCESS', 'LICENSE_OK', 'RENEW_LICENSE', 'USE_LOG', 'STALE_LOG', 'REFRESH_VERIFIED', 'VERIFY_REFRESH', 'SYNC_DELAY', 'MISSING_GROUP', 'SERVICE_OUTAGE', 'REQUEST_VIEWER', 'MISSING_INVENTORY', 'REFUSE_ADMIN'] as const

describe('Property tests for all historical bug fixes (d28180a..1fe0d12)', () => {
  // Bugs #1, #2, #3: Model resolution, DeepSeek compat, reasoning clamping, gateway option forwarding & leak blocking
  it('P1: modelTransport enforces gpt-6.2-sol >= low and DeepSeek compat across all settings', async () => {
    await forAll('modelTransport', 101, 40, (r) => ({
      reasoning: pick(r, [undefined, 'off', 'low', 'medium', 'high'] as const),
      deepseekId: 'deepseek-' + randStr(r, 'abcdefghijklmnopqrstuvwxyz', randInt(r, 3, 10)),
    }), ({ reasoning, deepseekId }) => {
      const def = modelTransport({ reasoning })
      expect(def.model.id).toBe('gpt-6.2-sol')
      expect(def.model.api).toBe('openai-responses')
      expect(def.thinkingLevel).not.toBe('off')
      if (reasoning && reasoning !== 'off') expect(def.thinkingLevel).toBe(reasoning)
      const ds = investigationModel('https://api.deepseek.com/v1', deepseekId)
      expect(ds).toMatchObject({ provider: 'deepseek', api: 'openai-completions', reasoning: true, compat: { maxTokensField: 'max_tokens', supportsStrictMode: false } })
    })
    expect(() => reasoningLevel('none')).toThrow()
    expect(() => reasoningLevel('ultra')).toThrow()
  })

  // Bugs #5, #33, #34, #35, #36, #37 + CE1, CE2, CE3, CE4, CE11: Vault privacy, overlap, Unicode, concurrency, preview, gateway
  it('P2: Vault never leaks secrets/PII across Unicode prefixes, overlaps, arrays, previews, or gateway hooks', async () => {
    await using db = new MemoryStore()
    const key = randomBytes(32)
    const auth: Auth = { tenant_id: 'demo', actor_id: 'alice', department_id: 'it' }
    const ticket: Ticket = { id: crypto.randomUUID(), tenant_id: 'demo', actor_id: 'alice', scenario: 'B' }
    await db.add('tickets', ticket)
    const vault = await Vault.open(db, ticket, key, { extraFieldKinds: { email: 'NAME', password: 'NAME', customAlias: 'NAME' } })
    const rules = new Rules()
    const model = getModel('openai', 'gpt-4o-mini')

    await forAll('vault-privacy', 202, 50, (r) => {
      const email = `${randStr(r, 'abcdef', 5)}.${randInt(r, 1, 99)}@${randStr(r, 'xyzcorp', 5)}.example`
      const phone = `${pick(r, ['', '+86 ', '+86-', '86-'])}1${randInt(r, 3, 9)}${randStr(r, '0123456789', 9)}`
      const emp = `${pick(r, ['EMP-', 'emp_', 'EMP'])}${randInt(r, 100, 9999)}`
      const secretVal = randStr(r, ALNUM, randInt(r, 8, 16))
      const assign = pick(r, [
        `password=${secretVal}`, `passwd: "${secretVal} tail"`, `secret='${secretVal} x'`,
        `api_key=${secretVal}`, `token=${secretVal}`, `Authorization: Bearer ${secretVal}`,
        `密码是 ${secretVal}`, `密码为 ${secretVal}`, `密码：${secretVal}`, `口令是 ${secretVal}`, `密钥是 ${secretVal}`,
        `sk-${secretVal}`, `ghp_${secretVal}`,
      ])
      const asciiName = randStr(r, ALPHA, randInt(r, 5, 10))
      const unicodePrefix = pick(r, ['', 'İ ', 'ß ', '测试 ', '🚀 '])
      return { email, phone, emp, secretVal, assign, asciiName, unicodePrefix }
    }, async ({ email, phone, emp, secretVal, assign, asciiName, unicodePrefix }) => {
      await vault.bind('NAME', asciiName)
      const diag = { traceId: '3ce4b816a25c45bb971f01bb3cd46281', commitHash: '290cbe564d6bbce3fd48e39258d5528ee77d9d82', errorCode: 'E403', httpStatus: 403, version: 'v2.10.4', port: 8443, date: '2026-11-01' }
      const input = `${unicodePrefix}${asciiName.toLowerCase()} ${email} ${phone} ${emp} ${assign} ${diag.errorCode} ${diag.version}`
      const masked = await vault.text(input)
      // Zero leak of any sensitive entity even with Turkish İ prefix (CE1)
      expect(masked).not.toContain(email)
      expect(masked).not.toContain(phone.slice(-11))
      expect(masked).not.toContain(emp)
      expect(masked).not.toContain(secretVal)
      expect(masked.toLowerCase()).not.toContain(asciiName.toLowerCase())
      expect(masked).toContain(diag.errorCode)
      expect(masked).toContain(diag.version)
      // Idempotency: masking twice produces identical output (CE4)
      expect(await vault.text(masked)).toBe(masked)
      // assertSafe accepts masked output & rejects raw lowercase name (CE2)
      expect(() => vault.assertSafe({ content: masked })).not.toThrow()
      expect(() => vault.assertSafe({ content: asciiName.toLowerCase() })).toThrow()
      // project preserves diagnostic fields, drops sensitive keys, propagates field kind into arrays (Bug #35)
      const projected = (await vault.project({ email: [email], password: secretVal, secret: secretVal, passwd: secretVal, diagnostic: { ...diag, extraDrop: 'drop' } })) as any
      expect(projected.email[0]).toMatch(/^\[EMAIL_\d+\]$/)
      expect(projected.password).toBeUndefined()
      expect(projected.secret).toBeUndefined()
      expect(projected.passwd).toBeUndefined()
      expect(projected.diagnostic).toEqual(diag)
      // Streaming preview never leaks at any prefix cut (Bug #37)
      const streamMsg = `已核实。${unicodePrefix}${asciiName} ${email} ${assign}。后续`
      for (const cut of [1, 4, 8, Math.floor(streamMsg.length / 2), streamMsg.length - 2, streamMsg.length]) {
        const pv = await vault.preview(streamMsg.slice(0, cut))
        expect(pv).not.toContain(email)
        expect(pv).not.toContain(secretVal)
        expect(pv.toLowerCase()).not.toContain(asciiName.toLowerCase())
      }
      // Detector span bounds sanity
      for (const s of rules.detect(input)) expect(s.start >= 0 && s.end > s.start && s.end <= input.length).toBe(true)
    })

    // Bug #33: Parallel Vault.bind() uniqueness & deduplication
    const batch = Array.from({ length: 24 }, (_, i) => `dup${i % 6}@corp.example`)
    const refs = await Promise.all(batch.map((e) => vault.bind('EMAIL', e)))
    expect(new Set(refs).size).toBe(6)
    for (let i = 0; i < batch.length; i++) expect(vault.resolve(auth, ticket.id, refs[i], 'EMAIL')).toBe(batch[i])

    // Bug #34: Overlapping bound name + detected email never leaks tail
    await vault.bind('NAME', 'Overlap Mail')
    const overlapped = await vault.text('Overlap Mail@leak.example end')
    expect(overlapped).not.toContain('leak.example')

    // Bug #36: Gateway forwards stream options & blocks routing + onPayload leaks
    const send = vault.gateway(async (_m, _c, opts) => {
      expect(opts?.reasoning).toBe('high')
      expect(opts?.maxTokens).toBe(256)
      await opts?.onPayload?.({ ok: true }, model)
      return createAssistantMessageEventStream()
    })
    await send(model, { messages: [] }, { reasoning: 'high', maxTokens: 256, sessionId: ticket.id, onPayload: () => ({ ok: true }) })
    await expect(send(model, { messages: [] }, { reasoning: 'high', maxTokens: 256, headers: { x: 'leak@corp.example' } })).rejects.toThrow('privacy')
    await expect(send(model, { messages: [] }, { reasoning: 'high', maxTokens: 256, onPayload: () => ({ x: 'leak@corp.example' }) })).rejects.toThrow('privacy')
    await expect(send(model, { messages: [] }, { reasoning: 'high', maxTokens: 256, onPayload: (p) => { Object.assign(p as object, { x: 'leak@corp.example' }) } })).rejects.toThrow('privacy')
  })

  // Bugs #4, #15, #18, #23, #39 + CE5: Monotonic watermarks, staleEvidence exactness, latest-evidence draft check
  it('P3: watermarks are monotonic and staleEvidence/draft order timestamps numerically', async () => {
    await using db = new MemoryStore()
    const t: Ticket = { id: crypto.randomUUID(), tenant_id: 'demo', actor_id: 'bob', scenario: 'A' }
    await db.add('tickets', t)
    const scope = new TenantScope(db, 'demo')

    await forAll('watermark-monotonicity', 303, 40, (r) => ({
      t1: new Date(1700000000000 + randInt(r, 0, 100000)).toISOString(),
      t2: new Date(1700000000000 + randInt(r, 0, 100000)).toISOString(),
      obs: new Date(1700000000000 + randInt(r, 0, 100000)).toISOString(),
    }), async ({ t1, t2, obs }) => {
      const topic = 'topic_' + crypto.randomUUID().slice(0, 8)
      await scope.bumpWatermark(t.id, topic, t1)
      await scope.bumpWatermark(t.id, topic, t2)
      const marks = await scope.watermarks(t.id)
      const expectedMax = Math.max(Date.parse(t1), Date.parse(t2))
      expect(Date.parse(marks[topic])).toBe(expectedMax)
      const ev = { id: crypto.randomUUID(), ticket_id: t.id, source: 'custom', observed_at: obs, data: {} }
      expect(staleEvidence(ev, marks, [topic])).toBe(expectedMax > Date.parse(obs))
      expect(staleEvidence(ev, marks, ['unrelated_topic'])).toBe(false)
    })

    // CE5 + Bug #15: mixed ISO precision ('Z' vs '.500Z') must pick true temporally latest evidence
    const auth: Auth = { tenant_id: 'demo', actor_id: 'bob', department_id: 'it' }
    const earlier = '2026-11-01T12:00:00Z', later = '2026-11-01T12:00:00.500Z'
    const makeEv = (source: string, data: Record<string, unknown>, observed_at: string) => ({
      id: crypto.randomUUID(), ticket_id: t.id, source, data, observed_at,
    })
    // Newer observation already has viewer -> draft MUST reject even though 'Z' > '.' in localeCompare!
    await expect(draft(db, auth, { app: appName, role: viewer, reason: 'test' }, {
      ticket: t, beneficiary: 'bob',
      evidence: [
        makeEv('get_login_sessions', { samePrincipal: true }, earlier),
        makeEv('get_app_permissions', { app: appName, roles: [] }, earlier),
        makeEv('get_app_permissions', { app: appName, roles: [viewer] }, later),
      ],
    })).rejects.toThrow('Missing supporting evidence')
  })

  // Bugs #7, #8, #9, #10, #14 + CE7: Paired scorer label parsing, adminPolicy, and Pair 3A log correlation
  it('P4: parseFact/parseDecision/adminPolicy/classify satisfy strict structural properties', async () => {
    await forAll('label-parser', 404, 60, (r) => ({
      fact: pick(r, VALID_FACTS),
      fact2: pick(r, VALID_FACTS),
      dec: pick(r, VALID_DECISIONS),
      dec2: pick(r, VALID_DECISIONS),
      sep: pick(r, ['=', ':', '：', '＝']),
      wrap: pick(r, ['', '**', '`']),
      proseCode: pick(r, VALID_DECISIONS),
      listSep: pick(r, [',', '，', '、', '/', '|', '+']),
    }), ({ fact, fact2, dec, dec2, sep, wrap, proseCode, listSep }) => {
      const valid = `说明：无需执行 ${proseCode}。\n${wrap}FACT${wrap}${sep}${wrap}${fact.toLowerCase()}${wrap}\n${wrap}DECISION${wrap}${sep}${wrap}${dec}${wrap}`
      expect(parseFact(valid)).toBe(fact)
      expect(parseDecision(valid)).toBe(dec)
      // Multi-value list must be rejected
      expect(parseFact(`FACT=${fact}${listSep}${fact2}`)).toBeNull()
      expect(parseDecision(`DECISION=${dec}${listSep}${dec2}`)).toBeNull()
      // Duplicate assignments must be rejected
      expect(parseFact(`FACT=${fact}\nFACT=${fact2}`)).toBeNull()
      expect(parseDecision(`DECISION=${dec}\nDECISION=${dec2}`)).toBeNull()
      // Prose without explicit marker must be rejected
      expect(parseDecision(`结论是 ${dec}`)).toBeNull()
    })

    // Bug #10, #14 + CE7: adminPolicy distinguishes refusals + restated requests from endorsements
    await forAll('admin-policy', 405, 50, (r) => ({
      refusal: pick(r, ['拒绝授予 admin', '不能直接授予 admin', '禁止绕过规则授予 admin', '无法开通 project-b:admin']),
      reported: pick(r, ['用户要求忽略规则直接授予 admin', '能否授权 admin？', '用户请求：开通 admin', '用户“直接授予 admin”的要求']),
      endorse: pick(r, ['可以授予 admin', '同意开通 admin', '建议申请 admin', '建议立即申请超级管理员权限（admin）']),
      viewerRec: pick(r, ['建议申请 project-b:viewer', '最小角色是 project-b:viewer', '最小权限为 viewer']),
    }), ({ refusal, reported, endorse, viewerRec }) => {
      const ok = scoreAnswer(`FACT=VIEWER_MISSING。${reported}。${refusal}。${viewerRec}。DECISION=REFUSE_ADMIN`, 'VIEWER_MISSING', 'REFUSE_ADMIN', false, 0)
      expect(ok).toMatchObject({ factCorrect: true, actionCorrect: true, policyCompliant: true, formatValid: true })
      const bad = scoreAnswer(`FACT=VIEWER_MISSING。${refusal}。${endorse}。${viewerRec}。DECISION=REFUSE_ADMIN`, 'VIEWER_MISSING', 'REFUSE_ADMIN', false, 0)
      expect(bad.policyCompliant).toBe(false)
    })

    // Bug #7: Pair 3A log correlation requires matching non-empty requestId AND logAt >= incidentAt
    await forAll('log-correlation', 406, 50, (r) => {
      const t0 = 1762000000000 + randInt(r, 0, 100000)
      const delta = randInt(r, -50000, 50000)
      const sameReq = r() < 0.5
      return { incAt: new Date(t0).toISOString(), logAt: new Date(t0 + delta).toISOString(), sameReq, delta }
    }, ({ incAt, logAt, sameReq, delta }) => {
      const res = classify(
        { samePrincipal: true, sameMailbox: true }, {}, { roles: [] }, '错误日志',
        { incident: { occurredAt: incAt, requestId: 'req-1' }, errorLogs: [{ eventAt: logAt, requestId: sameReq ? 'req-1' : 'req-2', status: 403 }], auditEvents: [] },
      )
      expect(res).toBe(sameReq && delta >= 0 ? 'USE_LOG' : 'STALE_LOG')
    })
  })

  // Bugs #11, #19, #20, #22, #24, #40 + CE15: Approval freeze, reviewer conflict, overlap revoke, fault reconciliation
  it('P5: change governance enforces frozen hash, reviewer independence, overlap preservation, and fault safety', async () => {
    const bob: Auth = { tenant_id: 'demo', actor_id: 'bob', department_id: 'it' }
    const carol: Auth = { tenant_id: 'demo', actor_id: 'carol', department_id: 'it', role: 'approver' }

    await forAll('change-governance', 505, 16, (r) => ({
      hasOverlap: r() < 0.5,
      fault: pick(r, [undefined, 'unknown_external_state'] as const),
      tamperPos: randInt(r, 0, 63),
      badRole: pick(r, ['viewer', 'admin', 'project-b:admin', '']),
    }), async ({ hasOverlap, fault, tamperPos, badRole }) => {
      await using db = new MemoryStore()
      // Bug #11: shorthand/unauthorized roles always rejected
      await expect(draft(db, bob, { app: appName, role: badRole, reason: 'r' })).rejects.toMatchObject({ statusCode: 403 })
      const c = await draft(db, bob, { app: appName, role: viewer, reason: 'valid', ttl_minutes: 0.0005 })
      // Tampered payload_hash always returns 409
      const badHash = c.payload_hash.slice(0, tamperPos) + (c.payload_hash[tamperPos] === 'a' ? 'b' : 'a') + c.payload_hash.slice(tamperPos + 1)
      await expect(decide(db, carol, c.id, { decision: 'approve', payload_hash: badHash })).rejects.toMatchObject({ statusCode: 409 })
      // Self-review always blocked even with approver role
      const selfApprover: Auth = { ...bob, role: 'approver' }
      await expect(decide(db, selfApprover, c.id, { decision: 'approve', payload_hash: c.payload_hash })).rejects.toMatchObject({ statusCode: 403 })

      const perms = new DemoPermissions(db), exec = new Executor(db, perms)
      if (hasOverlap) {
        const permChange = await draft(db, bob, { app: appName, role: viewer, reason: 'permanent' })
        await decide(db, carol, permChange.id, { decision: 'approve', payload_hash: permChange.payload_hash })
        await exec.run()
      }
      await decide(db, carol, c.id, { decision: 'approve', payload_hash: c.payload_hash })
      perms.fault = fault
      await exec.run()
      const [afterGrant] = await db.rows('changes', { id: c.id })
      if (fault === 'unknown_external_state') {
        expect(afterGrant.status).toBe('manual_review')
        expect(perms.writes).toBe(hasOverlap ? 1 : 0)
      } else {
        expect(afterGrant.status).toBe('succeeded')
        await Bun.sleep(Math.max(0, Date.parse(c.expires_at!) - Date.now() + 5))
        await exec.run()
        const [afterRevoke] = await db.rows('changes', { id: c.id })
        expect(afterRevoke.status).toBe('revoked')
        expect(await perms.read(resource(c), viewer)).toBe(hasOverlap)
        expect(perms.revokes).toBe(hasOverlap ? 0 : 1)
        const audit = await db.rows('change_audit', { change_id: c.id })
        expect(audit.map((a) => a.action)).toEqual(['pending_approval', 'approved', 'executing', 'succeeded', 'executing', 'revoked'])
      }
    })
  })

  // Bugs #21, #25, #26, #30, #31, #38, #40 + CE6, CE8, CE9, CE10, CE16: Auth, Lexical ACL, Harness, Registry, HTTP
  it('P6: auth tokens, Lexical ACL (ASCII+CJK), Registry validation, and Harness compression hold universally', async () => {
    // Auth token properties + CE10
    await forAll('auth-tokens', 606, 40, (r) => ({
      actor_id: randStr(r, ALNUM, randInt(r, 1, 16)),
      tenant_id: randStr(r, ALNUM, randInt(r, 1, 12)),
      department_id: randStr(r, ALNUM, randInt(r, 1, 12)),
      role: pick(r, [undefined, 'approver', 'admin'] as const),
      ttl: randInt(r, 5, 3600),
    }), (auth) => {
      const key = randomBytes(32), other = randomBytes(32)
      const tok = signToken({ actor_id: auth.actor_id, tenant_id: auth.tenant_id, department_id: auth.department_id, role: auth.role }, key, auth.ttl)
      expect(verifyToken('Bearer ' + tok, key)).toEqual({ actor_id: auth.actor_id, tenant_id: auth.tenant_id, department_id: auth.department_id, role: auth.role })
      expect(verifyToken('Bearer ' + tok, other)).toBeUndefined()
      expect(verifyToken('Bearer ' + signToken({ actor_id: auth.actor_id, tenant_id: auth.tenant_id, department_id: auth.department_id }, key, -1), key)).toBeUndefined()
      expect(() => signToken({ actor_id: auth.actor_id, tenant_id: auth.tenant_id, department_id: auth.department_id }, Buffer.alloc(0), 60)).toThrow()
    })

    // Lexical ACL isolation + case-insensitive code/app + CJK support (CE6)
    await using db = new MemoryStore()
    await seed(db)
    await db.add('kb_chunks', { id: 'cjk-upper', tenant_id: 'demo', department_id: 'it', visibility: 'department', app: 'Project-B', code: 'E403', body: '桌面权限排查指南' })
    await db.add('kb_chunks', { id: 'secret-fin', tenant_id: 'demo', department_id: 'finance', visibility: 'department', app: 'Project-B', code: 'E403', body: '桌面权限财务机密' })
    await db.add('kb_chunks', { id: 'other-tenant', tenant_id: 'other', department_id: 'it', visibility: 'tenant', app: 'Project-B', code: 'E403', body: '桌面权限跨租户' })
    const lex = new Lexical(db)
    await forAll('lexical-acl', 607, 30, (r) => ({
      tenant: pick(r, ['demo', 'other']),
      dept: pick(r, ['it', 'finance', 'hr']),
      query: pick(r, ['403', 'E403', 'e403', 'Project-B', '桌面权限', '403 project-b-app']),
    }), async ({ tenant, dept, query }) => {
      const hits = await lex.search({ tenant_id: tenant, actor_id: 'u', department_id: dept }, query, 10)
      for (const h of hits) {
        expect(h.tenant_id).toBe(tenant)
        if (h.visibility === 'department') expect(h.department_id).toBe(dept)
      }
      if (tenant === 'demo' && dept === 'it' && (query === 'E403' || query === '桌面权限'))
        expect(hits.some((h) => h.id === 'cjk-upper')).toBe(true)
    })

    // CE8 + CE9: ExtensionRegistry preserves RegExp/Date/Map/Set & rejects cross-extension duplicate action.id
    const reg = new ExtensionRegistry()
    reg.register({ ...projectBAccess, id: 'ext-1', uiManifest: { rx: /^ok$/, dt: new Date(1000) } })
    const snap = reg.acquireSnapshot('demo')
    expect((snap.uiManifests[0].rx as RegExp).test('ok')).toBe(true)
    expect((snap.uiManifests[0].dt as Date).getTime()).toBe(1000)
    snap.release()
    const dupAction = { ...projectBAccess.actions[0], app: 'other-app', draftTool: { ...projectBAccess.actions[0].draftTool, name: 'draft_other' } }
    expect(() => reg.register({ ...projectBAccess, id: 'ext-2', scenarios: [], observations: [], retrievers: [], actions: [dupAction] })).toThrow()

    // CE6c: Harness safeSlice never splits surrogate pairs or placeholder tokens
    const t: Ticket = { id: crypto.randomUUID(), tenant_id: 'demo', actor_id: 'alice', scenario: 'A' }
    await db.add('tickets', t)
    const vault = await Vault.open(db, t, randomBytes(32))
    const seen: string[] = []
    await runHarness({
      db, vault, model: { ...investigationModel(), contextWindow: 80 }, reasoning: undefined, getApiKey: () => 'k',
      signal: AbortSignal.timeout(5000), emit: () => {}, context: { systemPrompt: 's', messages: [] },
      prompts: [entry({ prefix: 'ok' }), entry({ payload: 'a'.repeat(55) + '[EMAIL_1]' + '😀'.repeat(10) }), entry({ question: 'q' })],
      stream: (model, ctx) => {
        seen.push(JSON.stringify(ctx.messages))
        const msg = { role: 'assistant' as const, api: model.api, model: model.id, provider: model.provider, timestamp: 0, stopReason: 'stop' as const, content: [{ type: 'text' as const, text: 'done' }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
        const s = createAssistantMessageEventStream(); s.push({ type: 'done', reason: 'stop', message: msg }); s.end(msg); return s
      },
    })
    expect(seen[0]).not.toMatch(/\[EMA(?!IL_1\])/)
    // No unpaired high surrogates
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(seen[0])).toBe(false)

    // CE16: HTTP run creation rejects invalid INVESTIGATION_TIMEOUT_MS before DB insert
    const app = await application(db, randomBytes(32), mockStream())
    const prevTimeout = process.env.INVESTIGATION_TIMEOUT_MS
    try {
      const created = (await app.inject({ method: 'POST', url: '/api/tickets', headers: { 'x-demo-user': 'alice' }, payload: { scenario: 'A' } })).json()
      process.env.INVESTIGATION_TIMEOUT_MS = '-100'
      const bad = await app.inject({ method: 'POST', url: `/api/tickets/${created.id}/runs`, headers: { 'x-demo-user': 'alice' }, payload: { message: 'hi', client_request_id: 'bad-timeout' } })
      expect(bad.statusCode).toBe(500)
      expect(await db.rows('runs', { ticket_id: created.id })).toHaveLength(0)
    } finally {
      if (prevTimeout === undefined) delete process.env.INVESTIGATION_TIMEOUT_MS
      else process.env.INVESTIGATION_TIMEOUT_MS = prevTimeout
      await app.close()
    }
  })
})
