/**
 * App Worker — Hono-based Cloudflare Worker for DeepSpace apps.
 *
 * Each app owns its RecordRoom DOs. Schemas are baked in at deploy time.
 *
 * Handles:
 *   - WebSocket → app's own RecordRoom DO (real-time data)
 *   - Auth proxy → auth-worker (same-origin cookies)
 *   - Integration proxy → api-worker (LLM, search, etc.)
 *   - Server actions (app-defined, bypass user RBAC)
 *   - Scoped R2 file storage (via platform-worker)
 *   - Scheduled tasks via AppCronRoom DO
 *   - Static asset serving with SPA fallback
 */

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import {
  apiWorkerFetch,
  armCronRoom,
  authenticatedRoomRequest,
  authWorkerFetch,
  BROWSER_PROXY_ROUTES,
  createActionTools,
  integrationConfig,
  integrationHeaders,
  integrationPath,
  isPlatformReservedPath,
  lookupOwn,
  platformWorkerFetch,
  resolveAppMembership,
  resolveSessionReadAuth,
  SAFE_PATH_SEGMENT,
  SESSION_COOKIE,
  socialSignInComplete,
  socialSignInStart,
  verifyJwt,
  workerErrorHandler,
} from 'deepspace/worker'
import type { JwtVerifierConfig, VerifyResult } from 'deepspace/worker'
import {
  RecordRoom,
  YjsRoom,
  CanvasRoom,
  PresenceRoom,
  CronRoom,
  JobRoom,
} from 'deepspace/worker'
import type { DOManifest, DOBindings, Job, JobContext } from 'deepspace/worker'
import { actions } from './src/actions/index.js'
import { tasks as cronTasks, runTask as runCronTask } from './src/cron.js'
import { runJob } from './src/jobs.js'
import { schemas } from './src/schemas.js'
import { SCOPE_ID } from './src/scope.js'
import { integrations } from './src/integrations.js'

// =============================================================================
// DO Manifest — declares all Durable Objects for dynamic deploy bindings
// =============================================================================

export const __DO_MANIFEST__ = [
  { binding: 'RECORD_ROOMS', className: 'AppRecordRoom', sqlite: true },
  { binding: 'YJS_ROOMS', className: 'AppYjsRoom', sqlite: true },
  { binding: 'CANVAS_ROOMS', className: 'AppCanvasRoom', sqlite: true },
  { binding: 'PRESENCE_ROOMS', className: 'AppPresenceRoom', sqlite: true },
  { binding: 'CRON_ROOMS', className: 'AppCronRoom', sqlite: true },
  { binding: 'JOB_ROOMS', className: 'AppJobRoom', sqlite: true },
] as const satisfies DOManifest

// =============================================================================
// Durable Objects — extend to customize behavior
// =============================================================================

export class AppRecordRoom extends RecordRoom<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, schemas, { ownerUserId: env.OWNER_USER_ID })
  }
}

export class AppYjsRoom extends YjsRoom<Env> {}
export class AppCanvasRoom extends CanvasRoom<Env> {}
export class AppPresenceRoom extends PresenceRoom<Env> {}

export class AppCronRoom extends CronRoom<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, { tasks: cronTasks })
  }

  protected async onTask(taskName: string): Promise<void> {
    await runCronTask(taskName, this.env)
  }
}

/**
 * Runs the background jobs in src/jobs.ts. Members see and manage only the jobs
 * they enqueued; admins see every job.
 */
export class AppJobRoom extends JobRoom<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, {
      authorizeWrite: async (user) => {
        if (user.userId.startsWith('anon-')) return false
        const role = await appRole(env, user.userId)
        return role === 'member' || role === 'admin'
      },
      authorizeAllJobs: async (user) =>
        !user.userId.startsWith('anon-') && (await appRole(env, user.userId)) === 'admin',
    })
  }

  protected async onJob(job: Job, ctx: JobContext): Promise<unknown> {
    return await runJob(job, ctx, this.env)
  }
}

