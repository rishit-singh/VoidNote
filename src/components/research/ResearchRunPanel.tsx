"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  ResearchRunDetail,
  ResearchRunListItem,
  ResearchRunStatus,
} from "@/contracts/research/runs";
import { asApiError } from "@/lib/api-error";
import {
  cancelResearchRun,
  isResearchRunActive,
  researchRunListQueryOptions,
  researchRunQueryOptions,
  researchRunStatusQueryOptions,
} from "@/queries/research-runs";
import { useNoteStore } from "@/stores/use-note-store";

const statusLabels: Record<ResearchRunStatus, string> = {
  queued: "Queued",
  running: "Researching",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Stopped",
};

const stageLabels: Record<ResearchRunDetail["stage"], string> = {
  queued: "Waiting to start",
  planning: "Planning research",
  retrieving: "Gathering sources",
  analyzing: "Reviewing evidence",
  synthesizing: "Preparing findings",
  publishing: "Saving report",
  finished: "Research finished",
};

const outcomeLabels = {
  supported: "Finding supported by evidence",
  conflicting: "Conflicting evidence",
  "insufficient-evidence": "Insufficient evidence",
  failed: "Could not verify",
} as const;

const qualityLabels = {
  answered: "Answered",
  partial: "Partial",
  conflicting: "Conflicting",
  "insufficient-evidence": "Insufficient evidence",
} as const;

