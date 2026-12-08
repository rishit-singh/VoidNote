"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { ResearchStatus } from "@/contracts/research";
import { requestResearchRunSchema } from "@/contracts/research/runs";
import { asApiError } from "@/lib/api-error";
import {
  isResearchActive,
  legacyResearchAvailabilityQueryOptions,
  researchAvailabilityQueryOptions,
  researchContactQueryOptions,
  researchListQueryOptions,
  runResearchCommand,
} from "@/queries/research";
import {
  pendingResearch,
  type PendingResearchCommand,
  type ResearchOperation,
  type ResearchRecoveryScope,
} from "@/stores/pending-research";
import { useNoteStore } from "@/stores/use-note-store";

import { ResearchFindings } from "./findings";
import { RunFinding, RunStatus } from "./ResearchRunPanel";

const statusLabels: Record<ResearchStatus, string> = {
  queued: "Queued",
  running: "Researching",
  "needs-input": "Needs more detail",
  partial: "Partial results",
  completed: "Complete",
  failed: "Failed",
  cancelled: "Stopped",
};
type Props = {
  workspaceId: string;
  personId: string;
  profileRevision: number;
  displayName: string;
};

export function ContactResearchPanel(props: Props) {
  const userId = useNoteStore((state) => state.session?.user.id);
  const workspaceId = useNoteStore((state) => state.session?.workspace.id);
  const epoch = useNoteStore((state) => state.epoch);
  if (!userId || workspaceId !== props.workspaceId) return null;
  return (
    <ScopedResearchPanel
      key={`${userId}:${workspaceId}:${epoch}:${props.personId}`}
      {...props}
      userId={userId}
    />
  );
}

