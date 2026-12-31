/**
 * Two signed-in users. Needs two test accounts:
 *   npx deepspace test accounts list
 */
import { test, expect, loadAllTestAccounts } from 'deepspace/testing'
import { callIntegration } from './helpers/api'
import { captureConsoleErrors } from './helpers/errors'

const usable = loadAllTestAccounts().length
test.skip(usable < 2, `Needs 2 usable test accounts, found ${usable}.`)

test('two users stay signed in as themselves and cannot call unlisted integrations', async ({ users }) => {
  const both = await users(2)
  const errors = both.map((u) => captureConsoleErrors(u.page))
  await Promise.all(both.map((u) => u.page.goto('/home')))
  const account = (u: (typeof both)[number]) => u.page.getByLabel('Sign out').locator('..')
  for (const u of both) await expect(account(u)).toContainText('@', { timeout: 15_000 })
  const names = await Promise.all(both.map((u) => account(u).innerText()))
  expect(names[0]).not.toBe(names[1])
  expect(errors).toEqual([[], []])

  for (const u of both) {
    const res = await callIntegration(u.page, 'openai/chat-completion')
    expect(res.status).toBe(404)
    expect(res.body).toContain('not enabled for this app')
  }
})

test('the digest setting is saved for one user only', async ({ users }) => {
  const [a, b] = await users(2)
  const on = /On — a daily summary/
  const off = /Off — new reads only/
  await Promise.all([a, b].map((u) => u.page.goto('/following')))
  await expect(a.page.getByText(on)).toBeVisible({ timeout: 15_000 })
  // Let the first-visit reading stats land, since the setting lives in that row.
  await expect(a.page.getByText(/day reading streak/).first()).toBeVisible({ timeout: 10_000 })

  await a.page.getByRole('button', { name: /Email me a digest/ }).click()
  await expect(a.page.getByText(off)).toBeVisible()
  await a.page.reload()
  await expect(a.page.getByText(off)).toBeVisible({ timeout: 15_000 })
  await expect(b.page.getByText(on)).toBeVisible()

  await a.page.getByRole('button', { name: /Email me a digest/ }).click()
  await expect(a.page.getByText(on)).toBeVisible()
})

test('API status page renders loading success and error states', async ({ users }) => {
  const [user] = await users(1)
  let shouldFail = false
  let requestCount = 0

  await user.page.route('**/api/integrations', async (route) => {
    requestCount += 1
    if (shouldFail) {
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, error: 'Catalog unavailable' }),
      })
      return
    }

    await new Promise((resolve) => setTimeout(resolve, 100))
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: { integrations: { openai: {}, wikipedia: {} } } }),
    })
  })

  await user.page.goto('/api-status')
  await expect(user.page.getByText('Loading integration catalog...')).toBeVisible()
  await expect(user.page.getByText('Integration catalog ready')).toBeVisible()
  await expect(user.page.getByText('2 integrations available.')).toBeVisible()

  shouldFail = true
  await user.page.getByRole('button', { name: 'Refresh' }).click()
  await expect(user.page.getByText('Catalog unavailable')).toBeVisible()
  await expect(user.page.getByText('Showing the last loaded catalog')).toBeVisible()
  await expect(user.page.getByText('Integration catalog ready')).toBeVisible()

  const urlAfterFailure = user.page.url()
  const requestsAfterFailure = requestCount
  await user.page.getByRole('button', { name: 'Refresh' }).click()
  await expect.poll(() => requestCount).toBeGreaterThan(requestsAfterFailure)
  expect(user.page.url()).toBe(urlAfterFailure)
})

test('API status page shows local retry after first-load API failure', async ({ users }) => {
  const [user] = await users(1)
  let requestCount = 0

  await user.page.route('**/api/integrations', async (route) => {
    requestCount += 1
    await route.fulfill({
      status: 502,
      contentType: 'application/json',
      body: JSON.stringify({ success: false, error: 'Catalog unavailable' }),
    })
  })

  await user.page.goto('/api-status')
  await expect(user.page.getByText('Loading integration catalog...')).toBeVisible()
  await expect(user.page.getByText('Could not load API data')).toBeVisible()
  await expect(user.page.getByText('Retried 1 time automatically.')).toBeVisible()

  const retryButton = user.page.getByRole('button', { name: 'Retry' })
  await expect(retryButton).toBeVisible()

  const urlAfterFailure = user.page.url()
  const requestsAfterFailure = requestCount
  await retryButton.click()
  await expect.poll(() => requestCount).toBeGreaterThan(requestsAfterFailure)
  expect(user.page.url()).toBe(urlAfterFailure)
})
