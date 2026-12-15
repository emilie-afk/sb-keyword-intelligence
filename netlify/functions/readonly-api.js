// GET /api/readonly/v1[/...] — read-only API for the management dashboard's server (contract: netlify/lib/readonly-api.mjs).
//
// Reports what this app saves in its Supabase database: GSC uploads (period totals), saved keyword projects, and
// for one upload or project its search queries or ad keywords. Reads go to Supabase's REST API with GET only,
// explicit column lists, a row limit and a timeout. It never calls the model, never fetches pages, never imports
// and never writes. Member lists, usage counters and prompt versions are never read.
//
// The service key is used server-side because the reporting caller has no Supabase user session; the column
// allowlists below are what limit the output.
import { supabaseConfig } from '../lib/auth.js'
import { createReadonlyApi, unavailable, notFound, encodeCursor, invalid } from '../lib/readonly-api.mjs'

export const app = { id: 'sb-keyword-intelligence', name: 'Keyword Intelligence', url: 'https://sb-keyword-intelligence.netlify.app/' }
const READ_TIMEOUT_MS = 6000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const COLS = {
  gsc_uploads: ['id', 'created_at', 'source', 'date_start', 'date_end', 'rows_count', 'total_clicks', 'total_impressions'],
  keyword_projects: ['id', 'created_at', 'updated_at', 'name', 'mode', 'selected_categories', 'page_urls', 'gsc_upload_id', 'gsc_source', 'gsc_date_start', 'gsc_date_end', 'ad_group_count', 'keyword_count', 'save_status'],
  search_queries: ['id', 'upload_id', 'query', 'clicks', 'impressions', 'ctr', 'position', 'category', 'buying_intent', 'is_branded'],
  ad_keywords: ['id', 'project_id', 'upload_id', 'ad_group', 'keyword', 'match_type', 'category', 'headline_1', 'headline_2', 'headline_3', 'landing_url', 'base_keyword', 'source', 'is_gap_category', 'gsc_scope', 'gsc_clicks', 'gsc_impressions', 'gsc_ctr', 'gsc_position', 'gsc_period_start', 'gsc_period_end', 'created_at'],
}

/** One bounded GET against Supabase REST. `filters` are PostgREST query pairs built here only (never from input text). */
export async function select(table, { filters = [], order, limit, offset = 0 }, { env = process.env, fetchImpl = fetch, signal } = {}) {
  const cfg = supabaseConfig(env)
  if (!cfg.url || !cfg.serviceKey) throw unavailable('The database is not configured.')
  const qs = new URLSearchParams({ select: COLS[table].join(','), limit: String(limit), offset: String(offset) })
  if (order) qs.set('order', order)
  for (const [k, v] of filters) qs.append(k, v)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), READ_TIMEOUT_MS)
  // The request is also cancelled when the read-only API gives up on this read (its timeout), so no work outlives it.
  const stop = () => ctrl.abort()
  if (signal) {
    if (signal.aborted) ctrl.abort()
    else signal.addEventListener('abort', stop, { once: true })
  }
  let res
  try {
    res = await fetchImpl(`${cfg.url}/rest/v1/${table}?${qs}`, { method: 'GET', signal: ctrl.signal, redirect: 'error',
      headers: { apikey: cfg.serviceKey, Authorization: `Bearer ${cfg.serviceKey}`, Accept: 'application/json' } })
  } catch { throw unavailable('The database could not be read.') } finally { clearTimeout(timer); if (signal) signal.removeEventListener('abort', stop) }
  if (!res.ok) throw unavailable('The database could not be read.')
  const rows = await res.json().catch(() => null)
  if (!Array.isArray(rows)) throw unavailable('The database answer was not readable.')
  return rows.map((r) => Object.fromEntries(COLS[table].map((c) => [c, r[c] === undefined ? null : r[c]])))
}

/** Keyset-free offset paging: fetch limit+1 to know whether there is more. */
async function page(table, q, opts, deps) {
  const offset = q.cursor ? Number(q.cursor.o) : 0
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw invalid('Invalid cursor.')
  const rows = await select(table, { ...opts, limit: q.limit + 1, offset }, deps)
  const more = rows.length > q.limit
  return { data: rows.slice(0, q.limit), pagination: { limit: q.limit, next_cursor: more ? encodeCursor({ o: offset + q.limit }) : null, has_more: more } }
}

