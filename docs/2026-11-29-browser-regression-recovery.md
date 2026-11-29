# Browser regression recovery

The parallel CI dispatch at `082f6d3` reproduced 35 browser failures. Investigation
found stale region names and scroll targets alongside genuine responsive issues.

## Corrections

- Tests target the current Transcript, Note content, Notes list and Profile pane
  regions. My profile's scroll wrapper now has an accessible region name.
- Profile Back links, including loading/error fallbacks, follow the documented
  760px route-navigation breakpoint and have explicit accessible names.
- Short-height note headers place Back beside the title. Tabs and spacing compact
  without forcing the editor beyond its available height; Note content remains
  the scroll owner. The Transcript heading scrolls normally on short screens,
  and reduced padding keeps pagination reachable.
- Mobile Activity occupies reserved space beside navigation rather than floating
  over recorder controls. The previous position intercepted Pause recording.
  Navigation slots fit 320px screens; desktop recovery banners also reserve room
  for Activity so Retry recovery remains clickable.
- Profile geometry baselines wait for the existing entry animation. Wheel checks
  require an actual offset increase, and landscape checks require at least 48px
  of visible transcript plus contained tabs, recorder and navigation.

## Verification

The production Worker was rebuilt locally. Focused upload/processing/recording
and navigation coverage passed 59 tests; the final rebuilt workspace-layout,
navigation and Activity batch passed 60 tests. Scoped lint, browser TypeScript
checks and diff checks passed.

The complete local suite then reported 229 passed, one skipped and one failure:
Activity intercepted desktop Retry recovery. All original 35 failures passed.
After fixing that overlap, 60 focused navigation/workspace/Activity checks passed;
two newly added 320px cases reached profile editing but exposed an inapplicable
300px field-width assertion. That assertion now scales to the available viewport;
both cases passed on the focused Chromium/WebKit rerun. The final full suite has
not been repeated.

These browser checks use mocked transport with the real built Worker preview.
They do not establish hosted authentication, provider execution or deployment
acceptance. No deployment is part of this correction.
