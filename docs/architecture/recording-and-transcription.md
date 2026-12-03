# Recording and transcription

The note owns one recording. The workspace owns the capture session so that
leaving a note does not stop its microphone or redirect its upload. The open note
owns playback, transcript editing, and the [Summary](summary-workflow.md) view.

```mermaid
flowchart LR
    Capture["Microphone or file import"] --> Local["IndexedDB audio and manifest"]
    Local --> Upload["Resume and verify upload"]
    Upload --> Audio["Private R2 audio"]
    Audio --> Accept["Postgres acknowledges upload and admits processing"]
    Accept --> Workflow["RecordingProcessingWorkflow"]
    Workflow --> Provider["pyannote: diarization and transcription"]
    Provider --> Raw["Private R2 provider result"]
    Raw --> Publish["Postgres publishes source turns and transcript.ready"]
    Publish --> View["Transcript with audio playback"]
    View --> Edit["Correction or Undo"]
    Edit --> Corrected["New transcript revision and transcript.corrected"]
```

## Capture, upload, and playback

[`WorkspaceShell`](../../src/components/workspace/WorkspaceShell.tsx) mounts
`RecordingController` and `RecordingDock`. The
[`recording store`](../../src/stores/use-recording-store.ts) owns capture state,
and [`useRecordingSession`](../../src/hooks/use-recording-session.ts) coordinates
session recovery and the background queue. Audio chunks and the local manifest
live in [IndexedDB](../../src/lib/idb-recordings.ts). Upload and pending processing
retain the original account, workspace, note, and recording IDs across navigation
and can resume after reload. [`NoteAudio`](../../src/components/recording/note-audio.tsx)
follows the note being viewed, independently of capture.

[`recording-processing-client.ts`](../../src/lib/recording-processing-client.ts)
handles upload recovery. The upload endpoints persist private R2 audio; large
uploads use [`uploadRecordingPart` and `completeRecordingUpload`](../../src/server/recording-upload-parts.ts)
to resume and verify bounded parts. [`createRecordingRepository.initialize`](../../src/db/recording-repository.ts)
serializes creation per note and permits exact replays. Finalizing local audio
records pending processing intent in IndexedDB. On the server,
`createRecordingRepository.acknowledge` commits recording readiness and
processing admission together and returns the run ID. If the client needs to
reconcile `processing.start`, the recording ID is the exact replayable command
ID. The client persists the accepted run with its local acknowledgement; a
failed status refresh does not undo acceptance.

Browser audio reads go through authenticated
[`recordingAudioResponse`](../../src/server/recording-api.ts). The provider gets an
expiring signed URL on the [provider media route](../../src/app/api/recording-media/%5BworkspaceId%5D/%5BnoteId%5D/%5BrecordingId%5D/route.ts)
instead of public access to the bucket.

## Processing and publication

[`dispatchRecordingOutbox`](../../recording-workflow.ts) addresses the Workflow
by processing run ID. `RecordingProcessingWorkflow` takes a durable
`claimSubmission` before submitting to pyannote. If the submission outcome is
unknown, the Workflow does not repeat the paid POST. The
[signed callback](../../src/app/api/processing-callback/%5BworkspaceId%5D/%5BrunId%5D/route.ts)
can bind the provider job ID and wake the same Workflow; only the Workflow
fetches and validates the actual provider result. It saves raw provider JSON in
private R2 and publishes normalized turns through `createRecordingRepository.publish`.
The transcript and `transcript.ready` commit together. A processing failure
leaves saved audio available.

## Correction and Undo

[`NoteEditor`](../../src/components/workspace/NoteEditor.tsx) shows playback and
the [`ProcessingPanel`](../../src/components/recording/processing-panel.tsx).
The [`TranscriptEditor`](../../src/components/recording/transcript-editor.tsx)
lets a reader seek to speech, assign an existing or new person, or mark the
speaker unknown. [`groupTranscriptPassages`](../../src/lib/transcript-passages.ts)
combines compatible adjacent segments for reading; edit targets remain stable
segment IDs. Word selection starts from estimated timing and allows audio bounds
to be adjusted; the provider turns do not establish exact word timing.

[`useTranscriptCorrections`](../../src/hooks/use-transcript-corrections.ts)
preserves the exact command for recovery and shows pending feedback separately
from its acknowledgement. The [query adapter](../../src/queries/transcript-corrections.ts)
sends `transcripts.command`. A selected-range `split` carries text offsets,
audio bounds, a stable selected-segment ID, and optional assignment.
[`createTranscriptCorrectionRepository.command`](../../src/db/transcript-correction-repository.ts)
validates the current targets and commits the split children, assignment,
correction receipt, and `transcript.corrected` in one transaction. Undo is a
command against the acknowledged correction, with revision and lineage guards
against overwriting newer edits. It restores the prior effective segments without
rewriting provider evidence. A correction or Undo can make a saved Summary
historical; see [Summary source fences](summary-workflow.md).

Useful regression entry points: [recording scope](../../tests/e2e/recording-scope.spec.ts),
[upload recovery](../../tests/worker/recording-recovery.test.ts), and
[correction and Undo persistence](../../tests/db/transcript-corrections.test.ts).
