/**
 * Integration allowlist and billing.
 *
 * Only integrations listed here can be called through this app; any other name
 * answers 404. Every call needs a signed-in user.
 *
 * - 'developer': The app owner pays.
 * - 'user': The calling user pays.
 */

export const integrations: Record<
  string,
  { billing: 'developer' | 'user'; anonymous?: boolean }
> = {
  // Making a gist (src/lib/gist-core.ts).
  youtube: { billing: 'developer' }, // title, channel and length
  apify: { billing: 'developer' }, // the transcript
  anthropic: { billing: 'developer' }, // the notes, the quiz and "Ask this video"
  // PDF export (src/lib/export.ts).
  'latex-compiler': { billing: 'developer' },
  // The daily digest (src/cron.ts).
  email: { billing: 'developer' },
}
