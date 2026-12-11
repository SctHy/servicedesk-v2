import type { Ticket } from '../db/store.js'
import type { InvestigationSource } from './source.js'

export type Observations = {
  sessionUpdatedAt?: string; principal?: string | null; sessionEmail?: string
  license?: 'valid' | 'expired'; webStatus?: number; desktopStatus?: number
  incidentRequest?: string; logRequest?: string; incidentAt?: string; logAt?: string
  refreshAudit?: boolean; member?: boolean; globalIncident?: boolean
  roleInventory?: 'complete' | 'unavailable'
}

export function fixture(scenario: Ticket['scenario'], obs: Observations = {}) {
  const isA = scenario === 'A'
  const name = isA ? 'alice' : 'bob', email = name + '@corp.example'
  const directory = {
    name, email, employeeId: isA ? 'EMP-101' : 'EMP-102',
    ...(obs.license && { license: obs.license }),
    groups: obs.member === false ? [] : ['project-b-team'],
  }
  const sessionEmail = obs.sessionEmail ?? (isA ? 'alice.old@personal.example' : email)
  const principal = obs.principal === null ? undefined : (obs.principal ?? (isA ? 'external-71' : directory.employeeId))
  const check = (value: string) => { if (value !== email) throw Error('Subject unavailable') }
  return {
    directory,
    sessionUpdatedAt: obs.sessionUpdatedAt,
    get_directory_profile(v: string) { check(v); return directory },
    get_login_sessions(v: string) {
      check(v)
      return {
        desktop: { email: sessionEmail, status: obs.desktopStatus ?? 403 },
        web: { email, status: obs.webStatus ?? (isA ? 200 : 403) },
        ...compare(email, sessionEmail, directory.employeeId, principal),
      }
    },
    get_app_permissions(v: string) {
      check(v)
      return {
        app: 'project-b-app',
        ...(obs.member !== undefined && { directorySyncPending: true }),
        roles: obs.roleInventory === 'unavailable' ? null : isA ? ['project-b:viewer'] : [],
      }
    },
    get_service_events(v: string) {
      check(v)
      return {
        ...(obs.incidentAt && { incident: { occurredAt: obs.incidentAt, requestId: obs.incidentRequest } }),
        errorLogs: obs.logAt ? [{ eventAt: obs.logAt, requestId: obs.logRequest, status: 403 }] : [],
        auditEvents: obs.refreshAudit ? [{ action: 'refresh', recordedAt: '2026-11-01T12:01:00Z' }] : [],
        ...(obs.globalIncident !== undefined && { serviceStatus: { globalOutage: obs.globalIncident } }),
      }
    },
  } satisfies InvestigationSource
}

export const compare = (mail?: string, other?: string, id?: string, otherId?: string) => ({
  sameMailbox: (mail && other ? mail.toLowerCase() === other.toLowerCase() : 'unknown') as boolean | 'unknown',
  samePrincipal: (id && otherId ? id === otherId : 'unknown') as boolean | 'unknown',
})
