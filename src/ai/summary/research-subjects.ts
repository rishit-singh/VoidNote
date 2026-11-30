import { z } from "zod";

import type { Citation } from "../../contracts/analysis";
import {
  type SummaryResearchTargets,
  summaryResearchTargetsV1Schema,
} from "../../contracts/analysis/research-targets";
import type { SummaryContext } from "../context";
import { containsDisplayName, uniquelyNamesProfile } from "./draft";

const person = summaryResearchTargetsV1Schema.shape.people.element.shape;
const claim = summaryResearchTargetsV1Schema.shape.claims.element.shape;
const excerptId = z.number().int().positive();
const support = z.array(excerptId).min(1).max(10);
const label = z.string().trim().min(1).max(200);
const personEntry = z.union([
  z.strictObject({ key: person.key, self: excerptId }),
  z.strictObject({ key: person.key, name: label, personId: z.string().nullable(), support }),
]);
const claimEntry = z.strictObject({
  key: claim.key,
  statement: claim.statement,
  support,
  needsClarification: z.string().trim().min(1).max(500).optional(),
  subjects: z
    .array(
      z.union([
        z.strictObject({ person: person.key, self: excerptId.optional() }),
        z.strictObject({ entity: label }),
      ]),
    )
    .max(20),
});

/** Only the v12 writer uses explicit subjects. All row costs include expanded citations. */
export function collectSubjectRows({
  context,
  projection,
  people,
  claims,
  duplicates,
  reasons,
  fits,
  result,
}: {
  context: SummaryContext;
  projection: { citations: Map<number, Citation>; profileIds: Map<string, string> };
  people: unknown[];
  claims: unknown[];
  duplicates: Set<string>;
  reasons: Set<string>;
  fits: (row: unknown) => boolean;
  result: SummaryResearchTargets;
}) {
  const passages = new Map(context.passages.map((entry) => [entry.evidenceId, entry]));
  const profiles = new Map(context.people.map((entry) => [entry.personId, entry]));
  const resolved = new Map<
    string,
    {
      personId: string | null;
      /** Third-party identity requires a cited mention; self uses cited speaker assignments. */
      mentionExcerpts: number[] | null;
    }
  >();

  function citationsFor(ids: number[]) {
    const citations: Citation[] = [];
    for (const id of ids) {
      const citation = projection.citations.get(id);
      if (!citation) {
        return null;
      }

      citations.push(citation);
    }

    return citations;
  }

  function assignedSpeaker(citation: Citation) {
    const assignment = passages.get(citation.evidenceId)?.assignment;

    if (assignment?.kind !== "person") {
      return null;
    }

    // Core validation guarantees the assigned profile is in this exact snapshot.
    const profile = profiles.get(assignment.personId)!;

    return { personId: profile.personId, name: profile.displayName };
  }

  for (const input of people) {
    const parsed = personEntry.safeParse(input);
    if (!parsed.success) {
      reasons.add("Person entries with an invalid format were omitted.");
      continue;
    }

    const row = parsed.data;
    if (duplicates.has(row.key)) {
      continue;
    }

    const ids = "self" in row ? [row.self] : row.support;
    const citations = citationsFor(ids);
    if (!citations) {
      reasons.add("People referencing missing excerpts were omitted.");
      continue;
    }

    let personId: string | null = null;
    let name: string;
    let witnesses = ids;
    if ("self" in row) {
      const speaker = assignedSpeaker(citations[0]!);
      personId = speaker?.personId ?? null;
      name = speaker?.name || "Unidentified speaker";
    } else {
      name = row.name;
      const suggested = projection.profileIds.get(row.personId ?? "");
      if (suggested && uniquelyNamesProfile(context, name, suggested)) {
        witnesses = ids.filter((_, index) => {
          const citation = citations[index]!;

          return containsDisplayName(passages.get(citation.evidenceId)!.text, name, citation.quote);
        });
        if (witnesses.length) {
          personId = suggested;
        }
      }
    }

    const entry = { key: row.key, name, personId, citations };
    if (fits(entry)) {
      resolved.set(row.key, { personId, mentionExcerpts: "self" in row ? null : witnesses });
      result.people.push(entry);
    }
  }

  for (const input of claims) {
    const parsed = claimEntry.safeParse(input);
    if (!parsed.success || parsed.data.statement.trim().length < 3) {
      reasons.add("Claims with malformed statements, subjects or references were omitted.");
      continue;
    }

    const row = parsed.data;
    if (duplicates.has(row.key)) {
      continue;
    }

    const citations = citationsFor(row.support);
    if (!citations) {
      reasons.add("Claims referencing missing excerpts were omitted.");
      continue;
    }

    const personKeys = new Set<string>();
    const entitySubjects = new Set<string>();
    const speakersByCitation = citations.map(assignedSpeaker);
    const speakerIds = new Set(speakersByCitation.flatMap((speaker) => speaker?.personId ?? []));
    let needsClarification = row.needsClarification;
    for (const subject of row.subjects) {
      if ("entity" in subject) {
        entitySubjects.add(subject.entity);
        continue;
      }

      personKeys.add(subject.person);
      const identity = resolved.get(subject.person);
      if (!identity?.personId) {
        needsClarification ??= "A required person could not be identified from the cited excerpts.";
        continue;
      }

      if (identity.mentionExcerpts === null) {
        const supported =
          subject.self === undefined
            ? speakersByCitation.every((speaker) => speaker?.personId === identity.personId)
            : speakersByCitation[row.support.indexOf(subject.self)]?.personId === identity.personId;
        if (!supported) {
          needsClarification ??=
            "The personal assertion needs a cited excerpt assigned to that speaker.";
        }
      } else if (
        subject.self !== undefined ||
        !identity.mentionExcerpts.some((id) => row.support.includes(id))
      ) {
        needsClarification ??= "A required person is not identified by a cited mention.";
      }
    }

    if (!row.subjects.length) {
      needsClarification ??= "The claim has no identified research subject.";
    }

    const entry = {
      key: row.key,
      statement: row.statement,
      citations,
      personKeys: [...personKeys],
      speakerIds: [...speakerIds],
      speakersByCitation,
      entitySubjects: [...entitySubjects],
      ...(needsClarification && { needsClarification }),
    };
    if (fits(entry)) {
      result.claims.push(entry);
    }
  }
}
