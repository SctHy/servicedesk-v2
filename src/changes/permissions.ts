import { viewer } from './service.js'

export interface PermissionsAdapter {
  read(key: string, role?: string, traceparent?: string): Promise<boolean | null>
  revoke(key: string, role?: string, traceparent?: string, fencingToken?: number): Promise<void>
  grant(key: string, role?: string, traceparent?: string, fencingToken?: number): Promise<void>
}

export class HttpPermissions implements PermissionsAdapter {
  private endpoint: string
  constructor(baseUrl: string, private token?: string, private timeoutMs = 3000) {
    this.endpoint = baseUrl.replace(/\/+$/, '') + '/grants'
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error('Invalid PERMISSIONS_TIMEOUT_MS')
  }
  private req(url: string, method: string, traceparent?: string, body?: string, fencingToken?: number) {
    return fetch(url, {
      method, body, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        ...(traceparent && { traceparent }),
        ...(fencingToken !== undefined && { 'X-Fencing-Token': String(fencingToken) }),
        ...(this.token && { Authorization: 'Bearer ' + this.token }),
        ...(body && { 'Content-Type': 'application/json' }),
      },
    })
  }
  private queryUrl(key: string, role: string) { return `${this.endpoint}?${new URLSearchParams({ resource_key: key, role })}` }
  async read(key: string, role = viewer, traceparent?: string) {
    try {
      const res = await this.req(this.queryUrl(key, role), 'GET', traceparent)
      if (res.status !== 200) return null
      const data = await res.json()
      return typeof data?.granted === 'boolean' ? (data.granted as boolean) : null
    } catch { return null }
  }
  async revoke(key: string, role = viewer, traceparent?: string, fencingToken?: number) {
    const res = await this.req(this.queryUrl(key, role), 'DELETE', traceparent, undefined, fencingToken)
    if (!res.ok) throw Error('Revoke failed: HTTP ' + res.status)
  }
  async grant(key: string, role = viewer, traceparent?: string, fencingToken?: number) {
    const res = await this.req(this.endpoint, 'POST', traceparent, JSON.stringify({ resource_key: key, role }), fencingToken)
    if (!res.ok) throw Error('Grant failed: HTTP ' + res.status)
  }
}

export function configuredPermissions() {
  const { PERMISSIONS_API_URL, PERMISSIONS_API_TOKEN, PERMISSIONS_TIMEOUT_MS } = process.env
  if (PERMISSIONS_API_URL) return new HttpPermissions(PERMISSIONS_API_URL, PERMISSIONS_API_TOKEN, Number(PERMISSIONS_TIMEOUT_MS ?? 3000))
}
