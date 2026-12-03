# Local development

Use Node 24, Bun 1.4.0, and a running Docker daemon. From the repository root:

```sh
bun install --frozen-lockfile
bun run dev:setup
bun run dev:local
```

[`dev:setup`](../../scripts/dev-local.ts) starts local Supabase, applies Drizzle
migrations to its database, and creates `.dev.vars.development` from the
template if it is missing. Existing data and private configuration are
preserved. `dev:local` builds and starts the development Worker preview. Open
<http://localhost:8787>, request an email sign-in link, and open it from
[local Mailpit](http://localhost:54324) in the same browser.

Use `bun run dev:preview` to restart an existing build after a private
configuration change; use `dev:local` after source changes. Stop the preview
with Ctrl+C. `bun run dev:stop` stops local Supabase and preserves its data.
The preview helper invokes the scheduled Worker handler once per minute so
pending deliveries and reconciliation can progress locally.

The [development template](../../.dev.vars.example) leaves provider inference
disabled. Use the feature's own flag and authorized model in
`.dev.vars.development` when exercising a live provider. Local Worker execution
does not make the Workers AI provider local. Real transcription also needs
`PYANNOTE_API_KEY` and a reachable HTTPS callback origin matching `APP_URL`.
An origin change requires restarting Supabase configuration with `dev:stop`
then `dev:setup` so new auth redirects use it.

Local Postgres and private R2 are separate. A saved recording or Summary
reference only proves the row exists; if playback or evidence fails, check the
authorized endpoint and the referenced object in the active preview's storage.
See the [local setup notes](../local-development.md) for provider flags, tunnel
configuration, and effective Wrangler bindings.
