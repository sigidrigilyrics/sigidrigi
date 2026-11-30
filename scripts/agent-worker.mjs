import { createClient } from '@supabase/supabase-js'
import OpenAI, { toFile } from 'openai'
import { runOne } from '../agents/tasks.js'

for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
  if (!process.env[name]) throw new Error(`Missing ${name}; worker cannot start.`)
}
const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
const ai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 120000, maxRetries: 0 }) : null
// Small, bounded batches. A later schedule picks up the remaining durable queue.
for (let count = 0; count < 3; count++) {
  if (!await runOne({ db, ai, toFile })) break
  console.log('Processed one queued job; results await editor review.')
}
