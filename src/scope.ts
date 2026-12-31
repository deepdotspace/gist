/**
 * The room that holds this app's data.
 *
 * Fixed on purpose. Existing data lives in this room, so do not derive it from
 * `APP_NAME` (the deploy sets that to the subdomain) or from the app id. Pass
 * this room to SDK helpers that take one: their default is
 * `app:<DEEPSPACE_APP_ID>`, which is empty for this app.
 *
 * No other imports here, so the worker can use it without the client SDK.
 */
export const SCOPE_ID = 'app:gist'
