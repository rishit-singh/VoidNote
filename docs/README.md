# Engineering documentation

Start with the [engineering walkthrough](architecture/engineering-walkthrough.md)
to follow a request from the UI to the agent and back. The
[architecture index](architecture/README.md) is the reference by subsystem.

- **Develop:** [Local development](development/local-development.md) ·
  [Testing](development/testing.md) ·
  [Module conventions](development/module-conventions.md).
- **Operate:** [Deployment](operations/deployment.md) ·
  [Incident recovery](operations/incident-recovery.md).
- **Find a persistence owner:** [State ownership](architecture/state-ownership.md) ·
  [Database models](architecture/database-models.md).

## Historical notes

The dated notes are snapshots of design, delivery, and verification at specific
revisions. Their source paths and deployment status can differ from the current
tree. The [May codebase map](2026-05-16-02-codebase-map.md) describes the earlier
application; the [recording UX reset](2026-11-14-recording-ux-reset.md) marks the
recording-first transition. For recent decisions, see the
[workflow evidence and recovery notes](2026-11-30-workflow-evidence-and-recovery.md),
[native admission notes](2026-12-01-summary-tolerance-and-chat-admission.md), and
[Assistant contract cleanup](2026-12-01-assistant-contract-cleanup.md).
