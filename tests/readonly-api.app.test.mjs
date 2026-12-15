// Read-only API: saved uploads and projects (synthetic rows; Supabase REST is faked). GET only, allowlisted columns.
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { buildHandler, config } from '../netlify/functions/readonly-api.js'

const TOKEN = 'synthetic-readonly-token-aaaaaaaaaaaaaaaaaaaa'
const SERVICE = 'synthetic-service-role-key-zzzzzzzzzzzzzzzzzzzz'
const env = { READONLY_API_ENABLED: 'true', READONLY_API_TOKEN: TOKEN, SUPABASE_URL: 'https://synthetic.supabase.example', SUPABASE_SERVICE_ROLE_KEY: SERVICE }
const U1 = '11111111-1111-4111-8111-111111111111', P1 = '22222222-2222-4222-8222-222222222222'
const ROWS = {
  gsc_uploads: [{ id: U1, created_at: '2026-03-01T00:00:00Z', source: 'csv', date_start: '2026-02-01', date_end: '2026-02-28', rows_count: 3, total_clicks: 10, total_impressions: 100, site_url: 'sc-domain:example.test' }],
  keyword_projects: [{ id: P1, created_at: '2026-03-01T00:00:00Z', updated_at: '2026-03-02T00:00:00Z', name: 'Synthetic project', mode: 'gsc', data: { big: 'SYNTHETIC PROJECT BODY' }, save_status: 'saved' }],
  ad_keywords: [{ id: 'k1', project_id: P1, keyword: 'synthetic plant gift', match_type: 'phrase' }, { id: 'k2', project_id: P1, keyword: 'synthetic two' }],
}
function fake({ status = 200 } = {}) {
  const calls = []
  const f = async (url, init) => {
    const u = new URL(url); calls.push({ url: u, init })
    const table = u.pathname.split('/').pop()
    let rows = ROWS[table] || []
    const lim = Number(u.searchParams.get('limit')), off = Number(u.searchParams.get('offset'))
    rows = rows.slice(off, off + lim)
    return new Response(JSON.stringify(rows), { status, headers: { 'content-type': 'application/json' } })
  }
  f.calls = calls; return f
}
const call = async (f, p, { token = TOKEN, e = env } = {}) => { const r = await buildHandler({ fetchImpl: f })(new Request('https://example.test/api/readonly/v1' + p, { headers: { authorization: 'Bearer ' + token } }), e); return { r, j: await r.json() } }

test('mounted on the read-only path', () => assert.deepEqual(config.path, ['/api/readonly/v1', '/api/readonly/v1/*']))

test('uploads: explicit columns, GET only, overlap date filter', async () => {
  const f = fake()
  const { j } = await call(f, '/datasets/gsc-uploads?from=2026-02-10&to=2026-03-10')
  assert.equal(j.data.length, 1); assert.equal(j.data[0].site_url, undefined)
  const c = f.calls[0]
  assert.equal(c.init.method, 'GET'); assert.equal(c.init.redirect, 'error')
  assert.equal(c.url.searchParams.get('select'), 'id,created_at,source,date_start,date_end,rows_count,total_clicks,total_impressions')
  assert.deepEqual(c.url.searchParams.getAll('date_end'), ['gte.2026-02-10']); assert.deepEqual(c.url.searchParams.getAll('date_start'), ['lte.2026-03-10'])
  assert.equal(c.url.searchParams.get('limit'), '51')
})

test('projects without the body; ad keywords need a project and page', async () => {
  const f = fake()
  const p = (await call(f, '/datasets/keyword-projects')).j
  assert.ok(!JSON.stringify(p).includes('SYNTHETIC PROJECT BODY'))
  assert.equal((await call(f, '/datasets/ad-keywords')).r.status, 400)
  const k = (await call(f, `/datasets/ad-keywords?project_id=${P1}&limit=1`)).j
  assert.equal(k.data.length, 1); assert.equal(k.pagination.has_more, true)
  const k2 = (await call(f, `/datasets/ad-keywords?project_id=${P1}&limit=1&cursor=${k.pagination.next_cursor}`)).j
  assert.equal(k2.data[0].id, 'k2'); assert.equal(k2.pagination.has_more, false)
  assert.equal((await call(f, `/datasets/keyword-projects/${P1}`)).j.data.name, 'Synthetic project')
  assert.equal((await call(f, '/datasets/keyword-projects/not-a-uuid')).r.status, 404)
  assert.ok(f.calls.every((c) => c.init.method === 'GET' && !/app_members|app_usage|app_prompt_versions/.test(c.url.pathname)))
})

test('database errors are 503 without details; service key is not a read-only credential', async () => {
  const bad = await call(fake({ status: 500 }), '/datasets/gsc-uploads')
  assert.equal(bad.r.status, 503); assert.equal(bad.j.error.code, 'source_unavailable')
  assert.equal((await call(fake(), '/datasets/gsc-uploads', { token: SERVICE })).r.status, 401)
  assert.equal((await call(fake(), '/datasets/gsc-uploads', { e: { ...env, SUPABASE_SERVICE_ROLE_KEY: '' } })).r.status, 503)
})
