import type { Store, Auth, Chunk } from '../db/store.js'

export interface Retriever { search(auth: Auth, query: string, k?: number): Promise<Chunk[]> }

const SEEDS = [
  ['desktop', 'it', 'tenant', 'Desktop 403: compare the signed-in account with the directory before requesting access.'],
  ['viewer', 'it', 'department', 'Project B role mapping: verified team members needing read access request project-b:viewer.'],
  ['finance', 'finance', 'department', 'Restricted finance escalation contacts.'],
] as const

export async function seed(db: Store) {
  await db.query(
    `INSERT INTO kb_chunks (id,tenant_id,department_id,visibility,app,code,body) VALUES
     ('desktop','demo','it','tenant','project-b-app','403',$1),
     ('viewer','demo','it','department','project-b-app','403',$2),
     ('finance','demo','finance','department','project-b-app','403',$3)
     ON CONFLICT (id) DO NOTHING`,
    [SEEDS[0][3], SEEDS[1][3], SEEDS[2][3]],
  )
}

export class Lexical implements Retriever {
  constructor(private db: Store) {}
  async search(auth: Auth, query: string, k = 3) {
    const permitted = await this.db.query<Chunk>(
      `SELECT * FROM kb_chunks WHERE tenant_id=$1 AND (visibility='tenant' OR (visibility='department' AND department_id=$2))`,
      [auth.tenant_id, auth.department_id],
    )
    const terms = new Set(query.toLowerCase().match(/[a-z0-9-]+|[\u4e00-\u9fff]{2,}|[\u4e00-\u9fff]/g))
    const termList = [...terms]
    return permitted
      .map((doc) => {
        const body = doc.body.toLowerCase()
        let score = (terms.has(doc.code.toLowerCase()) ? 10 : 0) + (terms.has(doc.app.toLowerCase()) ? 8 : 0)
        for (const t of termList) if (body.includes(t)) score++
        return { doc, score }
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id))
      .slice(0, k)
      .map((x) => x.doc)
  }
}