function ScopedResearchPanel({
  userId,
  workspaceId,
  personId,
  profileRevision,
  displayName,
}: Props & { userId: string }) {
  const scope = useMemo<ResearchRecoveryScope>(
    () => ({ userId, workspaceId, personId }),
    [userId, workspaceId, personId],
  );
  const recovery = useMemo(() => pendingResearch(scope), [scope]);
  const local = useSyncExternalStore(
    recovery.subscribe,
    recovery.snapshot,
    recovery.serverSnapshot,
  );
  const availability = useQuery(researchAvailabilityQueryOptions(workspaceId));
  const contact = useQuery(researchContactQueryOptions(workspaceId, personId));
  const history = useQuery(
    researchListQueryOptions(workspaceId, personId, local.saved?.acceptedRunId),
  );
  const legacyAvailability = useQuery({
    ...legacyResearchAvailabilityQueryOptions(workspaceId),
    enabled: history.data?.some((entry) => entry.kind === "batch") ?? false,
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const fieldId = useId();
  const pending = local.saved?.pending;
  const draft = local.saved?.draft;
  const runs = (history.data ?? []).flatMap((entry) => (entry.kind === "run" ? [entry.run] : []));
  const batches = (history.data ?? [])
    .flatMap((entry) =>
      entry.kind === "batch"
        ? [
            {
              id: entry.batchId,
              createdAt: entry.createdAt,
              items: [entry.item],
              status: entry.item.status,
              canCancel: entry.canCancel,
            },
          ]
        : [],
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const latestUsefulBatch = batches.find((entry) =>
    entry.items.some(
      (entryItem) =>
        entryItem.personId === personId &&
        entryItem.findings.length > 0 &&
        (entryItem.status === "completed" || entryItem.status === "partial"),
    ),
  );
  const batch = batches.find((entry) => entry.id === selectedId) ?? latestUsefulBatch ?? batches[0];
  const item = batch?.items.find((entry) => entry.personId === personId);
  const latestRun = runs[0];
  const latestRunWithFindings = runs.find(
    (run) => run.status === "completed" && (run.report?.findings ?? run.findings).length > 0,
  );
  const batchFindingsLead =
    !selectedId &&
    latestUsefulBatch &&
    (!latestRunWithFindings ||
      Date.parse(latestUsefulBatch.createdAt) > Date.parse(latestRunWithFindings.updatedAt));
  const orderedRuns = [...runs].sort((left, right) => {
    const rank = (runId: string) => {
      if (batchFindingsLead) return runId === latestRun?.id ? 0 : 1;
      if (runId === latestRunWithFindings?.id) return 0;
      return runId === latestRun?.id ? 1 : 2;
    };
    const leftRank = rank(left.id);
    const rightRank = rank(right.id);
    return leftRank - rightRank;
  });
  const lastCheckedAt =
    latestUsefulBatch && latestRunWithFindings
      ? Date.parse(latestUsefulBatch.createdAt) > Date.parse(latestRunWithFindings.updatedAt)
        ? latestUsefulBatch.createdAt
        : latestRunWithFindings.updatedAt
      : (latestRunWithFindings?.updatedAt ?? latestUsefulBatch?.createdAt);
  const latestBatch = batches[0];
  const latestItem = latestBatch?.items.find((entry) => entry.personId === personId);
  const active =
    runs.some((run) => isResearchActive(run.status)) ||
    batches.some((entry) =>
      entry.items.some(
        (entryItem) => entryItem.personId === personId && isResearchActive(entryItem.status),
      ),
    );
  const { mutate: resume, ...execution } = useMutation({
    mutationFn: (command: PendingResearchCommand) => runResearchCommand(scope, command),
  });
  const preparing = useMutation({
    mutationFn: (operation: ResearchOperation) => Promise.resolve(recovery.prepare(operation)),
    onSuccess: (_result, operation) => {
      if (operation.kind === "request-run") setFormOpen(false);
    },
  });
  const pendingId = pending?.id;
  const pendingStatus = pending?.status;
  useEffect(() => {
    if (pendingId && pendingStatus === "pending") {
      const command = recovery.read().pending;
      if (command?.id === pendingId) resume(command);
    }
  }, [pendingId, pendingStatus, recovery, resume]);

  const acceptedBatch = execution.data && "items" in execution.data ? execution.data : undefined;
  const acceptedItem = acceptedBatch?.items.find((entry) => entry.personId === personId);
  const acceptedRunId = local.saved?.acceptedRunId;
  const observedRunId = runs.find((run) => run.id === acceptedRunId)?.id;
  useEffect(() => {
    if (observedRunId) recovery.observeRun(observedRunId);
  }, [observedRunId, recovery]);
  const awaitingSnapshot =
    (!!acceptedRunId && !observedRunId) ||
    (!!acceptedBatch &&
      execution.isSuccess &&
      isResearchActive(acceptedItem?.status) &&
      !batches.some(
        (entry) =>
          entry.id === acceptedBatch.id &&
          entry.items.some(
            (entryItem) =>
              entryItem.personId === personId && entryItem.generation >= acceptedItem.generation,
          ),
      ));
  const busy = !!pending || execution.isPending || preparing.isPending || awaitingSnapshot;
  const canDraft = local.status === "ready" && !!availability.data?.enabled && profileRevision > 0;
  const canRequest = canDraft && history.isSuccess && !active && !busy;
  const error = local.error ?? (!formOpen ? preparing.error : null);
  const readError = availability.error ?? history.error ?? legacyAvailability.error;

  const changeDraft = (change: Partial<NonNullable<typeof draft>>) => {
    try {
      recovery.setDraft({ ...recovery.read().draft, ...change });
      setFormError(null);
    } catch (failure) {
      setFormError(asApiError(failure).message);
    }
  };
  const request = () => {
    if (!canRequest || !draft) return;
    try {
      const questions = draft.questions
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      const sourceUrls = draft.urls
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (!questions.length || questions.length > 8)
        throw new Error("Add between one and eight questions, one per line.");
      if (!sourceUrls.length || sourceUrls.length > 4)
        throw new Error("Add between one and four public source URLs, one per line.");
      for (const value of sourceUrls) {
        let url: URL;
        try {
          url = new URL(value);
        } catch {
          throw new Error("Use a complete HTTP or HTTPS source URL.");
        }
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
          throw new Error("Use public HTTP or HTTPS URLs without credentials.");
        }
      }
      const parsed = requestResearchRunSchema.safeParse({
        workspaceId,
        commandId: crypto.randomUUID(),
        question: "Check the requested professional facts about this contact.",
        personId,
        expectedProfileRevision: profileRevision,
        ...(contact.data ? { expectedContactRevision: contact.data.revision } : {}),
        sourceUrls,
        factRequests: questions.map((question, index) => ({
          key: `fact_${index + 1}`,
          question,
        })),
      });
      if (!parsed.success)
        throw new Error(parsed.error.issues[0]?.message ?? "Check your questions and URLs.");
      setFormError(null);
      setSelectedId(null);
      preparing.mutate({ kind: "request-run", input: parsed.data });
    } catch (failure) {
      setFormError(asApiError(failure).message);
    }
  };

  const savedBatch =
    batch && item ? (
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium">Saved research</h3>
            <Badge variant={item.status === "failed" ? "destructive" : "secondary"}>
              {statusLabels[item.status]}
            </Badge>
          </div>
          <div className="flex gap-2">
            {isResearchActive(item.status) && batch.canCancel && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  preparing.mutate({ kind: "cancel", input: { workspaceId, batchId: batch.id } })
                }
              >
                Stop research
              </Button>
            )}
            {item.retryable && !isResearchActive(item.status) && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || active || !legacyAvailability.data?.enabled}
                onClick={() =>
                  preparing.mutate({
                    kind: "retry",
                    input: {
                      workspaceId,
                      batchId: batch.id,
                      requestId: crypto.randomUUID(),
                      personId,
                      expectedGeneration: item.generation,
                    },
                  })
                }
              >
                Retry research
              </Button>
            )}
          </div>
        </div>
        {(item.profileRevision !== profileRevision ||
          (contact.data && item.contactRevision !== contact.data.revision)) && (
          <p className="text-xs text-muted-foreground">
            This profile has changed since this research was saved.
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          Checked{" "}
          <time dateTime={batch.createdAt}>{new Date(batch.createdAt).toLocaleDateString()}</time>
        </p>
        {item.error && (
          <Alert>
            <AlertDescription>{item.error}</AlertDescription>
          </Alert>
        )}
        {item.status === "needs-input" && (
          <p className="text-sm text-muted-foreground">
            Add more specific questions or source pages above, then start a new request.
          </p>
        )}
        <ResearchFindings findings={item.findings} />
        {!item.findings.length && !isResearchActive(item.status) && (
          <p className="text-sm text-muted-foreground">No findings were saved for this request.</p>
        )}
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">
            Original questions and sources
          </summary>
          <ul className="mt-2 flex list-disc flex-col gap-2 pl-5">
            {item.requestedFacts.map((fact) => (
              <li key={fact.key}>{fact.question}</li>
            ))}
            {item.sourceUrls.map((url) => (
              <li key={url} className="break-all">
                {url}
              </li>
            ))}
          </ul>
        </details>
      </div>
    ) : null;
  return (
    <section aria-label="Contact research" className="flex min-w-0 flex-col gap-5">
      {availability.data && !availability.data.enabled && (
        <Alert>
          <AlertDescription>
            {availability.data.reason ?? "Research is not enabled yet."}
          </AlertDescription>
        </Alert>
      )}
      {(error || readError) && (
        <Alert variant="destructive">
          <AlertDescription>
            {typeof error === "string" ? error : asApiError(error ?? readError).message}
            {readError && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void availability.refetch();
                  void history.refetch();
                  if (legacyAvailability.isError) void legacyAvailability.refetch();
                }}
              >
                Retry loading
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <header className="flex min-h-11 flex-wrap items-center justify-between gap-3">
          <span className="text-meta text-vn-muted">
            {lastCheckedAt && (
              <>
                Checked{" "}
                <time dateTime={lastCheckedAt}>
                  {new Date(lastCheckedAt).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                  })}
                </time>
              </>
            )}
          </span>
          <DialogTrigger asChild>
            <Button variant="workspace-outline" className="h-11 w-[120px]" disabled={!canDraft}>
              New research
            </Button>
          </DialogTrigger>
        </header>
        <DialogContent variant="sheet" className="max-h-[90dvh] gap-4 overflow-y-auto">
          <DialogHeader>
            <DialogTitle>New research</DialogTitle>
            <DialogDescription>{displayName}</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              request();
            }}
          >
            <FieldGroup className="gap-4">
              <Field data-invalid={!!formError}>
                <FieldLabel htmlFor={`${fieldId}-questions`}>Questions to check</FieldLabel>
                <Textarea
                  id={`${fieldId}-questions`}
                  placeholder="What is their current role?"
                  rows={2}
                  maxLength={5000}
                  value={draft?.questions ?? ""}
                  disabled={local.status !== "ready"}
                  aria-invalid={!!formError}
                  onChange={(event) => changeDraft({ questions: event.target.value })}
                />
                <FieldDescription>One per line · up to 8</FieldDescription>
              </Field>
              <Field data-invalid={!!formError}>
                <FieldLabel htmlFor={`${fieldId}-urls`}>Public source URLs</FieldLabel>
                <Textarea
                  id={`${fieldId}-urls`}
                  placeholder="https://example.com/team/profile"
                  rows={2}
                  maxLength={10_000}
                  value={draft?.urls ?? ""}
                  disabled={local.status !== "ready"}
                  aria-invalid={!!formError}
                  onChange={(event) => changeDraft({ urls: event.target.value })}
                />
                <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-2">
                  <FieldDescription>1–4 links · one per line</FieldDescription>
                  {!!contact.data?.links.length && (
                    <Button
                      type="button"
                      size="sm"
                      variant="workspace-ghost"
                      className="min-h-11"
                      disabled={local.status !== "ready"}
                      onClick={() => {
                        const saved = recovery
                          .read()
                          .draft.urls.split("\n")
                          .map((line) => line.trim())
                          .filter(Boolean);
                        const additions = [...new Set(contact.data.links.map((link) => link.url))]
                          .filter((url) => !saved.includes(url))
                          .slice(0, Math.max(0, 4 - saved.length));
                        changeDraft({ urls: [...saved, ...additions].join("\n") });
                      }}
                    >
                      <span aria-hidden="true">+</span> Use saved links
                    </Button>
                  )}
                </div>
                {contact.error && (
                  <FieldDescription>
                    Saved profile links couldn’t load.{" "}
                    <Button
                      type="button"
                      size="sm"
                      variant="link"
                      onClick={() => void contact.refetch()}
                    >
                      Retry links
                    </Button>
                  </FieldDescription>
                )}
              </Field>
              {(formError || preparing.error) && (
                <Alert variant="destructive">
                  <AlertDescription>
                    {formError ?? asApiError(preparing.error).message}
                  </AlertDescription>
                </Alert>
              )}
              <Button
                type="submit"
                className="h-11"
                disabled={!canRequest || !draft?.questions.trim() || !draft.urls.trim()}
              >
                Start research
              </Button>
            </FieldGroup>
          </form>
        </DialogContent>
      </Dialog>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
        {local.status === "loading" ? "Restoring your saved request…" : null}
        {execution.isPending ? "Sending your saved request…" : null}
        {awaitingSnapshot ? "Request accepted. Loading saved progress…" : null}
        {active ? "Research is running in the background." : null}
      </p>
      {pending && !execution.isPending && (
        <Alert variant={pending.status === "rejected" ? "destructive" : "default"}>
          <AlertDescription>
            <p>
              {pending.rejection ??
                "Confirmation hasn’t arrived. Retrying uses the same saved request."}
            </p>
            {pending.status === "pending" ? (
              <Button variant="outline" size="sm" onClick={() => resume(pending)}>
                Retry saved request
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => recovery.dismissRejected(pending.id)}
              >
                Dismiss
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}
      {history.isPending && <Skeleton className="h-32 w-full" />}
      {history.isSuccess && !batches.length && !runs.length && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No research yet</EmptyTitle>
            <EmptyDescription>
              Saved answers, uncertainty, and supporting excerpts will appear here.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {batchFindingsLead && savedBatch}
      {orderedRuns.map((run) => {
        const content = (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <RunStatus run={run} />
              <Link
                href={`/research/${run.id}`}
                className="text-meta text-primary underline-offset-4 hover:underline"
              >
                View full research report
              </Link>
            </div>
            {run.personId === personId &&
              ((run.personRevision && run.personRevision !== profileRevision) ||
                (contact.data && run.contactRevision !== contact.data.revision)) && (
                <p className="text-xs text-muted-foreground">
                  This profile has changed since this research was saved.
                </p>
              )}
            {run.error && (
              <Alert variant="destructive">
                <AlertDescription>{run.error}</AlertDescription>
              </Alert>
            )}
            {isResearchActive(run.status) ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  preparing.mutate({ kind: "cancel-run", input: { workspaceId, runId: run.id } })
                }
              >
                Stop research
              </Button>
            ) : run.personId === personId &&
              !run.summaryOrigin &&
              run.factRequests.length > 0 &&
              run.status !== "completed" ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canRequest}
                onClick={() =>
                  preparing.mutate({
                    kind: "request-run",
                    input: {
                      workspaceId,
                      commandId: crypto.randomUUID(),
                      personId,
                      expectedProfileRevision: profileRevision,
                      ...(contact.data ? { expectedContactRevision: contact.data.revision } : {}),
                      question: run.question,
                      factRequests: run.factRequests.map(({ key, question, maxAgeDays }) => ({
                        key,
                        question,
                        maxAgeDays,
                      })),
                      subquestions: [],
                      sourceUrls: run.sourceUrls,
                      discoverSources: false,
                    },
                  })
                }
              >
                Start a new attempt
              </Button>
            ) : null}
            {(run.report?.findings ?? run.findings).map((finding) => (
              <RunFinding key={finding.id} finding={finding} collapseSources />
            ))}
            {run.report?.answer && (
              <details className="text-sm">
                <summary>Report overview</summary>
                <p className="mt-2 leading-6">{run.report.answer}</p>
              </details>
            )}
            {(run.report?.gaps ?? run.gaps).map((gap, gapIndex) => (
              <p key={gapIndex} className="text-sm text-muted-foreground">
                {gap}
              </p>
            ))}
            <details className="text-sm">
              <summary>Original questions and sources</summary>
              <ul className="mt-2 flex list-disc flex-col gap-2 pl-5">
                {run.factRequests.map((fact) => (
                  <li key={fact.key}>
                    {fact.question}
                    {fact.maxAgeDays ? ` · Evidence within ${fact.maxAgeDays} days` : ""}
                  </li>
                ))}
                {run.sourceUrls.map((url) => (
                  <li key={url} className="break-all">
                    {url}
                  </li>
                ))}
              </ul>
            </details>
          </div>
        );
        const current =
          run.id === latestRun?.id ||
          (run.id === latestRunWithFindings?.id && !batchFindingsLead) ||
          isResearchActive(run.status);
        const isNewerAttempt = run.id === latestRun?.id && run.id !== latestRunWithFindings?.id;
        return current ? (
          <section
            key={`run:${run.id}`}
            aria-label={isNewerAttempt ? "Latest research attempt" : "Research result"}
          >
            {content}
          </section>
        ) : (
          <details key={`run:${run.id}`} className="border-t border-vn-stroke">
            <summary className="min-h-11 cursor-pointer py-3 text-meta text-vn-muted">
              Research · {new Date(run.createdAt).toLocaleString()}
            </summary>
            {content}
          </details>
        );
      })}
      {batches.length > 0 && (
        <p role="status" className="text-xs text-muted-foreground">
          {active
            ? "A newer research attempt is still running. Your latest saved findings remain available below."
            : latestUsefulBatch && latestUsefulBatch.id !== batches[0]?.id
              ? "Showing the latest attempt with saved findings. Newer attempts remain in history."
              : null}
        </p>
      )}
      {latestBatch && latestItem && latestBatch.id !== batch?.id && (
        <section
          aria-label="Latest legacy research attempt"
          className="flex flex-col gap-2 rounded-md border p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-medium">Latest attempt</h3>
              <Badge variant={latestItem.status === "failed" ? "destructive" : "secondary"}>
                {statusLabels[latestItem.status]}
              </Badge>
            </div>
            <div className="flex gap-2">
              {isResearchActive(latestItem.status) && latestBatch.canCancel && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    preparing.mutate({
                      kind: "cancel",
                      input: { workspaceId, batchId: latestBatch.id },
                    })
                  }
                >
                  Stop research
                </Button>
              )}
              {latestItem.retryable && !isResearchActive(latestItem.status) && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || active || !legacyAvailability.data?.enabled}
                  onClick={() =>
                    preparing.mutate({
                      kind: "retry",
                      input: {
                        workspaceId,
                        batchId: latestBatch.id,
                        requestId: crypto.randomUUID(),
                        personId,
                        expectedGeneration: latestItem.generation,
                      },
                    })
                  }
                >
                  Retry research
                </Button>
              )}
            </div>
          </div>
          {latestItem.error && (
            <Alert variant="destructive">
              <AlertDescription>{latestItem.error}</AlertDescription>
            </Alert>
          )}
        </section>
      )}
      {batches.length > 1 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">
            Research history ({batches.length})
          </summary>
          <div className="mt-3 flex flex-col gap-2">
            {batches.map((entry) => {
              const historyItem = entry.items.find((entryItem) => entryItem.personId === personId);
              return (
                <div key={entry.id} className="flex flex-wrap items-center justify-between gap-3">
                  <span>
                    {new Date(entry.createdAt).toLocaleString()} ·{" "}
                    {statusLabels[historyItem?.status ?? entry.status]}
                    {historyItem?.findings.length
                      ? ` · ${historyItem.findings.length} saved finding${historyItem.findings.length === 1 ? "" : "s"}`
                      : ""}
                  </span>
                  <Button
                    size="sm"
                    variant={entry.id === batch?.id ? "secondary" : "outline"}
                    onClick={() => setSelectedId(entry.id)}
                  >
                    {entry.id === batch?.id ? "Showing" : "View attempt"}
                  </Button>
                </div>
              );
            })}
          </div>
        </details>
      )}
      {!batchFindingsLead && savedBatch}
    </section>
  );
}
