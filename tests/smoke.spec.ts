import { test, expect } from '@playwright/test'
import { captureConsoleErrors } from './helpers/errors'

test.describe('Smoke tests (signed out)', () => {
  test('home loads without JS errors', async ({ page }) => {
    const errors = captureConsoleErrors(page)
    await page.goto('/')
    await expect(page).toHaveURL(/\/home$/)
    await expect(page.getByRole('heading', { name: /gist of any video/i })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Sign in to save the videos you read.')).toBeVisible()
    await expect(page.getByLabel('Sign out')).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test('making a gist asks for sign-in', async ({ page }) => {
    await page.goto('/home')
    await page.getByLabel('YouTube video URL').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    await page.getByRole('button', { name: 'Get the gist' }).click()
    await expect(page.getByTestId('auth-overlay')).toBeVisible()
  })

  test('following asks for sign-in', async ({ page }) => {
    await page.goto('/following')
    await expect(page.getByText('Follow your channels')).toBeVisible({ timeout: 15_000 })
  })

  test('a gist that does not exist says so', async ({ page }) => {
    await page.goto('/v/no-such-gist')
    await expect(page.getByText(/This gist doesn.t exist/)).toBeVisible({ timeout: 15_000 })
  })

  test('unknown route shows 404', async ({ page }) => {
    await page.goto('/nonexistent-page-xyz')
    await expect(page.locator('text=404')).toBeVisible({ timeout: 15_000 })
  })
})
