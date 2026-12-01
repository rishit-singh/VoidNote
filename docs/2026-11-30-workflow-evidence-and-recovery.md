# Workflow evidence and recovery

On November 30 a corrected staging recording with 178 passages contained 15,881
UTF-8 bytes of transcript text. The passage array alone serialized to 82,540
bytes, above Summary's 64,000-byte proof limit. No inference ran. Six preparation
attempts spent 310 seconds in backoff. A separate job reached publication with
17 valid passage IDs; one copied quote capitalized the second “you” in “You you
connect to it wirelessly.” The source substring check rejected the Key Moment.
Neither failed job emitted `summary.published`.

## Design decisions

Keep the canonical snapshot in private R2 and pin its checksum and source revision
in Postgres. The model needs ordered text, scoped evidence handles and speaker
context; it does not need correction lineage and duplicated UUIDs in every row.
The server resolves a handle to a literal bounded excerpt. Playback and research
consume the canonical public citation. A valid handle alone does not prove a
claim, speaker assignment or mentioned person's identity.

Prefer a single model call when the compact request fits. A multi-page reader
does not extend a model's window if every page remains in the same history.
Multi-call support requires bounded synthesis, complete coverage accounting and
one recoverable provider receipt per operation. A permanent capacity rejection
should show its stage, measured unit and limit without invoking the provider.

## Regression criteria

The named-speaker podcast exposed a separate failure after compact citations
shipped. Replaying the saved v11 tool output against its checksum-verified
snapshot reproduced all 12 rejected research candidates. Each was attributed
to George Hotz, but each also declared him as a required subject. The literal
name-in-quote check dropped his entry even though the speaker assignment was
confirmed. Coverage was incomplete and no research ran. Test personal claims,
entity claims and unresolved subjects independently: a company finding belongs
on the note and must not enter a speaker's personal memory.

The local Artemis I investigation correctly distinguished the August 29 launch
target from the November 16 liftoff, but both drafts failed publication. One
195-character caption appeared twice inside the same 2,000-character evidence
read. A page ID plus verbatim quote could not select the occurrence. Replay
both occurrences against the saved source: each selection must yield its own
exact UTF-16 range. Repeated reads must not change the result. Never choose
the first global match or accept text omitted from the model's evidence.

The saved staging Rogan interview-style Workflow
`1f871670-d153-5315-93b5-1c26bbafb1ca` reproduced this rejection category:
both initial and corrected publication steps returned `published: false` with
`ambiguous-excerpt-offset`. Cloudflare recorded the step calls as successful
because they returned normally; that does not establish report publication.
Expected rejection diagnostics must retain the safe validation reason, not
only the enclosing call's success.

The two independent completed Rogan runs retained their results. Their
`research-memory-v1` deliveries completed on the first attempt, and staging
contains five active source-supported memories with research-finding provenance
on the correct person (three from the UFO-record run, two from the professional
profile run). This establishes persisted ingestion, not browser presentation,
new-chat recall quality, or the truth of every finding.

## Research repair implementation checkpoint

`agent/workflow.ts` now carries the checkpointed rejected candidate into the
single correction turn explicitly. Think's saved history omits structured
final-answer arguments, so history alone cannot preserve valid sibling findings.
`agent/citation-references.ts` supplies the exact issued passages referenced by
that candidate; an unknown ref also includes deterministic already-issued
alternatives. No new source fetch is authorized by correction.

`agent/context.ts` bounds the complete serialized request, including repair
data, before model admission. Irreducible overflow uses a stable capacity code
recognized by both Workflow failure handling and terminal reconciliation;
legacy capacity messages remain recognized for existing work. Publication
diagnostics record bounded rejection categories, including citation validation
reasons, rather than candidate content.

Local evidence: 40 focused Worker tests passed before the final unknown-ref
addition; the affected native Workflow/reference suites then passed 11 tests.
Terminal-dispatch checks passed after adding capacity-code privacy coverage.
Seventeen tool tests and five real Postgres publication/receipt tests passed,
using a newly created isolated test database that was removed afterward.
Full `bun run typecheck`, focused lint and changed-file formatting passed.
Independent review closed its unknown-ref finding with no remaining blocker.

The initial build blocker was disk space. Authorized cleanup of Homebrew
download archives and npm's package cache recovered about 2.3 GB, leaving 2.6 GB
free. Local artifacts and application data were preserved. Build/delivery gates
subsequently passed locally: staging Worker build and packaging dry run, full
format/lint, and all 756 DB tests across 83 files plus 54 auth tests. Full types
had already passed on the same runtime code.

The full Worker suite passed 300 tests and exposed one existing stream-test
startup race: an allowed empty initial snapshot could precede the asserted text.
The test now accepts that exact optional frame while retaining exact text and
post-revocation closure assertions; all 10 affected output tests passed afterward.
The database-socket test was separately enabled with an isolated Postgres URL
and passed all five checks. The explicit pinned-TLS observation skip remains.
No production chat behavior changed.

Hosted delivery and acceptance remain separate from these local checks.
Complete the authorized staging journey before claiming product acceptance.
Chat acknowledgement and transport work remain subsequent slices.

## Remaining product acceptance

- Exercise corrected-generation admission, a source change before inference,
  and a source change during inference. Check receipts as well as job status.
- Resolve excerpts for core claims, action witnesses, Key Moments and optional
  research; preserve valid siblings and never infer identity from a speaker.
- Separate time to first Workflow acceptance from retry sleep and model wait.
  A reconciliation timestamp is not proof of when the Workflow first started.
- Confirm real citation playback and a sourced finding on the mentioned
  non-speaker's profile after disconnect. A persisted run or mock is not proof
  of either user-visible outcome.
