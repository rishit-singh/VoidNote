# System overview

VoidNote turns a recording into a transcript that can be corrected, reviewed,
summarized, and used as evidence in later questions. A speaker label reported by
a transcription provider does not establish who a person is. A transcript
assertion is likewise distinct from a verified finding. Keeping those identities
and evidence boundaries separate is what makes later source validation possible.

```mermaid
flowchart LR
    UI["Browser: Next.js, TanStack Query, Zustand"]
    IDB["IndexedDB: audio chunks and recoverable local work"]
    W["Cloudflare Worker: OpenNext, tRPC, media and output bridges"]
    AUTH["Supabase Auth"]
    DB["PostgreSQL via Hyperdrive: canonical records"]
    R2["Private R2: audio, snapshots, and artifact payloads"]
    DO["Durable Objects: Assistant, Summary and Research Think agents; ActivityHub"]
    WF["Cloudflare Workflows: recording, Summary, Research, conversation summaries"]
    Q["Cloudflare Queue: application-event delivery IDs"]
    AI["Workers AI"]
    EXT["pyannoteAI, Firecrawl, Composio where enabled"]
    OTel["OpenTelemetry export when configured"]

    UI --> IDB
    UI -->|"authenticated requests; signed or leased transports where applicable"| W
    W --> AUTH
    W --> DB
    W --> R2
    W -->|"internal RPC"| DO
    W -->|"async dispatch and reconciliation"| WF
    W -->|"async event relay"| Q
    Q -->|"async delivery"| W
    WF --> DO
    WF --> DB
    WF --> R2
    WF --> AI
    DO --> DB
    DO --> AI
    W --> EXT
    WF --> EXT
    DO --> EXT
    W -.-> OTel
    WF -.-> OTel
    DO -.-> OTel
```

[The Worker entry](../../worker.ts) intercepts the two output WebSockets, routes
the remaining HTTP traffic to OpenNext, and owns scheduled and Queue handlers.
[The app layout](../../src/app/layout.tsx) mounts the browser query provider.
[The tRPC adapter](../../src/server/trpc/http.ts) bounds the request before
passing it to tRPC; [authenticated procedures](../../src/server/trpc/init.ts)
resolve the principal and reject cross-origin mutations. Repositories scope
domain reads and transactions independently of browser state and transport.
Audio upload and playback and signed processing callbacks use HTTP routes
suited to bytes and provider callbacks.

The execution paths differ according to their durable unit of work: Assistant
accepts a conversation command, Summary analyzes a specific transcript version,
Research investigates a saved run, and Conversation Summaries compress a bounded
range of saved chat. See [agent architecture](agent-architecture.md) for the
entry points and [state ownership](state-ownership.md) for what survives restart.
