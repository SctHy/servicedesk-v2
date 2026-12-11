import { randomBytes } from 'node:crypto'

const TRACE_RE = /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}$/
export const traceparent = (value: unknown) =>
  typeof value === 'string' && TRACE_RE.test(value)
    ? value
    : `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`
