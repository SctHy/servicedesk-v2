const counters = () => ({
  runs_total: 0, runs_failed: 0, tool_attempts: 0, tool_failures: 0,
  cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0, tokens_total: 0,
  jobs_succeeded: 0, jobs_revoked: 0, jobs_manual_review: 0,
})

export class Metrics {
  private tenants = new Map<string, ReturnType<typeof counters>>()
  for(tenant: string) {
    let row = this.tenants.get(tenant)
    if (!row) this.tenants.set(tenant, (row = counters()))
    return row
  }
  usage(tenant: string, u: { toolAttempts: number; toolFailures: number; totalTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number }) {
    const r = this.for(tenant)
    r.tool_attempts += u.toolAttempts
    r.tool_failures += u.toolFailures
    r.cache_read_tokens += u.cacheReadTokens
    r.cache_write_tokens += u.cacheWriteTokens
    r.cost_usd += u.costUsd
    r.tokens_total += u.totalTokens
  }
}