export function buildHandler(deps = {}) {
  const d = (ctx) => ({ env: deps.env || ctx.env, fetchImpl: deps.fetchImpl || fetch, signal: ctx.signal })
  const dateFilters = (q, start, end) => (q.from ? [[end, `gte.${q.from}`], [start, `lte.${q.to}`]] : [])
  return createReadonlyApi({
    app,
    otherSecrets: ['SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY', 'SUPABASE_ANON_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'ANTHROPIC_API_KEY'],
    datasets: {
      'gsc-uploads': {
        description: 'Google Search Console uploads: period, row count and totals. Date filters select uploads whose period overlaps.',
        pollMinutes: 1440, cacheMs: 5 * 60_000,
        query: { params: { source: { re: /^[a-z0-9_-]{1,40}$/ } }, dates: { maxDays: 731 }, page: { default: 50, max: 200 } },
        list: async (ctx) => page('gsc_uploads', ctx.query, { order: 'created_at.desc,id.desc',
          filters: [...dateFilters(ctx.query, 'date_start', 'date_end'), ...(ctx.query.filters.source ? [['source', `eq.${ctx.query.filters.source}`]] : [])] }, d(ctx)),
        detail: async (ctx, id) => {
          if (!UUID.test(id)) throw notFound()
          const rows = await select('gsc_uploads', { filters: [['id', `eq.${id}`]], limit: 1 }, d(ctx))
          if (!rows.length) throw notFound()
          return { data: rows[0], data_updated_at: rows[0].created_at }
        },
      },
      'keyword-projects': {
        description: 'Saved keyword projects (no project body). Date filters use the last update date.',
        pollMinutes: 1440, cacheMs: 5 * 60_000,
        query: { params: { save_status: { re: /^[a-z_]{1,30}$/ } }, dates: { maxDays: 731 }, page: { default: 50, max: 200 } },
        list: async (ctx) => page('keyword_projects', ctx.query, { order: 'updated_at.desc,id.desc',
          filters: [...(ctx.query.from ? [['updated_at', `gte.${ctx.query.from}T00:00:00Z`], ['updated_at', `lt.${ctx.query.to}T23:59:59.999Z`]] : []),
            ...(ctx.query.filters.save_status ? [['save_status', `eq.${ctx.query.filters.save_status}`]] : [])] }, d(ctx)),
        detail: async (ctx, id) => {
          if (!UUID.test(id)) throw notFound()
          const rows = await select('keyword_projects', { filters: [['id', `eq.${id}`]], limit: 1 }, d(ctx))
          if (!rows.length) throw notFound()
          return { data: rows[0], data_updated_at: rows[0].updated_at }
        },
      },
      'search-queries': {
        description: 'Search queries of one GSC upload (upload_id required), by clicks.',
        pollMinutes: 1440, cacheMs: 5 * 60_000,
        query: { params: { upload_id: { re: UUID } }, page: { default: 200, max: 1000 } },
        list: async (ctx) => {
          if (!ctx.query.filters.upload_id) throw invalid('upload_id is required.')
          return page('search_queries', ctx.query, { order: 'clicks.desc.nullslast,id.asc', filters: [['upload_id', `eq.${ctx.query.filters.upload_id}`]] }, d(ctx))
        },
      },
      'ad-keywords': {
        description: 'Ad keywords of one saved project (project_id required), by ad group.',
        pollMinutes: 1440, cacheMs: 5 * 60_000,
        query: { params: { project_id: { re: UUID } }, page: { default: 200, max: 1000 } },
        list: async (ctx) => {
          if (!ctx.query.filters.project_id) throw invalid('project_id is required.')
          return page('ad_keywords', ctx.query, { order: 'ad_group.asc.nullslast,id.asc', filters: [['project_id', `eq.${ctx.query.filters.project_id}`]] }, d(ctx))
        },
      },
    },
  })
}

export const readonlyHandler = buildHandler()
export default async (req) => readonlyHandler(req, process.env)
export const config = { path: ['/api/readonly/v1', '/api/readonly/v1/*'] }
