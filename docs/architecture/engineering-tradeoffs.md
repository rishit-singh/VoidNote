# Engineering trade-offs

**Native acceptance separates two acknowledgement points.** A thread Durable
Object and Think keep an accepted command alive while SQL write-back is
pending. This permits a receipt and potentially provisional output before
projection without making the database optional. In exchange, history needs
an ordered read across both stores, permanent projection rejection needs a
separate archive, and the application must keep publication backpressure after
Think finishes the turn.

**SQL owns canonical results.** Repository transactions can check the scope,
revision, and source facts that make a result valid. The resulting application
history remains readable independently of a running agent. A reply may fail
after a tool has committed, so the UI and workflow must distinguish application
effects from prose that describes them.

**Evidence is bounded and versioned.** Context reads are selective, and old
results retain the source identities they actually used. Snapshot-backed
analysis aids recovery and audit; it does not make edited, deleted or superseded
sources current again. Citation validation and freshness checks are necessary
for publication. Semantic quality requires separate evaluation.

**Historical compatibility is operational.** Reorganizing older definitions
is inexpensive relative to losing the ability to interpret a pending
submission or receipt. Retiring an executable version requires establishing
that neither SQL jobs nor DO-only commands, native checkpoints, exports,
uncertain operations or supported evaluations still need it. Historical
record readers can outlive their executors.

## Next areas to improve

Measure admission, write-back lag, first visible output, and publication
separately on representative traffic. Measure research relevance and semantic
claim support independently of citation validation. Keep extracting
capabilities from the Assistant service switch only where the existing
authorization and mutation boundary stays visible. The admission and terminal
coordinators still hold shared race-sensitive state; any later extraction
needs evidence for cancellation, missing acknowledgements and eviction against
the real runtime entry points.

See [admission and write-back](admission-and-writeback.md),
[state ownership](state-ownership.md), and [observability](observability.md).
