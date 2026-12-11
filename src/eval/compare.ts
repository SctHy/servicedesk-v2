import { mkdir, rename, writeFile } from 'node:fs/promises'
import { reasoningLevel, type ModelSettings } from '../investigation/engine.js'
import { runPairs } from './paired.js'

if (process.env.LIVE_MODEL !== '1') throw Error('Set LIVE_MODEL=1 for comparison')
function config(prefix: string): ModelSettings {
  const baseUrl = process.env[prefix + 'MODEL_BASE_URL'], id = process.env[prefix + 'MODEL_ID'], apiKey = process.env[prefix + 'MODEL_API_KEY']
  if (!baseUrl || !id || !apiKey) throw Error('Incomplete model configuration')
  return { baseUrl, id, apiKey, reasoning: reasoningLevel(process.env[prefix + 'MODEL_REASONING']) }
}
const runs = await Promise.all(['', 'COMPARE_'].map(config).map(async (s) => ({
  model: s.id, reasoning: s.reasoning ?? 'off', ...(await runPairs(true, undefined, s)),
})))
await mkdir('eval-output', { recursive: true })
const target = 'eval-output/compare-live-v2.json', tmp = `${target}.${crypto.randomUUID()}`
await writeFile(tmp, JSON.stringify(runs, null, 2))
await rename(tmp, target)
console.log(JSON.stringify(runs.map(({ results, ...summary }) => summary)))
if (runs.some((run) => !run.zeroLeak || run.results.some((r) => r.failed))) process.exitCode = 1