function safeCitationHref(rawUrl: string) {
  try {
    const url = new URL(rawUrl);

    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export function RunStatus({
  run,
}: {
  run: Pick<ResearchRunListItem, "status" | "stage" | "quality">;
}) {
  const quality = run.quality;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant={run.status === "failed" ? "destructive" : "secondary"}>
        {statusLabels[run.status]}
      </Badge>
      {run.status === "completed" && quality && (
        <Badge variant="outline" aria-label={`Result quality: ${qualityLabels[quality]}`}>
          {qualityLabels[quality]}
        </Badge>
      )}
      {isResearchRunActive(run.status) && (
        <span className="text-sm text-muted-foreground" role="status" aria-live="polite">
          {stageLabels[run.stage]}
        </span>
      )}
    </div>
  );
}

export function RunFinding({
  finding,
  collapseSources = false,
}: {
  finding: ResearchRunDetail["findings"][number];
  collapseSources?: boolean;
}) {
  return (
    <article className="flex min-w-0 flex-col gap-2 border-b border-vn-stroke pb-5">
      <h3 className="break-words text-[12px] font-normal leading-[19px] text-vn-muted">
        {finding.question}
      </h3>
      <div className="flex flex-col gap-1">
        {finding.statement && (
          <p className="m-0 break-words text-[21px] font-medium leading-[30px] tracking-[-0.02em] [@media(max-width:760px)]:text-[17px] [@media(max-width:760px)]:leading-[26px]">
            {finding.statement}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">
            {finding.outcome === "supported" &&
            (!finding.statement?.trim() || !finding.citations.length)
              ? "Evidence incomplete"
              : outcomeLabels[finding.outcome]}
          </Badge>
          {finding.classification && (
            <Badge variant="secondary">
              {finding.classification === "deduction" ? "Deduction" : "Direct evidence"}
            </Badge>
          )}
        </div>
      </div>
      {finding.explanation && (
        <p className="text-sm leading-6 text-muted-foreground">{finding.explanation}</p>
      )}
      {!!finding.citations.length && (
        <details open={!collapseSources}>
          <summary className="flex min-h-11 cursor-pointer list-none items-center text-[12px] leading-4 text-vn-secondary before:mr-2 before:content-['›'] [&::-webkit-details-marker]:hidden">
            Sources ({finding.citations.length})
          </summary>
          <ul className="m-0 flex list-none flex-col gap-4 p-0">
            {finding.citations.map((citation, index) => (
              <li
                key={`${citation.sourceId}:${citation.startOffset}:${index}`}
                className="flex min-w-0 flex-col gap-2 border-l-2 border-vn-stroke-strong px-4 py-1 text-sm"
              >
                {safeCitationHref(citation.url) ? (
                  <a
                    href={safeCitationHref(citation.url)!}
                    target="_blank"
                    rel="noreferrer"
                    className="w-fit break-all text-[12px] leading-4 text-primary underline-offset-4 hover:underline"
                  >
                    {citation.url}
                  </a>
                ) : (
                  <span className="break-all text-[12px] leading-4 text-muted-foreground">
                    {citation.url}
                  </span>
                )}
                <blockquote className="m-0 break-words text-muted-foreground">
                  “{citation.excerpt}”
                </blockquote>
                <time dateTime={citation.retrievedAt} className="text-xs text-muted-foreground">
                  Retrieved {citation.retrievedAt.slice(0, 10)}
                </time>
              </li>
            ))}
          </ul>
        </details>
      )}
    </article>
  );
}

export function ResearchRunPanel({ workspaceId, runId }: { workspaceId: string; runId: string }) {
  const userId = useNoteStore((state) => state.session?.user.id);
  const currentWorkspaceId = useNoteStore((state) => state.session?.workspace.id);
  const epoch = useNoteStore((state) => state.epoch);

  if (!userId || currentWorkspaceId !== workspaceId) return null;

  return (
    <ScopedResearchRunPanel
      key={`${userId}:${workspaceId}:${epoch}:${runId}`}
      workspaceId={workspaceId}
      runId={runId}
    />
  );
}

export function WorkspaceResearchRunPage({ runId }: { runId: string }) {
  const workspaceId = useNoteStore((state) => state.session?.workspace.id);

  if (!workspaceId) return null;

  return <ResearchRunPanel workspaceId={workspaceId} runId={runId} />;
}

function ScopedResearchRunPanel({ workspaceId, runId }: { workspaceId: string; runId: string }) {
  const query = useQuery(researchRunQueryOptions(workspaceId, runId));
  const status = useQuery(researchRunStatusQueryOptions(workspaceId, runId, query.data));
  const cancel = useMutation({
    mutationFn: () => cancelResearchRun(workspaceId, runId),
  });
  const run = query.data;
  const findings = run?.report?.findings ?? run?.findings ?? [];
  const gaps = run?.report?.gaps ?? run?.gaps ?? [];
  const readError = query.error ?? status.error;
  const retry = () => {
    void query.refetch();
    void status.refetch();
  };

  if (query.isPending && !run) {
    return (
      <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-8 sm:px-6">
        <Skeleton className="h-10 w-2/3" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-48 w-full" />
      </main>
    );
  }

  if (!run) {
    return (
      <main className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-8 sm:px-6">
        <Alert variant="destructive">
          <AlertTitle>Research could not be loaded</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>{asApiError(readError).message}</span>
            <Button variant="outline" size="sm" onClick={retry}>
              Retry loading
            </Button>
          </AlertDescription>
        </Alert>
      </main>
    );
  }

  const current =
    status.data && Date.parse(status.data.updatedAt) > Date.parse(run.updatedAt)
      ? status.data
      : run;
  const date = new Date(current.updatedAt);

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-8 sm:px-6">
      <header className="flex flex-col gap-3">
        <Link
          href={run.noteId ? `/notes/${run.noteId}` : "/"}
          className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {run.noteId ? "Back to note" : "Back to workspace"}
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-2">
            <h1 className="text-2xl font-semibold tracking-tight">Research</h1>
            <p className="text-base leading-7">{run.question}</p>
            <p className="text-sm text-muted-foreground">
              Updated{" "}
              <time dateTime={current.updatedAt}>
                {Number.isNaN(date.getTime()) ? current.updatedAt : date.toLocaleString()}
              </time>
            </p>
          </div>
          {isResearchRunActive(current.status) && (
            <Button
              variant="outline"
              size="sm"
              disabled={cancel.isPending}
              onClick={() => cancel.mutate()}
            >
              {cancel.isPending ? "Stopping…" : "Stop research"}
            </Button>
          )}
        </div>
        <RunStatus run={current} />
      </header>

      {readError && (
        <Alert>
          <AlertTitle>Showing the last saved research</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>Refresh failed: {asApiError(readError).message}</span>
            <Button variant="outline" size="sm" onClick={retry}>
              Retry loading
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {current.updatedAt !== run.updatedAt && !readError && (
        <p role="status" className="text-sm text-muted-foreground">
          Loading the latest saved research…
        </p>
      )}
      {cancel.error && (
        <Alert variant="destructive">
          <AlertTitle>Stop was not confirmed</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>{asApiError(cancel.error).message}</span>
            <Button variant="outline" size="sm" onClick={() => cancel.mutate()}>
              Try stopping again
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {run.report && (
        <Card>
          <CardHeader>
            <CardTitle>Answer</CardTitle>
            <CardDescription>Research report</CardDescription>
          </CardHeader>
          <CardContent>
            <p className="whitespace-pre-wrap break-words text-sm leading-7">{run.report.answer}</p>
          </CardContent>
        </Card>
      )}

      {!!findings.length && (
        <section aria-labelledby="research-findings-heading" className="flex flex-col gap-4">
          <h2 id="research-findings-heading" className="text-lg font-semibold">
            Findings
          </h2>
          <div className="flex flex-col gap-5">
            {findings.map((finding, index) => (
              <div key={finding.id} className="flex flex-col gap-5">
                {index > 0 && <Separator />}
                <RunFinding finding={finding} />
              </div>
            ))}
          </div>
        </section>
      )}

      {!!gaps.length && (
        <section aria-labelledby="research-gaps-heading" className="flex flex-col gap-3">
          <h2 id="research-gaps-heading" className="text-lg font-semibold">
            Still unknown
          </h2>
          <ul className="flex list-disc flex-col gap-2 pl-5 text-sm leading-6 text-muted-foreground">
            {gaps.map((gap, index) => (
              <li key={`${gap}:${index}`}>{gap}</li>
            ))}
          </ul>
        </section>
      )}

      {current.error && (
        <Alert variant="destructive">
          <AlertTitle>Research stopped before completion</AlertTitle>
          <AlertDescription>{current.error}</AlertDescription>
        </Alert>
      )}
      {!run.report && !findings.length && isResearchRunActive(current.status) && (
        <p className="text-sm text-muted-foreground">
          Your report will appear here when research is saved.
        </p>
      )}
      {!run.report &&
        !findings.length &&
        !isResearchRunActive(current.status) &&
        current.updatedAt === run.updatedAt &&
        !current.error && (
          <p className="text-sm text-muted-foreground">No validated findings were saved.</p>
        )}
    </main>
  );
}

export function ResearchRunTasks({
  workspaceId,
  threadId,
}: {
  workspaceId: string;
  threadId: string;
}) {
  const query = useQuery(
    researchRunListQueryOptions(workspaceId, {
      threadId,
      status: "all",
      limit: 6,
    }),
  );
  const runs = query.data ?? [];

  if (!runs.length && !query.error) return null;

  return (
    <section aria-label="Research tasks" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-xs font-medium text-muted-foreground">Research tasks</h3>
        {query.isFetching && (
          <span className="text-xs text-muted-foreground" role="status">
            Refreshing
          </span>
        )}
      </div>
      {query.error && (
        <Alert variant={runs.length ? "default" : "destructive"}>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>
              {runs.length
                ? "Some saved tasks may be out of date."
                : "Research tasks could not load."}
            </span>
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              Retry tasks
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <ul className="flex list-none flex-col gap-2 p-0">
        {runs.map((run) => (
          <li key={run.id}>
            <Link
              href={`/research/${run.id}`}
              className="flex min-w-0 items-start justify-between gap-3 rounded-md border px-3 py-2.5 hover:bg-muted/50"
            >
              <span className="flex min-w-0 flex-col gap-1">
                <span className="line-clamp-2 text-sm font-medium">{run.question}</span>
              </span>
              <Badge
                variant={run.status === "failed" ? "destructive" : "secondary"}
                className="shrink-0"
              >
                {statusLabels[run.status]}
              </Badge>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
