import type { Citation } from "../../contracts/analysis";
import {
  summaryResearchLimits,
  type SummaryResearchTargets,
  summaryResearchTargetsV1Schema,
} from "../../contracts/analysis/research-targets";
import type { SummaryContext } from "../context";
import { containsDisplayName, uniquelyNamesProfile } from "./draft";
import { collectSubjectRows } from "./research-subjects";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The caller has checked the whole answer's byte bound and validated the core snapshot. */
export function collectSummaryResearchTargets(
  input: unknown,
  context: SummaryContext,
  projection?: {
    citations: Map<number, Citation>;
    profileIds: Map<string, string>;
    maxBytes: number;
    version: SummaryResearchTargets["version"];
  },
): SummaryResearchTargets {
  const result: SummaryResearchTargets = {
    version: projection?.version ?? "summary-research-v1",
    coverage: "incomplete",
    gaps: [],
    people: [],
    claims: [],
  };
  if (!isRecord(input) || input.version !== result.version) {
    result.gaps.push("The research inventory was missing or did not have a supported format.");

    return result;
  }

  const fields = summaryResearchTargetsV1Schema.shape;
  const reasons = new Set<string>();
  const capacityGap = "Some research inventory details exceeded the publication byte limit.";
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
  // Reserve a truthful incomplete envelope, then charge each accepted row/gap
  // including its possible array separator. Oversized rows don't block siblings.
  let remaining = projection
    ? projection.maxBytes - bytes({ ...result, gaps: [capacityGap] })
    : Infinity;

  function fits(value: unknown) {
    if (!projection) {
      return true;
    }

    const cost = bytes(value) + 1;
    if (cost > remaining) {
      reasons.add(capacityGap);

      return false;
    }

    remaining -= cost;

    return true;
  }

  function resolveRow(value: unknown): unknown {
    if (!projection || !isRecord(value)) {
      return value;
    }

    const { support, ...row } = value;
    if ("citations" in row || !Array.isArray(support) || support.length > 10) {
      return null;
    }

    // Keep invalid handles invalid; never drop a witness or repair its quote.
    row.citations = support.map((id: unknown) =>
      typeof id === "number" ? projection.citations.get(id) : undefined,
    );
    if (typeof row.personId === "string") {
      row.personId = projection.profileIds.get(row.personId);
    }

    return row;
  }

  const gaps = fields.gaps.safeParse(input.gaps);
  if (
    !gaps.success ||
    !fields.coverage.safeParse(input.coverage).success ||
    (input.coverage === "incomplete" && !gaps.data?.some((gap) => gap.trim()))
  ) {
    reasons.add("The research inventory did not provide valid coverage details.");
  }

  // Count keys from *all* rows first, including malformed and overflow rows.
  // Keeping the first copy of an ambiguous key could attach claims to the wrong person.
  const keys = new Set<string>();
  const duplicates = new Set<string>();

  function rows(list: unknown, field: "people" | "claims"): unknown[] {
    if (!Array.isArray(list)) {
      reasons.add(`The research ${field} list was missing or malformed.`);

      return [];
    }

    for (const entry of list as unknown[]) {
      if (isRecord(entry) && typeof entry.key === "string") {
        if (keys.has(entry.key)) {
          duplicates.add(entry.key);
        }

        keys.add(entry.key);
      }
    }

    if (list.length > summaryResearchLimits[field]) {
      reasons.add(`The research ${field} list exceeded its size limit.`);
    }

    return list.slice(0, summaryResearchLimits[field]) as unknown[];
  }

  const people = rows(input.people, "people");
  const claims = rows(input.claims, "claims");
  if (duplicates.size) {
    reasons.add("Targets with duplicate keys were omitted.");
  }

  if (projection?.version === "summary-research-v2") {
    collectSubjectRows({ context, projection, people, claims, duplicates, reasons, fits, result });
  } else {
    const passages = new Map(context.passages.map((passage) => [passage.evidenceId, passage.text]));

    function hasExactEvidence(citations: Citation[]): boolean {
      return citations.every(
        (citation) =>
          !!citation.quote.trim() && passages.get(citation.evidenceId)?.includes(citation.quote),
      );
    }

    const namesByKey = new Map<string, string>();
    const knownNames = new Set(context.people.map((profile) => profile.displayName));
    for (const entry of people) {
      const row = resolveRow(entry);
      // Validate the mention independently of the proposed link. Even a malformed
      // ID must not erase an otherwise well-supported mention or turn it into a fact.
      const parsed = fields.people.element.safeParse(
        isRecord(row) ? { ...row, personId: null } : row,
      );
      if (!parsed.success) {
        reasons.add("Person entries with an invalid format were omitted.");
        continue;
      }

      const person = parsed.data;
      if (duplicates.has(person.key)) {
        continue;
      }

      if (
        !hasExactEvidence(person.citations) ||
        !person.citations.some((citation) =>
          containsDisplayName(passages.get(citation.evidenceId)!, person.name, citation.quote),
        )
      ) {
        reasons.add("People without an exact cited name in the snapshot were omitted.");
        continue;
      }

      if (isRecord(row) && row.personId !== null) {
        if (
          typeof row.personId === "string" &&
          uniquelyNamesProfile(context, person.name, row.personId)
        ) {
          person.personId = row.personId;
        } else {
          reasons.add(
            "Unsupported profile links were removed; claims involving those people remain unresolved.",
          );
        }
      }

      knownNames.add(person.name);
      if (!fits(person)) {
        continue;
      }

      namesByKey.set(person.key, person.name);
      result.people.push(person);
    }

    // This is a veto for explicit identity conflicts, not a pronoun resolver or
    // an entailment check. A statement or quotation with no known literal name
    // supplies no contrary identity. Where either explicitly names people, its
    // names must match the declared subjects before we admit paid work.
    function namesAgree(subjects: Set<string>, mentions: (name: string) => boolean) {
      let count = 0;
      for (const name of knownNames) {
        if (mentions(name)) {
          if (!subjects.has(name)) {
            return false;
          }

          count++;
        }
      }

      return count === 0 || count === subjects.size;
    }

    for (const entry of claims) {
      const row = resolveRow(entry);
      const parsed = fields.claims.element.safeParse(row);
      if (!parsed.success || parsed.data.statement.trim().length < 3) {
        reasons.add("Claims with an invalid format or empty statement were omitted.");
        continue;
      }

      const claim = parsed.data;
      if (duplicates.has(claim.key)) {
        continue;
      }

      if (!hasExactEvidence(claim.citations)) {
        reasons.add("Claims without exact snapshot quotations were omitted.");
        continue;
      }

      if (
        new Set(claim.personKeys).size !== claim.personKeys.length ||
        claim.personKeys.some((key) => !namesByKey.has(key))
      ) {
        reasons.add("Claims with missing or ambiguous subject references were omitted.");
        continue;
      }

      const subjectNames = new Set(claim.personKeys.map((key) => namesByKey.get(key)!));
      if (
        !namesAgree(subjectNames, (name) => containsDisplayName(claim.statement, name)) ||
        !namesAgree(subjectNames, (name) =>
          claim.citations.some((citation) =>
            containsDisplayName(passages.get(citation.evidenceId)!, name, citation.quote),
          ),
        )
      ) {
        reasons.add(
          "Claims whose explicitly named people did not match their subject list were omitted.",
        );
        continue;
      }

      // Never remove a subject from this list: [] requests independent research.
      if (fits(claim)) {
        result.claims.push(claim);
      }
    }
  }

  // Generated reasons take priority so a full model-supplied gap list cannot
  // hide the fact that publication quarantined some targets.
  result.gaps = [...new Set([...reasons, ...(gaps.data ?? []).filter((gap) => gap.trim())])].slice(
    0,
    summaryResearchLimits.gaps,
  );
  if (projection) {
    result.gaps = result.gaps.filter(
      (gap) => !(gap === capacityGap && reasons.has(gap)) && fits(gap),
    );
    if (reasons.has(capacityGap)) {
      result.gaps = [capacityGap, ...result.gaps].slice(0, summaryResearchLimits.gaps);
    }
  }

  result.coverage =
    input.coverage === "complete" && !result.gaps.length ? "complete" : "incomplete";

  return result;
}