// =============================================================================
// Types
// =============================================================================

export interface Env extends DOBindings<typeof __DO_MANIFEST__> {
  ASSETS: Fetcher
  PLATFORM_WORKER?: Fetcher
  PLATFORM_WORKER_URL?: string
  /** Minted on first deploy; proxies omit app identity when it is absent. */
  APP_IDENTITY_TOKEN?: string
  API_WORKER?: Fetcher
  API_WORKER_URL?: string
  AUTH_JWT_PUBLIC_KEY: string
  AUTH_JWT_ISSUER: string
  AUTH_WORKER_URL: string
  APP_NAME: string
  DEEPSPACE_APP_ID: string
  OWNER_USER_ID: string
  APP_OWNER_JWT: string
  /** "true" only under `deepspace dev` and `deepspace test`, never when deployed. */
  DEEPSPACE_DEV?: string
}

export type AppContext = { Bindings: Env }

// =============================================================================
// App
// =============================================================================

const app = new Hono<AppContext>()
app.use('/api/*', cors())

// The CronRoom arms its schedule the first time something fetches it, so wake it
// from the request path, or the daily digest would never start. Once per worker
// instance.
app.use('*', async (c, next) => {
  armCronRoom(c.executionCtx, c.env.CRON_ROOMS, SCOPE_ID, cronTasks)
  await next()
})

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function jwtConfig(env: Env): JwtVerifierConfig {
  return { publicKey: env.AUTH_JWT_PUBLIC_KEY, issuer: env.AUTH_JWT_ISSUER }
}

async function resolveAuth(req: Request, env: Env): Promise<VerifyResult | null> {
  const header = req.headers.get('Authorization')
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) return null
  return (await verifyJwt(jwtConfig(env), token)).result
}

/**
 * The user's role, read from the room this app's data lives in. The SDK's
 * `resolveAppRole` reads `app:<DEEPSPACE_APP_ID>`, which is empty here, so it
 * would treat everyone but the owner as a viewer.
 */
async function appRole(env: Env, userId: string) {
  const membership = await resolveAppMembership(env, userId, undefined, { room: SCOPE_ID })
  return membership?.role ?? 'viewer'
}

/** Drop caller-supplied app identity and attach this app's own, if it has one. */
function reassertAppIdentity(headers: Headers, env: Env): void {
  headers.delete('x-app-identity-token')
  headers.delete('x-app-id')
  if (!env.APP_IDENTITY_TOKEN) return
  headers.set('x-app-identity-token', env.APP_IDENTITY_TOKEN)
  headers.set('x-app-id', env.DEEPSPACE_APP_ID)
}

// ---------------------------------------------------------------------------
// Social OAuth redirect + code exchange
// ---------------------------------------------------------------------------

// Return to the page sign-in started on, or to /home if it named none.
app.get('/api/auth/social-redirect', (c) => socialSignInStart(c.req.raw, c.env))

app.get('/api/auth/oauth-complete', (c) =>
  socialSignInComplete(c.req.raw, c.env, { home: '/home' }),
)

// ---------------------------------------------------------------------------
// Sign out
// ---------------------------------------------------------------------------

app.all('/api/auth/sign-out', async (c) => {
  try {
    await authWorkerFetch(c.env, '/api/auth/sign-out', {
      method: c.req.method,
      headers: c.req.raw.headers,
      body: c.req.method !== 'GET' && c.req.method !== 'HEAD' ? c.req.raw.body : undefined,
    })
  } catch {
    // Always expire the app-scoped cookie, even if auth-worker is unavailable.
  }

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
    },
  })
})

// ---------------------------------------------------------------------------
// Auth proxy → auth-worker (same-origin cookies)
// ---------------------------------------------------------------------------

