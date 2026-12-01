# Local development

Run Docker, use Node 24 and Bun, then:

```sh
bun run dev:setup
bun run dev:local
```

Setup starts local Supabase, applies migrations to its local database, and creates
`.dev.vars.development` only when it does not already exist. It preserves existing
data and configuration. It does not copy provider credentials from `.env.local`.

Open <http://localhost:8787>. Request an email sign-in link and open the message in
<http://localhost:54324> (Mailpit) in the same browser. Local Mailpit does not
receive staging or production email. An existing browser session can remain valid
after restarting the local services.

## Enable inference

Configure `.dev.vars.development`; it is private local configuration:

- Assistant: `ASSISTANT_ENABLED=true` and `ASSISTANT_MODEL`.
- Summaries: `SUMMARY_ENABLED=true` and `SUMMARY_MODEL`.
- Summaries after new transcripts: also set `SUMMARY_AUTO_ENABLED=true`.
- Current research runtime: `RESEARCH_ENABLED=true`, `RESEARCH_MODEL`,
  `RESEARCH_AGENT_ENABLED=true`, and `FIRECRAWL_API_KEY`.
- Search discovery capability: `RESEARCH_DISCOVERY_ENABLED=true`. Individual
  research requests can still disable discovery and supply exact source URLs.
- Conversation summaries: `CONVERSATION_SUMMARY_ENABLED=true` and
  `CONVERSATION_SUMMARY_MODEL`.

Workers AI inference uses the real remote provider even when the application,
database, Durable Objects and Workflows run locally. Use an authorized model and
Cloudflare account. The starter template leaves inference disabled; setup does not
enable it automatically.

Restart the preview after changing runtime flags or credentials:

```sh
bun run dev:preview
```

Stop the existing preview first. Use `dev:local` instead when application source
changed and a new build is needed. Startup prints a credential-free configuration
summary, including the selected research runtime.

Wrangler's `secrets.required` configuration filters `.dev.vars` keys: a value must
also be declared as a variable or required secret to reach the Worker. Development
declares empty optional Firecrawl and Composio defaults so private local values
are imported. Confirm the provider binding appears in the running preview, not
just that a credential exists in the file.

The research runtime is pinned when a run is accepted. Changing flags does not
convert old runs. Background execution of an Assistant-dispatched run is distinct
from automatic research triggered by a transcript; the latter is not currently
wired as an application-event subscriber.

The preview command invokes the local scheduled handler once per minute for
pending event delivery and background reconciliation. Wrangler's
`--test-scheduled` exposes the handler but does not run cron itself. A failed local
invocation is reported and retried on the next minute. Stop the preview with
Ctrl+C to stop both the Worker and this timer.

## Transcription and storage

Real transcription needs `PYANNOTE_API_KEY` and an HTTPS tunnel whose exact origin
matches `APP_URL`, so the provider can reach its callback. See
`scripts/dev-tunnel.yml` for the tunnel service configuration. After changing the
origin, run `dev:stop` followed by `dev:setup`: an already-running Supabase auth
container retains its old redirect configuration. Startup checks this mismatch
instead of letting email links silently fall back to an obsolete tunnel.

Local database records and local R2 objects are separate persisted resources.
A saved recording row does not establish that its audio object exists. Inspect
the audio endpoint response when playback fails; do not reset the database or
erase local recording recovery data to hide a missing object.

## Diagnose a blocked flow

In Chrome Network, check `/api/workspace.session`, `/api/assistant.availability`,
`/api/assistant.send`, and `/api/researchRuns.get`. Verify the saved note/thread/run
identities, then reload the result. An enabled flag or HTTP 200 is not a completed
provider test: confirm a useful saved answer, evidence, usage and notifications.

`dev:stop` stops Supabase while retaining data. Stop the Worker preview separately.
