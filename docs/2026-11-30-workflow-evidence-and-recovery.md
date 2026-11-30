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

- Exercise corrected-generation admission, a source change before inference,
  and a source change during inference. Check receipts as well as job status.
- Resolve excerpts for core claims, action witnesses, Key Moments and optional
  research; preserve valid siblings and never infer identity from a speaker.
- Separate time to first Workflow acceptance from retry sleep and model wait.
  A reconciliation timestamp is not proof of when the Workflow first started.
- Confirm real citation playback and a sourced finding on the mentioned
  non-speaker's profile after disconnect. A persisted run or mock is not proof
  of either user-visible outcome.
