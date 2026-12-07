---
name: paper-ui-reconciliation
description: Compare a running application with its Paper design component by component, record exact layout and interaction differences, and implement and verify the mapped corrections without losing existing behavior.
---

# Reconcile Paper and the running UI

## Establish comparable states

1. Load Paper's `paper-mcp-instructions` guide, then use `get_basic_info` and
   `get_selection` to identify the intended file, page, artboards, and variants.
2. Open the real route in the browser. Wait for authentication and data to
   settle before judging the loaded layout. Record the deployment or local
   revision, viewport, and state. Compare like with like: recording and
   playback, loaded and skeleton, collapsed and expanded are distinct states.
3. Use browser screenshots for the visual evidence and accessibility snapshots
   for names, roles, reading order, and duplicated controls. Use browser computed
   styles or layout bounds for numerical differences.

## Map the design to the code

- Read Paper hierarchy with `get_tree_summary` before exporting. Use
  `get_computed_styles` for exact values and `get_jsx` on focused subtrees for
  structure and alignment. Disable node IDs in JSX intended for implementation.
  Use `get_fill_image` for assets and `get_font_family_info` before styling
  typography on the canvas. Never estimate values from screenshots.
- Record each component's design state, current browser evidence, exact
  dimensions/styles, code owner, and disposition: **match**, **change**,
  **intentional extension**, or **unspecified**. Include typography, wrapping,
  width ownership, alignment, spacing, borders, actions, overflow and focus.
- Resolve disagreements between artboards by naming the state or product
  decision that selects a variant. Treat artboard dimensions and device chrome
  as reference context unless they represent an actual application constraint.
- Map missing design states explicitly to existing app behavior, particularly
  empty, pending, stale, invalid, retry and cancelled. Keep product additions
  such as permission controls or recovery visible in the appropriate states.

## Apply and verify

- Reuse existing layout tokens, query owners and UI primitives. Translate the
  measured values to project conventions; don't paste a static artboard or
  introduce a second implementation of an existing interaction.
- When adding named typography or breakpoint utilities, check the installed
  CSS compiler and class merger together. Verify computed styles and existing
  breakpoint behavior: a valid-looking class can be discarded as a conflicting
  color, or a screen configuration can disable other responsive variants.
- Preserve draft, acknowledgement, playback and scroll ownership across tabs,
  disclosures and overlays. Keep focus restoration and a reduced-motion path.
  Animate meaningful transitions once; keep updates such as playback ticks or
  streamed tokens out of layout animations. Profile before broad memoization.
- Compare matching states in the built UI again at desktop, mobile and an
  intermediate width. Exercise keyboard navigation and behavior that moved;
  check wrapping, long or absent values, sticky boundaries, and accessible
  loading/error states. Report screenshots, interaction checks and hosted
  acceptance separately.

For the VoidNote transcript and profile research alignment, see the
[component mapping](component-mapping.md).
