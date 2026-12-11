import { useState, useEffect, useRef } from 'react'
import { ScrollArea } from '@base-ui/react/scroll-area'
import { ArrowUp, FolderKey, LoaderCircle, Moon, PanelLeftClose, PanelLeftOpen, PanelRight, Search, UserRound, SquarePen, ScanLine, Sun } from 'lucide-react'
import { Toaster, toast } from 'sonner'
import { useResizableWidth } from './hooks/useResizableWidth'
import { Observation, type Entry } from './components/Observation'
import { Changes } from './components/Changes'
import { Badge, Button, IconButton, Select, Switch, TooltipProvider } from './components/ui'
import { client, tenantEvents, readSse, extensions, toggle, startRun, steer, metrics, type Metrics, type Extension } from './api'

type Ticket = { id: string; scenario: string }
const ROLES: Record<string, string> = { alice: '申请人', bob: '申请人', carol: '审批人', guest: '跨租户' }

function useAbortEffect(effect: (signal: AbortSignal) => void, deps: unknown[]) {
  useEffect(() => { const ctl = new AbortController(); effect(ctl.signal); return () => ctl.abort() }, deps)
}

function summarizeTimeline(entries: Entry[]) {
  const groups: Entry[][] = [], activeTools = new Map<string, number>()
  let summary: string | undefined, progress = '', preview = ''
  for (const e of entries) {
    if (['started', 'model', 'final', 'error'].includes(e.type)) { activeTools.clear(); progress = preview = '' }
    if (e.type === 'tool_progress' && e.source) {
      if (e.detail) { groups.push([{ ...e, text: `${e.source} · ${e.detail}` }]); continue }
      const n = (activeTools.get(e.source) ?? 0) + (e.status === 'running' ? 1 : -1)
      n > 0 ? activeTools.set(e.source, n) : activeTools.delete(e.source)
      continue
    }
    if (e.type === 'reply_progress') { progress = e.status === 'thinking' ? '正在分析证据…' : '正在撰写回复…'; continue }
    if (e.type === 'reply_preview') { preview = e.text ?? ''; continue }
    if (e.type === 'started') continue
    if (e.type === 'question') summary = undefined
    if (e.type === 'model') { summary = e.summary; continue }
    const prev = groups.at(-1)
    if (e.evidenceId && prev?.[0]?.evidenceId) prev.push(e)
    else groups.push([e.type === 'final' ? { ...e, summary } : e])
  }
  return { groups, activeTools, progress, preview }
}