app.all('/api/auth/*', async (c) => {
  const url = new URL(c.req.url)
  const res = await authWorkerFetch(c.env, url.pathname + url.search, {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: c.req.method !== 'GET' && c.req.method !== 'HEAD' ? c.req.raw.body : undefined,
  })
  const headers = new Headers(res.headers)
  const setCookie = headers.get('set-cookie')
  if (setCookie) {
    headers.set('set-cookie', setCookie.replace(/;\s*Domain=[^;]*/gi, ''))
  }
  return new Response(res.body, { status: res.status, headers })
})

// ---------------------------------------------------------------------------
// Debug proxy → app's RecordRoom DO (local dev/test only, admins only)
// ---------------------------------------------------------------------------

app.all('/api/debug/*', async (c) => {
  if (c.env.DEEPSPACE_DEV !== 'true') return c.notFound()
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'unauthorized' }, 401)
  if ((await appRole(c.env, auth.userId)) !== 'admin') {
    return c.json({ error: 'forbidden' }, 403)
  }
  const stub = c.env.RECORD_ROOMS.get(c.env.RECORD_ROOMS.idFromName(SCOPE_ID))
  return stub.fetch(c.req.raw)
})

// ---------------------------------------------------------------------------
// Integrations proxy → api-worker
// ---------------------------------------------------------------------------

