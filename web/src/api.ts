export const client = (user: string) =>
  async (path: string, body?: unknown, signal?: AbortSignal, cursor?: number) => {
    const r = await fetch('/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'x-demo-user': user,
        ...(cursor ? { 'Last-Event-ID': String(cursor) } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    })
    if (!r.ok) throw Error('请求失败 ' + r.status)
    return r
  }

export type Api = ReturnType<typeof client>
export type ObservationMeta = { title: string; summaryFields?: string[] }
export type ActionMeta = { id: string; app: string; role: string; title: string; standalone: boolean }
export type Extension = {
  id: string; version: string; title: string; enabled: boolean; activeRefs: number
  scenarios: { id: string; title: string }[]
  uiManifest: { observationMeta: Record<string, ObservationMeta>; actions: ActionMeta[]; demoControls?: Record<string, string[]> }
}
export type Metrics = {
  cache_read_tokens: number; cache_write_tokens: number; cost_usd: number
  runs_total: number; runs_failed: number; tokens_total: number; tool_attempts: number; tool_failures: number
  jobs_succeeded: number; jobs_revoked: number; jobs_manual_review: number
}

export async function readSse(
  response: Response,
  signal: AbortSignal,
  onFrame: (data: any, id?: number) => void,
) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    signal.throwIfAborted()
    if (done) break
    buffer += value
    for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const dataLine = frame.split('\n').find((l) => l.startsWith('data: '))
      if (!dataLine) continue
      const id = frame.match(/^id: (\d+)/)?.[1]
      onFrame(JSON.parse(dataLine.slice(6)), id ? Number(id) : undefined)
    }
  }
}

export async function tenantEvents(user: string, signal: AbortSignal, refresh: (type: string) => void) {
  while (!signal.aborted) {
    try {
      const res = await client(user)('events', undefined, signal)
      refresh('all')
      await readSse(res, signal, (ev) => refresh(ev.type))
    } catch {
      if (signal.aborted) return
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
}

export const extensions = async (api: Api, signal?: AbortSignal): Promise<Extension[]> => (await api('extensions', undefined, signal)).json()
export const metrics = async (api: Api, signal?: AbortSignal): Promise<Metrics> => (await api('metrics', undefined, signal)).json()
export const toggle = async (api: Api, id: string, enabled: boolean): Promise<{ enabled: boolean }> =>
  (await api('extensions/' + encodeURIComponent(id) + '/toggle', { enabled })).json()
export const startRun = async (api: Api, ticket: string, message: string, signal: AbortSignal, resume_from?: string): Promise<{ runId: string }> =>
  (await api(`tickets/${ticket}/runs`, { message, client_request_id: crypto.randomUUID(), resume_from }, signal)).json()
export const steer = async (api: Api, run: string, message: string, signal?: AbortSignal): Promise<{ runId: string }> =>
  (await api(`runs/${run}/steer`, { message }, signal)).json()
