import type { Citation } from "../../contracts/analysis";
import type { SummaryContext } from "../context";

// Part of the v11 pin. Split at sentence/clause breaks first, then at a word
// boundary for long runs. Never normalize case or reconstruct quoted text.
const excerptLength = 320;

// Mark cut positions strictly inside a literal name. Difference counts keep
// repeated and overlapping matches linear in their count, not their lengths.
function nameBoundaries(text: string, names: string[]) {
  const inside = new Int32Array(text.length + 1);
  let longest = 0;
  for (const name of names) {
    for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
      inside[at + 1]!++;
      inside[at + name.length]!--;
      longest = Math.max(longest, name.length);
    }
  }

  for (let i = 1; i < inside.length; i++) {
    inside[i]! += inside[i - 1]!;
  }

  return { inside, longest };
}

function* exactExcerpts(text: string, names: string[]) {
  const { inside, longest } = nameBoundaries(text, names);

  function splitsCodePoint(at: number) {
    return /[\uD800-\uDBFF]/u.test(text[at - 1] ?? "") && /[\uDC00-\uDFFF]/u.test(text[at] ?? "");
  }

  function safeCut(at: number) {
    return !inside[at] && !splitsCodePoint(at);
  }

  function* bounded(start: number, limit: number) {
    while (start < limit) {
      let end = Math.min(start + excerptLength, limit);
      let next = end;
      if (end < limit) {
        // Prefer a safe word boundary, then any safe code-point boundary.
        let cut = end;
        while (cut > start && !(safeCut(cut) && /\s/u.test(text[cut]!))) {
          cut--;
        }

        if (cut === start) {
          cut = end;
          while (cut > start && !safeCut(cut)) {
            cut--;
          }
        }

        if (cut > start) {
          end = next = cut;
        } else {
          // A chain of overlapping literal names can span more than 320 units.
          // Only here overlap adjacent excerpts so every crossing name appears
          // intact in the next one. Pinned names are at most 200 UTF-16 units.
          if (splitsCodePoint(end)) {
            end--;
          }

          next = end - longest + 1;
          if (splitsCodePoint(next)) {
            next--;
          }
        }
      }

      let left = start;
      let right = end;
      while (left < right && /\s/u.test(text[left]!) && !inside[left + 1]) {
        left++;
      }

      while (right > left && /\s/u.test(text[right - 1]!) && !inside[right - 1]) {
        right--;
      }

      if (left < right) {
        yield text.slice(left, right);
      }

      start = next;
    }
  }

  let start = 0;
  // Punctuation-only fragments need no separate sentence handles.
  if (/[\p{L}\p{N}\p{S}]/u.test(text)) {
    for (const match of text.matchAll(/(?<=[.!?;。！？；])\s+|[\r\n]+/gu)) {
      const end = match.index;
      const next = end + match[0].length;
      if (inside[end] || inside[next]) {
        continue;
      }

      yield* bounded(start, end);
      start = next;
    }
  }

  yield* bounded(start, text.length);
}

/** Both renderer and publisher use the ordered, checksum-pinned snapshot. */
export function projectSummaryEvidence(context: SummaryContext) {
  const speakers: Record<string, { name: string; ambiguous?: true; description?: string }> = {};
  const profileIds = new Map<string, string>();
  const profileRefs = new Map<string, string>();
  for (const [index, person] of context.people.entries()) {
    const ref = `p${index + 1}`;
    speakers[ref] = {
      name: person.displayName,
      ...(person.mentionAmbiguous && { ambiguous: true }),
      ...(person.authoredDescription && { description: person.authoredDescription }),
    };
    profileRefs.set(person.personId, ref);
    profileIds.set(ref, person.personId);
  }

  const excerpts: [number, string | null, string][] = [];
  const names = [...new Set(context.people.map((person) => person.displayName))].filter(
    (name) => name.trim() && name.length > 1,
  );
  const citations = new Map<number, Citation>();
  const tracks = new Map<string, string>();
  for (const passage of context.passages) {
    let speaker: string | null = null;
    if (passage.assignment.kind === "person") {
      speaker = profileRefs.get(passage.assignment.personId)!;
    } else if (passage.assignment.kind === "unassigned") {
      speaker = tracks.get(passage.providerTrackId) ?? `s${tracks.size + 1}`;
      if (!tracks.has(passage.providerTrackId)) {
        tracks.set(passage.providerTrackId, speaker);
        speakers[speaker] = { name: `Speaker ${tracks.size}` };
      }
    }

    if (!passage.text.trim()) {
      // Preserve empty passages in the ordered view; they cannot witness a claim.
      excerpts.push([excerpts.length + 1, speaker, ""]);
    }

    for (const quote of exactExcerpts(passage.text, names)) {
      const id = excerpts.length + 1;
      excerpts.push([id, speaker, quote]);
      citations.set(id, { evidenceId: passage.evidenceId, quote });
    }
  }

  return { view: { title: context.title, speakers, excerpts }, citations, profileIds };
}
