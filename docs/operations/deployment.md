# Deployment

The OpenNext app ships as a Cloudflare Worker. Environment blocks in
[`wrangler.jsonc`](../../wrangler.jsonc) define bindings and feature flags.
Staging has its own Supabase data, Hyperdrive, queue, bucket, and runtime
instances; keep its credentials and fixtures separate from production.

| Target     | Release path                                                                                                                                                                                                                                                                           |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staging    | [`staging.yml`](../../.github/workflows/staging.yml) checks the selected SHA on `staging/**` pushes or manual dispatch, builds and dry-runs the staging package, migrates staging Postgres, then deploys the checked output. It omits the production-configured local browser suite.   |
| Production | [`ci.yml`](../../.github/workflows/ci.yml) adds built-preview browser checks and deploys only from a checked `main` push whose SHA is still the remote `main` head. Pull requests and manual dispatches are checks-only. Production migrations are a separately coordinated operation. |

Staging delivery requires the `STAGING_DATABASE_URL` environment secret,
`STAGING_APP_URL` environment variable, and Cloudflare account and deployment
credentials. Production CI takes Cloudflare credentials from Actions secrets.
Application secrets and provider enablement belong to the target Worker.
Use the [staging notes](../staging.md) for provisioning history and
[CI delivery notes](../2026-11-15-ci-delivery.md) for the production release design.

Both workflows reuse checked OpenNext output and record the commit, returned
Cloudflare version, and health result in Actions. The `/api/health` smoke checks
availability and a request ID. Confirm authenticated reads and the feature's
end-to-end behavior separately. If a release adds a Durable Object RPC, confirm
read-only calls against the deployed HTTP and DO versions before enabling a
dependent write path. A healthy HTTP Worker can briefly call an older DO.

Coordinate schema compatibility with the deployed and candidate Workers.
Keep applied migration files intact; use the
[migration history notes](../../drizzle/history/README.md) when both historical
upgrade paths matter. A failed health smoke does not roll the Worker back
automatically. Manual local deployment is an explicitly authorized recovery
exception; see [incident recovery](incident-recovery.md).
