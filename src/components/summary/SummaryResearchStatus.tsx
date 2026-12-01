"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { SummaryResearchStatus } from "@/contracts/analysis";
import {
  summaryResearchAdmissionPending,
  summaryResearchStatusQueryOptions,
} from "@/queries/summaries";

type Target = SummaryResearchStatus["targets"][number];

export function summaryResearchTargetLabel(
  status: Target["status"] | undefined,
  kind: Target["kind"],
) {
  if (status === "complete") return kind === "person" ? "Identity linked" : "Extraction complete";
  const labels = {
    pending: "Awaiting admission",
    admitted: "Research accepted",
    unresolved: "Identity unresolved",
    "no-checkable-claims": "No checkable claims",
    blocked: "Research blocked",
    obsolete: "Source changed",
    incomplete: "Extraction incomplete",
    historical: "Regeneration needed",
  };
  return status ? labels[status] : "Awaiting admission";
}

function TargetOutcome({ target, kind }: { target: Target | undefined; kind: Target["kind"] }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={target?.status === "blocked" ? "destructive" : "outline"}>
          {summaryResearchTargetLabel(target?.status, kind)}
        </Badge>
        {target?.runId && (
          <Link
            className="text-sm underline underline-offset-4"
            href={`/research/${encodeURIComponent(target.runId)}`}
          >
            Open research
          </Link>
        )}
      </div>
      {target?.reason && <p className="text-sm text-muted-foreground">{target.reason}</p>}
    </div>
  );
}

export function SummaryResearchStatusView({
  data,
  historical = false,
}: {
  data: SummaryResearchStatus;
  historical?: boolean;
}) {
  const manifest = data.manifest;
  if (!manifest) {
    return (
      <Alert>
        <AlertTitle>Research targets are not available for this saved version</AlertTitle>
        <AlertDescription>
          This summary predates automatic research extraction. Use Regenerate summary to identify
          mentioned people and checkable claims. Older summaries are not researched automatically.
        </AlertDescription>
      </Alert>
    );
  }
  const targets = new Map(data.targets.map((target) => [target.key, target]));
  // A source can become obsolete before admission materializes individual rows.
  // Keep acknowledged per-target outcomes; inherit the terminal coverage result
  // only for targets that were never admitted.
  const obsoleteCoverage = data.targets.find(
    (target) => target.kind === "coverage" && target.status === "obsolete",
  );
  const people = new Map(manifest.people.map((person) => [person.key, person]));
  const unresolved = manifest.people.filter((person) => !person.personId).length;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        People and checkable claims from this summary’s full transcript. Research accepted means a
        background investigation was saved, not that its claims have been verified.
      </p>
      {(historical || obsoleteCoverage) && (
        <Alert>
          <AlertTitle>Saved-version research</AlertTitle>
          <AlertDescription>
            These targets belong to an older or changed source. Their research is historical;
            regenerate the summary to extract targets from the current conversation.
          </AlertDescription>
        </Alert>
      )}
      {manifest.coverage === "incomplete" && (
        <Alert>
          <AlertTitle>Extraction is incomplete</AlertTitle>
          <AlertDescription>
            <p>Not every mentioned person or checkable claim has been captured.</p>
            <ul className="flex list-disc flex-col gap-1 pl-5">
              {manifest.gaps.map((gap, index) => (
                <li key={index}>{gap}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {unresolved > 0 && (
        <Alert>
          <AlertTitle>
            {unresolved} {unresolved === 1 ? "person needs" : "people need"} identity resolution
          </AlertTitle>
          <AlertDescription>
            These mentions are retained without a confirmed profile. See each claim below for its
            research status.
          </AlertDescription>
        </Alert>
      )}
      {summaryResearchAdmissionPending(data) && (
        <p role="status" className="text-sm text-muted-foreground">
          Waiting for research admission…
        </p>
      )}
      <div className="flex flex-col gap-3">
        <h4 className="text-sm font-medium">People ({manifest.people.length})</h4>
        {manifest.people.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No people were identified in this extraction.
          </p>
        ) : (
          <ul className="flex list-none flex-col gap-4 p-0">
            {manifest.people.map((person) => (
              <li key={person.key} className="flex flex-col gap-2">
                {person.personId ? (
                  <Link
                    className="text-sm font-medium underline underline-offset-4"
                    href={`/profiles/${encodeURIComponent(person.personId)}`}
                  >
                    {person.name}
                  </Link>
                ) : (
                  <p className="text-sm font-medium">{person.name}</p>
                )}
                <TargetOutcome
                  target={
                    targets.get(`person:${person.key}`) ??
                    obsoleteCoverage ??
                    (!person.personId
                      ? {
                          key: person.key,
                          kind: "person",
                          status: "unresolved",
                          targetKeys: [person.key],
                          personIds: [],
                          runId: null,
                          reason: null,
                        }
                      : undefined)
                  }
                  kind="person"
                />
              </li>
            ))}
          </ul>
        )}
      </div>
      <details open className="text-sm">
        <summary className="cursor-pointer font-medium">
          Checkable claims ({manifest.claims.length})
        </summary>
        <ul className="mt-3 flex list-none flex-col gap-4 p-0">
          {manifest.claims.map((claim) => {
            const subjects = [
              ...claim.personKeys.map((key) => people.get(key)?.name ?? "Unresolved person"),
              ...(claim.entitySubjects ?? []),
            ];
            const target = targets.get(`claim:${claim.key}`) ?? obsoleteCoverage;
            return (
              <li key={claim.key} className="flex flex-col gap-2">
                <p>{claim.statement}</p>
                {subjects.length > 0 && (
                  <p className="text-muted-foreground">About: {subjects.join(" · ")}</p>
                )}
                <details>
                  <summary className="cursor-pointer">Transcript evidence</summary>
                  {claim.citations.map((citation, index) => {
                    const speaker = claim.speakersByCitation?.[index];
                    return (
                      <figure key={`${citation.evidenceId}:${index}`} className="mt-2">
                        {speaker && <figcaption>Said by: {speaker.name}</figcaption>}
                        <blockquote>{citation.quote}</blockquote>
                      </figure>
                    );
                  })}
                </details>
                {!target && claim.needsClarification ? (
                  <p className="text-muted-foreground">
                    Needs clarification: {claim.needsClarification}
                  </p>
                ) : (
                  <TargetOutcome target={target} kind="claim" />
                )}
              </li>
            );
          })}
        </ul>
        {manifest.claims.length === 0 && (
          <p className="mt-3 text-muted-foreground">
            {manifest.coverage === "incomplete"
              ? "No claims were retained for research. See the extraction gaps above."
              : "No externally checkable claims were identified."}
          </p>
        )}
      </details>
    </div>
  );
}

export function SummaryResearchStatus({
  workspaceId,
  summaryId,
  historical,
}: {
  workspaceId: string;
  summaryId: string;
  historical: boolean;
}) {
  const query = useQuery(summaryResearchStatusQueryOptions(workspaceId, summaryId));
  return (
    <section aria-label="Mentioned people and research" className="flex flex-col gap-4">
      <h3 className="text-label font-medium">People and research</h3>
      {query.isPending ? (
        <Skeleton className="h-24 w-full" role="status" aria-label="Loading research status" />
      ) : query.isError ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>Research status could not be loaded. {query.error.message}</span>
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              Retry research status
            </Button>
          </AlertDescription>
        </Alert>
      ) : (
        <SummaryResearchStatusView data={query.data} historical={historical} />
      )}
    </section>
  );
}