app.get('/api/integrations', async (c) => {
  try {
    const res = await apiWorkerFetch(c.env, '/api/integrations')
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch {
    return c.json({ error: 'Failed to fetch integration catalog' }, 502)
  }
})

app.get('/api/integrations/status', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Sign in required' }, 401)
  const token = c.req.header('Authorization')?.slice(7)
  try {
    const res = await apiWorkerFetch(c.env, '/api/integrations/status', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch {
    return c.json({ error: 'Status proxy failed' }, 502)
  }
})

app.delete('/api/integrations/oauth/:provider/disconnect', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Sign in required' }, 401)
  const token = c.req.header('Authorization')?.slice(7)
  const provider = c.req.param('provider')
  // A plain identifier only: the name becomes an api-worker path segment.
  if (!SAFE_PATH_SEGMENT.test(provider)) return c.json({ error: 'Unknown provider' }, 404)
  try {
    const res = await apiWorkerFetch(
      c.env,
      `/api/integrations/oauth/${encodeURIComponent(provider)}/disconnect`,
      {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
    )
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch {
    return c.json({ error: 'Disconnect proxy failed' }, 502)
  }
})

app.all('/api/integrations/:name/:endpoint', async (c) => {
  const integrationName = c.req.param('name')
  // Plain identifiers only, and only integrations listed in src/integrations.ts.
  const target = integrationPath(integrationName, c.req.param('endpoint'))
  const config = target ? integrationConfig(integrations, integrationName) : undefined
  if (!target || !config) {
    return c.json(
      { error: `Integration "${integrationName}" is not enabled for this app. Add it to src/integrations.ts.` },
      404,
    )
  }
  const billingMode = config.billing ?? 'developer'

  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth && (billingMode === 'user' || !config.anonymous)) {
    return c.json({ error: 'Sign in required for this integration' }, 401)
  }

  const authHeader = c.req.header('Authorization') ?? ''
  const callerJwt = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  const headers = integrationHeaders(
    c.env,
    billingMode,
    callerJwt,
    c.req.header('Content-Type') ?? 'application/json',
  )
  if (!headers) {
    return billingMode === 'user'
      ? c.json({ error: 'Sign in required for this integration' }, 401)
      : c.json({ error: 'This app has no owner token yet (APP_OWNER_JWT); deploy it or run `deepspace dev start`.' }, 503)
  }

  const hasBody = c.req.method !== 'GET' && c.req.method !== 'HEAD'
  const body = hasBody ? await c.req.text() : undefined

  try {
    const res = await apiWorkerFetch(c.env, target, {
      method: c.req.method,
      headers,
      body,
    })
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch (err) {
    console.error('[integration-proxy] failed:', err)
    return c.json({ error: 'Integration proxy failed' }, 502)
  }
})

// ---------------------------------------------------------------------------
// YouTube oEmbed proxy — free, keyless fallback for video metadata when the
// youtube/get-video-details integration is unavailable. Server-side fetch
// avoids the browser CORS restriction on YouTube's oEmbed endpoint.
// ---------------------------------------------------------------------------

app.get('/api/yt-oembed', async (c) => {
  const id = c.req.query('id')
  if (!id || !/^[a-zA-Z0-9_-]{11}$/.test(id)) {
    return c.json({ error: 'invalid id' }, 400)
  }
  const watch = `https://www.youtube.com/watch?v=${id}`
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watch)}&format=json`,
    )
    if (!res.ok) return c.json({ error: 'oembed unavailable' }, 502)
    const data = (await res.json()) as Record<string, unknown>
    return c.json({
      title: data.title ?? '',
      author_name: data.author_name ?? '',
      thumbnail_url: data.thumbnail_url ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    })
  } catch {
    return c.json({ error: 'oembed fetch failed' }, 502)
  }
})

// ---------------------------------------------------------------------------
// WebSocket routes
// ---------------------------------------------------------------------------

// Identity never comes from the URL: authenticatedRoomRequest() strips it and
// forwards only what the verified JWT says.
function wsRoute(
  doNamespace: (env: Env) => DurableObjectNamespace,
  extraIdentity?: (auth: VerifyResult, env: Env) => Promise<{ role?: string }>,
) {
  return async (c: Context<AppContext>) => {
    const id = c.req.param('roomId') ?? c.req.param('docId') ?? c.req.param('scopeId')
    if (!id) return new Response('Not found', { status: 404 })
    const token = new URL(c.req.url).searchParams.get('token')

    let auth: VerifyResult | null = null
    if (token) {
      auth = (await verifyJwt(jwtConfig(c.env), token)).result
      if (!auth) return new Response('Unauthorized', { status: 401 })
    }

    const roomRequest = authenticatedRoomRequest(
      c.req.raw,
      auth,
      auth ? await extraIdentity?.(auth, c.env) : undefined,
    )
    const ns = doNamespace(c.env)
    return ns.get(ns.idFromName(id)).fetch(roomRequest)
  }
}

const withAppRole = async (auth: VerifyResult, env: Env) => ({
  role: await appRole(env, auth.userId),
})

app.get('/ws/:roomId', wsRoute((env) => env.RECORD_ROOMS))
app.get('/ws/yjs/:docId', wsRoute((env) => env.YJS_ROOMS, withAppRole))
app.get('/ws/canvas/:docId', wsRoute((env) => env.CANVAS_ROOMS, withAppRole))
app.get('/ws/presence/:scopeId', wsRoute((env) => env.PRESENCE_ROOMS))
app.get('/ws/cron/:roomId', wsRoute((env) => env.CRON_ROOMS, withAppRole))
app.get('/ws/jobs/:roomId', wsRoute((env) => env.JOB_ROOMS))

// ---------------------------------------------------------------------------
// Server actions
// ---------------------------------------------------------------------------

// Actions run with per-record RBAC off (X-App-Action), so every action must check
// for itself that the caller owns the records it reads or writes.
app.post('/api/actions/:name', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Unauthorized' }, 401)
  const authHeader = c.req.header('Authorization') ?? ''
  const callerJwt = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  if (!callerJwt) return c.json({ error: 'Unauthorized' }, 401)

  const action = lookupOwn(actions, c.req.param('name'))
  if (typeof action !== 'function') return c.json({ error: 'Action not found' }, 404)

  const params = await c.req.json<Record<string, unknown>>()
  const tools = createActionTools(c.env, {
    userId: auth.userId,
    callerJwt,
    integrations,
    roomId: SCOPE_ID,
  })
  const result = await action({ userId: auth.userId, params, tools, env: c.env, callerJwt })
  return c.json(result as unknown as Record<string, unknown>)
})

// ---------------------------------------------------------------------------
// Scoped R2 files → platform-worker
// ---------------------------------------------------------------------------

app.all('/api/files/*', async (c) => {
  // A same-origin GET/HEAD without a bearer is identified by the session cookie,
  // so private files render in <img>, <audio> and <video>. Reads only.
  const auth =
    (await resolveAuth(c.req.raw, c.env)) ?? (await resolveSessionReadAuth(c.req.raw, c.env))
  const userId = auth?.userId ?? null

  const url = new URL(c.req.url)
  const platformUrl = new URL(c.req.url)
  platformUrl.pathname = url.pathname.replace('/api/files', '/internal/files')

  const headers = new Headers(c.req.raw.headers)
  headers.delete('x-user-id')
  reassertAppIdentity(headers, c.env)
  if (userId) headers.set('x-user-id', userId)

  const resp = await platformWorkerFetch(
    c.env,
    new Request(platformUrl.toString(), {
      method: c.req.method,
      headers,
      body: c.req.raw.body,
    }),
  )

  // Rewrite URLs in JSON responses to use the app's origin
  const contentType = resp.headers.get('content-type') ?? ''
  if (contentType.includes('application/json') && c.req.method !== 'HEAD') {
    const body = (await resp.json()) as Record<string, unknown>
    const rewriteUrl = (u: string) => u.replace(/^https?:\/\/[^/]+/, url.origin)
    if (typeof body.url === 'string') body.url = rewriteUrl(body.url)
    if (Array.isArray(body.files)) {
      for (const f of body.files as Array<Record<string, unknown>>) {
        if (typeof f.url === 'string') f.url = rewriteUrl(f.url)
      }
    }
    return c.json(body, resp.status as ContentfulStatusCode)
  }

  return new Response(resp.body, { status: resp.status, headers: resp.headers })
})

// ---------------------------------------------------------------------------
// Same-origin browser proxy for authenticated DeepSpace billing hooks.
// ---------------------------------------------------------------------------

app.all('/_deepspace/*', async (c) => {
  const url = new URL(c.req.url)
  const method = c.req.method
  const allowed = BROWSER_PROXY_ROUTES.some(
    (route) => route.method === method && route.path === url.pathname,
  )
  if (!allowed) return c.json({ error: 'not_found' }, 404)

  const auth = await resolveAuth(c.req.raw, c.env)
  const userId = auth?.userId
  if (!userId) return c.json({ error: 'unauthorized' }, 401)

  const forwardedParams = new URLSearchParams(url.search)
  forwardedParams.set('appId', c.env.DEEPSPACE_APP_ID)
  const queryString = forwardedParams.toString()
  const apiPath =
    url.pathname.replace('/_deepspace/', '/api/') + (queryString ? `?${queryString}` : '')

  const headers = new Headers(c.req.raw.headers)
  headers.delete('x-user-id')
  reassertAppIdentity(headers, c.env)
  headers.set('x-user-id', userId)

  return apiWorkerFetch(c.env, apiPath, {
    method,
    headers,
    body: ['GET', 'HEAD'].includes(method) ? undefined : c.req.raw.body,
  })
})

// ---------------------------------------------------------------------------
// Static assets (SPA fallback) — keep last
// ---------------------------------------------------------------------------

// An unmatched API call, with any method, is a JSON 404 and never the app shell.
app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404))

app.get('*', async (c) => {
  const response = await c.env.ASSETS.fetch(c.req.raw)
  if (response.status !== 404) return response

  // A missing file is a real 404; anything else is a client route.
  const url = new URL(c.req.url)
  const lastSegment = url.pathname.slice(url.pathname.lastIndexOf('/') + 1)
  if (lastSegment.includes('.') || isPlatformReservedPath(url.pathname)) {
    return c.json({ error: 'not_found' }, 404)
  }
  url.pathname = '/'
  return c.env.ASSETS.fetch(new Request(url.toString(), c.req.raw))
})

app.onError(workerErrorHandler('error'))

export default app
