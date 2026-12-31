import { test, expect } from '@playwright/test'

test.describe('API tests (signed out)', () => {
  test('auth proxy forwards to auth worker', async ({ request }) => {
    expect((await request.get('/api/auth/ok')).ok()).toBeTruthy()
  })

  test('integrations that are not listed answer 404', async ({ request }) => {
    for (const path of ['openai/chat-completion', 'fal/run-model', 'google/gmail-send', 'not-a-real-integration/none']) {
      const res = await request.post(`/api/integrations/${path}`, { data: {} })
      expect(res.status(), path).toBe(404)
      expect((await res.json()).error, path).toContain('not enabled for this app')
    }
  })

  test('listed integrations need sign-in', async ({ request }) => {
    for (const path of ['youtube/get-video-details', 'apify/run-actor', 'anthropic/chat-completion', 'latex-compiler/compile', 'email/send']) {
      const res = await request.post(`/api/integrations/${path}`, { data: {} })
      expect(res.status(), path).toBe(401)
    }
  })

  test('an encoded path cannot reach another API route', async ({ request }) => {
    const res = await request.post('/api/integrations/youtube/..%2F..%2Fusers%2Fme', { data: {} })
    expect(res.status()).toBe(404)
  })

  test('actions and debug routes need sign-in', async ({ request }) => {
    expect((await request.post('/api/actions/constructor', { data: {} })).status()).toBe(401)
    expect((await request.get('/api/debug/state')).status()).toBe(401)
  })

  test('missing API routes and files are 404, client routes load the app', async ({ request }) => {
    const api = await request.post('/api/nope', { data: {} })
    expect(api.status()).toBe(404)
    expect(await api.json()).toEqual({ error: 'not_found' })
    expect((await request.get('/assets/missing-abc123.js')).status()).toBe(404)
    const page = await request.get('/v/some-id')
    expect(page.status()).toBe(200)
    expect(await page.text()).toContain('<div id="root">')
  })

  test('resolving a channel needs sign-in', async ({ request }) => {
    const res = await request.post('/api/actions/resolveChannel', { data: { input: '@youtube' } })
    expect(res.status()).toBe(401)
  })

  test('the oEmbed proxy only takes a video id', async ({ request }) => {
    expect((await request.get('/api/yt-oembed?id=https://example.com')).status()).toBe(400)
  })
})
