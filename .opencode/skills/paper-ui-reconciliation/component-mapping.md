# VoidNote component mapping

[Paper: VoidNote](https://app.paper.design/file/01M6FXDSYDMX5DB6MCK4KMY33J/p-1-0).
Reference states: **Live conversation**, **Mobile**, **Profiles / Research sketch**
(desktop and mobile), and **Profiles / New research sketch**. The December 4
staging comparison inspected **Sales Call** in saved playback and **Joe Rogan**
with saved research. The former shares layout with the active recording design
but has different controls. Numeric targets below come from Paper hierarchy,
computed styles or focused JSX.

| Component          | Paper contract                                                                                                              | Staging discrepancy → code owner                                                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App rail           | Desktop 224px, 36px block / 16px inline padding, 32px section gaps                                                          | Compare in `src/components/workspace/WorkspaceShell.tsx`; retain Ask, Activity, and account controls as app extensions.                                                                                       |
| Note heading       | 800px column; title IBM Plex Mono 24/34px, 500, −0.03em; metadata beneath                                                   | Title/metadata in `src/components/workspace/NoteEditor.tsx`; retain save/recovery actions.                                                                                                                    |
| Note navigation    | 47px desktop, 46px mobile; 1px `#2B333E` divider; Ask at trailing edge                                                      | `NoteEditor.tsx`; Transcript tab supplies the panel label.                                                                                                                                                    |
| Transcript top     | Live text control only when applicable, then speech                                                                         | Redundant visible heading and gap in `src/components/recording/processing-panel.tsx`; show transcript actions only when available.                                                                            |
| Desktop passage    | 60px non-shrinking time gutter, 16px gap; speaker and speech share remaining lane; 8px vertical gap, 30px between passages  | Timestamp and speaker share a row but speech starts at page edge in `src/components/recording/transcript-editor.tsx`; retain playback, correction, selection and Undo.                                        |
| Passage type       | Time 12/20px; speaker 13/20px at 500; speech 15/27px                                                                        | Separate typography by role in `transcript-editor.tsx`.                                                                                                                                                       |
| Mobile passage     | 24px content inset, 28px between passages, speaker and time share a header, speech uses full width                          | Responsive variant of the same passage; don't squeeze the desktop gutter into 390px.                                                                                                                          |
| Recorder/player    | Capture dock: 800 × 68px, inline 16px, 6px radius. Summary + chat desktop column: 1104px, saved player reference 88px high  | Player exceeds the transcript width in staging; align `src/components/recording/recording-dock.tsx` with its current note column. Keep playback controls in saved states and capture controls in live states. |
| Profile directory  | 278px on desktop; 24px inset, 14px gap; local title/New action; 40px search                                                 | Page-wide title and oversized directory in `src/components/People.tsx`. Use the **Research sketch** for selected profile hierarchy; the original Profiles overview is a separate reference.                   |
| Directory row      | 62px reference, 10px block / 12px inline padding, 4px gap/radius; text-only identity and metadata                           | Current avatar/chevron and generic repeated subtitle: align `People.tsx` to the selected profile artboard; preserve selected and unsaved states.                                                              |
| Profile reader     | Desktop inner lane 762px, 22px vertical rhythm; mobile 24px inset, 14px gaps and Back                                       | `People.tsx` currently stacks edit controls, research and appearances; use one reader scroll.                                                                                                                 |
| Profile identity   | Desktop name 30/40px at 500, −0.03em; description and 44px Edit; mobile name reference height 34px                          | Always-open editor dominates first viewport. Keep existing save, delete, conflict and contact revision behavior under explicit editing.                                                                       |
| Profile navigation | Research / Recordings; 44px row, 24px gap, bottom divider                                                                   | `People.tsx` owns tabs; `src/components/person-appearances.tsx` supplies the recording list without a competing vertical scroll.                                                                              |
| Research actions   | Last checked date when present, New research 120 × 44px                                                                     | `src/components/research/ContactResearchPanel.tsx`: show findings ahead of the form, and keep pending/recovery status reachable.                                                                              |
| Finding            | Question, statement 21/30px desktop or 17/26px mobile at 500, −0.02em, source toggle                                        | `src/components/research/findings.tsx`: prioritize each supported claim; keep answer quality separate from run status and preserve no-evidence outcomes.                                                      |
| Evidence           | 2px left rule `#3E5063`, 16px inset, 8px internal gap; source label, excerpt and retrieval date                             | Long URLs and expanded quotes dominate staging; use disclosure and wrap content in `findings.tsx`.                                                                                                            |
| History            | 44px disclosure line for history and original questions                                                                     | Multiple runs start expanded on staging. Keep older runs, gaps and original inputs reachable in `ContactResearchPanel.tsx`.                                                                                   |
| Research request   | Mobile bottom sheet: 24px inline, 18px gaps, 12px top corners; 44px dismiss and submit; saved-links action beside link hint | Move the current form to an overlay; reuse the same keyed questions, source limits, validation, draft and exact retry.                                                                                        |

The Home, Settings, Summary, embedded Ask and Interaction states artboards are
separate comparisons. The embedded Ask artwork does not specify standalone Ask.
Phone status bars and home indicators are canvas scaffolding, not web controls.

## Implementation decisions

- The workspace shell owns the shared note/player width. Desktop Ask can
  expand the column; short viewports compact the player to leave space for
  readable transcript lines. Speaker correction and download remain distinct
  controls where the capture artboard shows only live text.
- The research reader uses the existing checked findings and their sources.
  Current, active, and most recent useful runs stay visible; older runs,
  report overviews, original inputs and citation lists remain expandable.
  Run and evidence-quality labels are app data, including failures and stale
  results that the Paper samples do not depict.
- The mobile request form uses the existing accessible dialog (bottom-aligned
  on mobile), with the standard dismiss control and app tokens. The reader
  also keeps authored organization, role and links available outside editing.
- Matching visual states were inspected in authenticated staging before the
  changes and in Chromium fixtures against the built Worker afterward.
  The fixtures exercise layout and interaction without submitting provider work.

## December 7 implementation record

Current candidate delivery status is tracked separately in
[`docs/2026-12-07-paper-components-and-state.md`](../../../docs/2026-12-07-paper-components-and-state.md).
The Paper reference was reopened during integration and its token hash remained
`811c9dc5`. Main-reported local checks and production Worker build/package pass.
Final browser evidence includes Home at desktop/mobile, navigation at
1440/1024/390, reduced-motion research dialog, desktop Ask, and no Activity
overlap at 1024px. The full rerun had a known baseline WebKit direct-reload
failure; an installed-Chrome short-height Ask assertion was corrected. After
the final CSS rebuild, 53 affected Chromium tests and 10 installed-Chrome tests
passed. Three additional Ask checks saved desktop/mobile/short-height frames.
These are fixture-backed built-Worker checks on `ui/paper-components-state`
from base `42a41b0`, not authenticated hosted or real-provider acceptance.