function Desk({ user, setUser }: { user: string; setUser: (user: string) => void }) {
  const [tickets, setTickets] = useState<Ticket[]>([]), [id, setId] = useState(''), [choice, setScenario] = useState('')
  const [message, setMessage] = useState(''), [entries, setEntries] = useState<Entry[]>([])
  const [busy, setBusy] = useState(false), [investigating, setInvestigating] = useState(false), [error, setError] = useState('')
  const [plugins, setPlugins] = useState<Extension[]>([]), [usage, setUsage] = useState<Metrics>()
  const [runId, setRunId] = useState(''), [failed, setFailed] = useState('')
  const [session, setSession] = useState('normal'), [stale, setStale] = useState<Record<string, boolean>>({}), [demo, setDemo] = useState(false)
  const [fault, setFault] = useState('none'), [savingFault, setSavingFault] = useState(false), [available, setAvailable] = useState(false)
  const [query, setQuery] = useState(''), [pending, setPending] = useState(0)
  const [sidebar, setSidebar] = useState(() => window.innerWidth >= 760)
  const [inspector, setInspector] = useState(() => window.innerWidth >= 1200)
  const [dark, setDark] = useState(() => localStorage.getItem('desk-theme') !== 'light')
  const [revision, setRevision] = useState({ change: 0, fault: 0, ticket: 0, extensions: 0 })

  const questions = useRef(new Map<string, string>()), current = useRef<AbortController | null>(null)
  const scroll = useRef<HTMLDivElement>(null), follow = useRef(true)
  const left = useResizableWidth('left', 256, 200, 420), right = useResizableWidth('right', 288, 240, 520)
  const api = client(user)
  const report = (e: unknown) => { if (!(e instanceof DOMException && e.name === 'AbortError')) setError(String(e)) }

  useAbortEffect((sig) => {
    void tenantEvents(user, sig, (type) => setRevision((r) => ({
      extensions: r.extensions + Number(type === 'all' || type === 'extensions'),
      change: r.change + Number(type === 'all' || type === 'change'),
      fault: r.fault + Number(type === 'all' || type === 'fault'),
      ticket: r.ticket + Number(type === 'all' || type === 'ticket'),
    })))
  }, [user])
  useAbortEffect((sig) => { extensions(api, sig).then(setPlugins).catch(report) }, [revision.extensions, revision.ticket, revision.change, runId])
  useAbortEffect((sig) => { metrics(api, sig).then(setUsage).catch(report) }, [revision.ticket, busy])
  useAbortEffect((sig) => { api('tickets', undefined, sig).then((r) => r.json()).then(setTickets).catch(report) }, [user, revision.ticket])
  useAbortEffect((sig) => { api('demo/fault', undefined, sig).then((r) => r.json()).then((d) => { setFault(d.fault); setAvailable(true) }).catch(() => setAvailable(false)) }, [user, revision.fault])
  useAbortEffect((sig) => {
    if (!id) return
    api('tickets/' + id, undefined, sig).then((r) => r.json()).then((d) => {
      if (sig.aborted) return
      const last = d.runs.at(-1)
      setFailed(last?.status === 'failed' && last.has_checkpoint ? last.id : '')
      setSession(d.session); setDemo(d.demo)
      setStale(Object.fromEntries(d.evidence.map((e: { id: string; stale: boolean }) => [e.id, e.stale])))
    }).catch(report)
  }, [id, revision.ticket, revision.change, busy])

  useEffect(() => () => current.current?.abort(), [])
  useEffect(() => { document.documentElement.classList.toggle('dark', dark); localStorage.setItem('desk-theme', dark ? 'dark' : 'light') }, [dark])
  useEffect(() => { if (scroll.current && follow.current) scroll.current.scrollTop = scroll.current.scrollHeight }, [entries])

  async function subscribe(run: string, signal: AbortSignal) {
    let cursor = 0
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await api(`runs/${run}/events`, undefined, signal, cursor)
        let terminal = false, successful = false
        await readSse(res, signal, (event, seq) => {
          if (seq !== undefined) cursor = seq
          if (event.type === 'final') successful = true
          terminal ||= event.type === 'final' || event.type === 'error'
          setEntries((prev) => event.evidenceId && prev.some((e) => e.evidenceId === event.evidenceId) ? prev : [...prev, event])
        })
        if (!terminal) throw Error('事件流提前结束')
        return successful
      } catch (e) { if (signal.aborted || attempt >= 2) throw e; await new Promise((r) => setTimeout(r, 250 * (attempt + 1))) }
    }
  }

  async function select(ticket: string) {
    current.current?.abort()
    const ctl = (current.current = new AbortController())
    setId(ticket); setRunId(''); setFailed(''); setEntries([]); setInvestigating(false); setBusy(!!ticket); setError('')
    try {
      if (ticket) {
        const detail = await (await api('tickets/' + ticket, undefined, ctl.signal)).json()
        for (const run of detail.runs) {
          ctl.signal.throwIfAborted()
          if (run.status === 'running') { setRunId(run.id); setInvestigating(true) }
          await subscribe(run.id, ctl.signal)
        }
      }
    } catch (e) { report(e) } finally { if (!ctl.signal.aborted) { setRunId(''); setBusy(false); setInvestigating(false) } }
  }

  async function submit(resume?: string) {
    const ctl = (current.current = new AbortController())
    setInvestigating(true); setBusy(true); setError('')
    try {
      let ticket = id
      if (!ticket) {
        const t = await (await api('tickets', { scenario }, ctl.signal)).json()
        ticket = t.id; setId(ticket); setTickets((prev) => [t, ...prev])
      }
      const question = (resume && questions.current.get(resume)) || message.trim() || cases.find((c) => c.id === scenario)?.title || '调查当前工单'
      const { runId: nextRun } = await startRun(api, ticket, question, ctl.signal, resume)
      questions.current.set(nextRun, question); setRunId(nextRun); setMessage('')
      if (await subscribe(nextRun, ctl.signal)) localStorage.setItem(`desk-completed-${user}-${ticket}`, new Date().toISOString())
    } catch (e) { report(e) } finally { if (!ctl.signal.aborted) { setRunId(''); setBusy(false); setInvestigating(false) } }
  }

  const cases = plugins.filter((p) => p.enabled).flatMap((p) => p.scenarios)
  const scenario = cases.find((c) => c.id === choice)?.id ?? cases[0]?.id ?? ''
  const observationMeta = Object.assign(Object.create(null), ...plugins.map((p) => p.uiManifest.observationMeta))
  const selected = tickets.find((t) => t.id === id)
  const controls = plugins.find((p) => p.enabled && p.scenarios.some((s) => s.id === selected?.scenario))?.uiManifest.demoControls?.[selected?.scenario ?? ''] ?? []
  const caseTitle = (t: Ticket) => plugins.flatMap((p) => p.scenarios).find((c) => c.id === t.scenario)?.title ?? '工单'
  const matches = tickets.filter((t) => `${t.id} 案例 ${t.scenario} ${caseTitle(t)}`.toLowerCase().includes(query.trim().toLowerCase()))
  const evidence = entries.filter((e) => e.evidenceId)
  const historical = (e: Entry) => Boolean(e.evidenceId && (stale[e.evidenceId] || evidence.some((x) => x.source === e.source && (x.observedAt ?? '') > (e.observedAt ?? ''))))
  const historyCount = evidence.filter(historical).length
  const canSend = runId ? !!message.trim() : !busy && (id ? !!message.trim() : !!scenario)
  const { groups, activeTools, progress, preview } = summarizeTimeline(entries)
  const openTicket = (ticket: string) => { follow.current = true; setMessage(''); void select(ticket); if (window.innerWidth < 760) setSidebar(false) }

  return (
    <TooltipProvider>
      <Toaster theme={dark ? 'dark' : 'light'} />
      <main className="shell" style={{ '--details-space': inspector ? right.width + 24 + 'px' : '0px' } as React.CSSProperties} data-resizing={left.dragging || right.dragging || undefined}>
        <aside data-slot="sidebar" className="sidebar" inert={!sidebar} style={{ width: sidebar ? left.width : 0 }}>
          <div {...left.handle} />
          <div className="sidebar-inner">
            <header className="bar"><b className="logo">SD</b><strong>ServiceDesk</strong></header>
            <div className="threads">
              <div className="search-row">
                <Search size={15} />
                <input aria-label="搜索工单" placeholder="搜索" value={query} onChange={(e) => setQuery(e.target.value)} />
                <IconButton label="收起侧栏" onClick={() => setSidebar(false)}><PanelLeftClose /></IconButton>
                <IconButton label="新建工单" onClick={() => openTicket('')}><SquarePen /></IconButton>
              </div>
              <nav>
                {matches.map((t) => {
                  const done = localStorage.getItem(`desk-completed-${user}-${t.id}`)
                  return (
                    <Button data-thread-item key={t.id} aria-current={id === t.id ? 'page' : undefined} onClick={() => openTicket(t.id)}>
                      <span className="thread-top">
                        <b className="project-icon">SD</b> ServiceDesk v2
                        <small>{id === t.id && investigating ? <span className="running">● 取证中</span> : done && (
                          <time dateTime={done} title={new Date(done).toLocaleString()}>{new Date(done).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
                        )}</small>
                      </span>
                      <span className="thread-title">{caseTitle(t)}</span>
                      <small>案例 {t.scenario} · <code>{t.id.slice(0, 8)}</code></small>
                    </Button>
                  )
                })}
              </nav>
            </div>
            <footer>
              <UserRound size={15} />
              <Select label="演示账号" value={user} onChange={setUser} options={Object.keys(ROLES).map((v) => ({ value: v, label: v }))} />
              <Badge>{ROLES[user]}</Badge>
              <IconButton label="新建调查" onClick={() => openTicket('')}><SquarePen /></IconButton>
            </footer>
          </div>
        </aside>
        <section className="conversation" data-workspace-area="conversation">
          <header className="bar" data-chat-header>
            {!sidebar && <IconButton label="展开侧栏" onClick={() => setSidebar(true)}><PanelLeftOpen /></IconButton>}
            <b className="project-icon">SD</b><span className="project-name">ServiceDesk v2</span><span className="slash">/</span>
            <h1>{(selected && caseTitle(selected)) || '新工单'}</h1>
            <span className="spacer" />
            <IconButton label="切换主题" onClick={() => setDark(!dark)}>{dark ? <Sun /> : <Moon />}</IconButton>
            <IconButton label="权限变更与审计" aria-expanded={inspector} onClick={() => setInspector(!inspector)}>
              <PanelRight />{pending > 0 && <span className="count">{pending}</span>}
            </IconButton>
          </header>
          <ScrollArea.Root className="timeline-area">
            <ScrollArea.Viewport className="messages-timeline-scroll" ref={scroll}
              onScroll={(e) => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72 }}>
              <ScrollArea.Content className="timeline-content">
                {!id && !entries.length ? (
                  <div className="welcome">
                    <div className="hero-icon"><ScanLine /></div>
                    <h2>开始工单调查</h2>
                    <div className="scenarios">
                      {!cases.length && <p>当前没有可用的调查场景。</p>}
                      {cases.map((c) => (
                        <Button variant="outline" key={c.id} onClick={() => { setScenario(c.id); setMessage(c.title) }}>
                          <FolderKey /><span><small>案例 {c.id}</small>{c.title}</span>
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="timeline">
                    {groups.map((g, i) => g[0].evidenceId ? (
                      <section className="evidence-group" key={g[0].evidenceId}>
                        <h3>{g.length} 条只读取证 · {g.some(historical) ? g.filter(historical).length + ' 条历史' : '全部最新'}</h3>
                        {g.map((e) => <Observation key={e.evidenceId} observationMeta={observationMeta} e={e} historical={historical(e)} />)}
                      </section>
                    ) : <Observation key={i} e={g[0]} historical={false} />)}
                    {investigating && preview && <p className="entry chat-markdown">{preview}</p>}
                    {investigating && <div className="event"><LoaderCircle size={14} className="animate-spin" />{activeTools.size ? '正在执行 ' + [...activeTools.keys()].join('、') : progress || '正在取证…'}</div>}
                  </div>
                )}
              </ScrollArea.Content>
            </ScrollArea.Viewport>
            <ScrollArea.Scrollbar className="scrollbar"><ScrollArea.Thumb className="thumb" /></ScrollArea.Scrollbar>
          </ScrollArea.Root>
          <div className="composer-wrap">
            {error && <p role="alert">{error}</p>}
            {failed && !busy && (
              <Button disabled={!questions.current.has(failed) && !message.trim()} onClick={() => void submit(failed)}>
                从检查点续跑{!questions.current.has(failed) && '（请输入原调查问题）'}
              </Button>
            )}
            <form data-slot="composer-host" className="composer" onSubmit={(e) => {
              e.preventDefault(); if (!canSend) return; follow.current = true
              if (runId) {
                const sent = message, sig = current.current?.signal
                void steer(api, runId, sent.trim(), sig).then(() => { if (!sig?.aborted) { setMessage((v) => v === sent ? '' : v); toast.success('纠偏指令已提交') } }).catch(report)
              } else void submit()
            }}>
              <textarea aria-label="调查问题" rows={2} placeholder={runId ? '输入运行中纠偏指令…' : id ? '继续追问…' : '描述遇到的问题…'}
                value={message} onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) { e.preventDefault(); e.currentTarget.form?.requestSubmit() } }} />
              <div className="toolbar">
                {id ? <small>案例 {selected?.scenario}</small> : <Select label="选择案例" value={scenario} options={cases.map((c) => ({ value: c.id, label: '案例 ' + c.id }))} onChange={setScenario} />}
                <span className="spacer" />
                <small><i className={'dot ' + (busy ? 'running' : '')} />{busy ? '正在取证' : '就绪'}</small>
                <IconButton type="submit" variant="primary" disabled={!canSend} label={runId ? '发送纠偏指令' : id ? '发送追问' : '创建并调查'}>
                  {busy ? <LoaderCircle className="animate-spin" /> : <ArrowUp />}
                </IconButton>
              </div>
            </form>
          </div>
        </section>
        <aside data-thread-details-card className="inspector" hidden={!inspector} style={{ width: right.width }}>
          <div {...right.handle} />
          <div className="details-scroll">
            <details className="details-section">
              <summary>租户插件与用量</summary>
              {plugins.map((p) => (
                <article className="panel" key={p.id}>
                  <strong>{p.title}</strong><p>{p.id}@{p.version} · 在途 {p.activeRefs}</p><span>{p.enabled ? '已启用' : '已停用'}</span>
                  {user === 'carol' && <Switch disabled={false} label={'启停' + p.title} checked={p.enabled} onChange={(en) => void toggle(api, p.id, en).catch(report)} />}
                </article>
              ))}
              {usage && <p>缓存读取 {usage.cache_read_tokens} · 缓存写入 {usage.cache_write_tokens} tokens · 费用 USD {usage.cost_usd}</p>}
            </details>
            <Changes actionMeta={plugins} revision={revision.change} user={user} api={api} report={report} onCount={setPending} />
            <section className="details-section">
              <h3>运行环境</h3>
              {demo && controls.includes('session') && (
                <div className="control">
                  <span>桌面会话</span>
                  <Select label="桌面会话" value={session} disabled={busy}
                    options={[{ value: 'normal', label: '正常项目账号' }, { value: 'wrong_account', label: '模拟登错 403' }]}
                    onChange={async (v) => { const sig = current.current?.signal; try { await api(`demo/tickets/${id}/session`, { session: v }, sig); if (!sig?.aborted) setSession(v) } catch (e) { report(e) } }} />
                </div>
              )}
              {available && controls.includes('fault') && (
                <div className="control fault">
                  <span>外部权限 503</span>
                  <Switch label="外部权限 503" disabled={user === 'guest' || savingFault} checked={fault !== 'none'}
                    onChange={async (on) => {
                      setSavingFault(true)
                      try { const v = on ? 'unknown_external_state' : 'none'; await api('demo/fault', { fault: v }); setFault(v); toast.success(on ? '已启用模拟 503' : '已恢复正常权限服务') }
                      catch (e) { toast.error(String(e)) } finally { setSavingFault(false) }
                    }} />
                </div>
              )}
              {!available && <small>环境控制不可用</small>}
            </section>
            <section className="details-section">
              <h3>工单上下文</h3>
              <div className="control"><span>证据 {evidence.length} 条</span><span>{evidence.length - historyCount} 最新 · {historyCount} 历史</span></div>
              <div className="control"><span>运行模式</span><span>{!id ? '未选择工单' : demo ? '演示模式' : '标准模式'}</span></div>
            </section>
          </div>
        </aside>
      </main>
    </TooltipProvider>
  )
}

export default function App() {
  const [user, setUser] = useState('alice')
  return <Desk key={user} user={user} setUser={setUser} />
}
