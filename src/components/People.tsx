"use client";

import { useEffect, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getQueryRuntime } from "@/lib/query-runtime";
import { ApiError, asApiError } from "@/lib/api-error";
import { peopleQueryOptions } from "@/queries/people";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { PERSON_DESCRIPTION_PREVIEW_LENGTH } from "@/contracts/people";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { MagnifyingGlassIcon } from "@radix-ui/react-icons";

import { SaveControls } from "@/components/History";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { useNoteStore } from "@/stores/use-note-store";
import { PersonAppearances } from "@/components/person-appearances";
import { ContactDetailsEditor } from "@/components/contacts";
import { ContactResearchPanel } from "@/components/research";

export function People({
  profileId,
  editorOnly = false,
}: {
  profileId?: string;
  editorOnly?: boolean;
}) {
  const router = useRouter();
  const people = useNoteStore((state) => state.people);
  const personRecords = useNoteStore((state) => state.personRecords);
  const currentId = useNoteStore((state) => state.currentPersonId);
  const edits = useNoteStore((state) => state.edits);
  const unavailableRecords = useNoteStore((state) => state.unavailable);
  const createPerson = useNoteStore((state) => state.createPerson);
  const ready = useNoteStore((state) => state.status === "ready");
  const selectPerson = useNoteStore((state) => state.selectPerson);
  const updatePerson = useNoteStore((state) => state.updatePerson);
  const session = useNoteStore((state) => state.session);
  const epoch = useNoteStore((state) => state.epoch);
  const [search, setSearch] = useState("");
  const [editingPersonId, setEditingPersonId] = useState<string | null>(null);
  const results = useInfiniteQuery({
    ...peopleQueryOptions(session?.workspace.id, useDebouncedValue(search.trim())),
    enabled: !!session && !editorOnly,
  });
  const loading = results.isFetching;
  const cursor = results.hasNextPage;
  const error = results.error?.message;
  const selectedId = profileId ?? currentId;
  const storedUnavailable = useNoteStore((state) =>
    selectedId ? state.unavailable[`person:${selectedId}`] : undefined,
  );
  const draft = people.find((entry) => entry.id === selectedId);
  const detail = useQuery(
    getQueryRuntime().trpc.people.get.queryOptions(
      { workspaceId: session?.workspace.id ?? "", id: selectedId ?? "", includeDeleted: false },
      {
        enabled: !!session && !!selectedId && (!draft || !!personRecords[draft.id]),
        trpc: { abortOnUnmount: true },
      },
    ),
  );
  const failure = detail.status === "error" && detail.error ? asApiError(detail.error) : null;
  const detailUnavailable =
    failure instanceof ApiError && [403, 404].includes(failure.status)
      ? failure.status === 403
        ? "forbidden"
        : "missing"
      : undefined;
  const unavailableReason =
    detailUnavailable ?? (detail.data?.deletedAt ? "missing" : storedUnavailable);
  const missing = !!unavailableReason;
  const unavailable: Record<string, string> = unavailableReason
    ? { [`person:${selectedId}`]: unavailableReason }
    : {};
  const recordError = failure?.message;
  const edit = selectedId ? edits[`person:${selectedId}`] : undefined;
  const person = missing
    ? undefined
    : detail.status === "success" && detail.data && !edit?.dirty && !edit?.pending
      ? { ...detail.data, scopeEpoch: epoch }
      : draft;
  const locked = edit?.pending?.kind === "delete" || (!!edit?.saving && !edit.pending);
  const editingProfile =
    !!person && (editingPersonId === person.id || !personRecords[person.id] || !!edit?.pending);
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const drafts = people.filter(
    (entry) =>
      edits[`person:${entry.id}`]?.dirty ||
      edits[`person:${entry.id}`]?.pending ||
      !personRecords[entry.id],
  );
  const draftIds = new Set(drafts.map((entry) => entry.id));
  const filteredPeople = [
    ...drafts.map((entry) => ({
      id: entry.id,
      displayName: entry.displayName,
      descriptionPreview: Array.from(entry.description)
        .slice(0, PERSON_DESCRIPTION_PREVIEW_LENGTH)
        .join(""),
    })),
    ...(results.data?.pages.flatMap((page) => page.items) ?? []).filter(
      (entry) => !draftIds.has(entry.id),
    ),
  ].filter(
    (entry) =>
      !unavailableRecords[`person:${entry.id}`] &&
      (entry.displayName || "Untitled profile").toLocaleLowerCase().startsWith(normalizedSearch),
  );

  useEffect(() => {
    const state = useNoteStore.getState();
    if (state.epoch !== epoch) return;
    if (detailUnavailable && selectedId)
      state.reconcileUnavailable(
        "person",
        selectedId,
        detailUnavailable,
        epoch,
        detail.errorUpdatedAt,
      );
    else if (detail.status === "success" && !detail.error && detail.data)
      state.reconcilePerson(detail.data, epoch, detail.dataUpdatedAt);
    if (profileId) selectPerson(profileId);
  }, [
    profileId,
    selectedId,
    detail.data,
    detail.status,
    detail.error,
    detail.dataUpdatedAt,
    detail.errorUpdatedAt,
    detailUnavailable,
    epoch,
    selectPerson,
  ]);

  function createProfile() {
    const created = createPerson();
    setEditingPersonId(created.id);
    router.push(`/profiles/${encodeURIComponent(created.id)}`);
  }

  return (
    <section
      className={cn(
        "group/profiles mx-0 flex w-full max-w-none flex-col",
        !editorOnly && "min-h-0 flex-1 overflow-hidden",
      )}
      data-detail={!!profileId}
      aria-label={editorOnly ? "Profile editor" : "Profiles"}
    >
      {!editorOnly && profileId && (
        <Link
          href="/profiles"
          aria-label="Back to profiles"
          className="mx-6 mt-2 hidden min-h-11 shrink-0 items-center self-start text-meta text-vn-muted [@media(max-width:1100px)]:inline-flex"
        >
          ‹ Profiles
        </Link>
      )}
      <div
        className={cn(
          "grid min-h-0",
          editorOnly
            ? "grid-cols-[minmax(0,1fr)]"
            : "flex-1 overflow-hidden grid-rows-[minmax(0,1fr)] grid-cols-[var(--profile-directory-width)_minmax(0,1fr)] [@media(max-width:1100px)]:grid-cols-[minmax(0,1fr)]",
        )}
      >
        {!editorOnly && (
          <aside
            className="flex min-h-0 flex-col items-stretch overflow-y-auto overscroll-contain border-r border-vn-stroke px-6 pb-6 [@media(max-width:1100px)]:border-r-0 [@media(max-width:1100px)]:group-data-[detail=true]/profiles:hidden"
            aria-label="Profiles"
            tabIndex={0}
          >
            <div className="sticky top-0 z-10 flex flex-none flex-col gap-3.5 bg-vn-page pb-3.5 pt-12 [@media(max-width:1100px)]:pt-6">
              {!profileId && (
                <Link
                  href="/"
                  aria-label="Back to home"
                  className="hidden min-h-11 items-center self-start text-meta text-vn-muted [@media(max-width:760px)]:inline-flex"
                >
                  ‹ Home
                </Link>
              )}
              <div className="flex min-h-11 items-center justify-between gap-2">
                <h1 className="m-0 text-[20px] font-medium leading-7 text-vn-text">Profiles</h1>
                <Button
                  variant="workspace-ghost"
                  className="min-h-11"
                  aria-label="New profile"
                  disabled={!ready}
                  onClick={createProfile}
                >
                  + New
                </Button>
              </div>
              <div className="flex h-10 flex-none items-center gap-3 rounded-[4px] border border-vn-stroke px-3.5">
                <MagnifyingGlassIcon
                  className="size-4 flex-none fill-none stroke-vn-muted stroke-[1.2]"
                  aria-hidden="true"
                />
                <label className="sr-only" htmlFor="profile-search">
                  Search profiles
                </label>
                <Input
                  variant="search"
                  id="profile-search"
                  type="search"
                  maxLength={200}
                  placeholder="Search profiles"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
            </div>
            {loading && filteredPeople.length === 0 && (
              <div className="flex flex-col" role="status" aria-label="Loading profiles">
                <Skeleton variant="row" className="h-[62px]" />
                <Skeleton variant="row" className="h-[62px]" />
                <Skeleton variant="row" className="h-[62px]" />
              </div>
            )}
            {error && (
              <Alert variant="destructive">
                <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                  <span>{error}</span>
                  <Button variant="outline" onClick={() => void results.refetch()}>
                    Retry
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {!loading && filteredPeople.length === 0 && !error && (
              <Empty className="min-h-[180px] border-0 px-2 py-6 md:px-2 md:py-6">
                <EmptyHeader>
                  <EmptyTitle>
                    {normalizedSearch ? "No matching profiles" : "No profiles yet"}
                  </EmptyTitle>
                  <EmptyDescription>
                    {normalizedSearch
                      ? "Try another search."
                      : "Create a profile when you’re ready."}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
            {filteredPeople.map((entry) => (
              <Link
                key={entry.id}
                href={`/profiles/${encodeURIComponent(entry.id)}`}
                className={cn(
                  "flex min-h-[62px] flex-none items-center rounded-[4px] px-3 py-2.5 hover:bg-vn-hover",
                  entry.id === currentId && "bg-vn-hover",
                )}
                aria-current={entry.id === currentId ? "page" : undefined}
              >
                <span className="flex min-w-0 flex-1 flex-col gap-1 text-vn-text">
                  <span className="truncate">
                    {entry.displayName || "Untitled profile"}
                    {edits[`person:${entry.id}`]?.dirty ? " ·" : ""}
                  </span>
                  {entry.descriptionPreview && (
                    <small className="truncate text-[12px] leading-[18px] text-vn-muted">
                      {entry.descriptionPreview}
                    </small>
                  )}
                </span>
              </Link>
            ))}
            {cursor && (
              <Button
                className="shrink-0 self-start"
                variant="ghost"
                disabled={loading}
                onClick={() => void results.fetchNextPage()}
              >
                Load more profiles
              </Button>
            )}
          </aside>
        )}
        <div
          className={cn(
            "vn-content-enter flex min-h-0 min-w-0 flex-col [&>*]:shrink-0 [@media(max-width:1100px)]:group-data-[detail=false]/profiles:hidden",
            editorOnly
              ? "gap-6"
              : "mx-auto w-[calc(100%_-_48px)] max-w-profile overflow-y-auto overscroll-contain pb-6 pt-10 [@media(max-width:1100px)]:pt-1.5",
          )}
          data-profile-content
          role="region"
          aria-label="Profile pane"
          tabIndex={0}
        >
          {person ? (
            <>
              <div
                className={cn(
                  "sticky z-10 flex flex-none flex-col gap-3 bg-vn-page py-3",
                  editorOnly ? "top-[var(--workspace-header-height)]" : "top-0",
                )}
              >
                <div className="flex items-start justify-between gap-5">
                  <div className="min-w-0">
                    <h2
                      className="m-0 break-words font-mono text-[30px] font-medium leading-10 tracking-[-0.03em] text-vn-text [@media(max-width:760px)]:text-[24px] [@media(max-width:760px)]:leading-[34px]"
                      title={person.displayName || "Untitled profile"}
                    >
                      {person.displayName || "Untitled profile"}
                    </h2>
                  </div>
                  {!editorOnly && (
                    <Button
                      variant="workspace-ghost"
                      className="h-11 shrink-0"
                      aria-label={editingProfile ? "Done editing" : "Edit profile"}
                      disabled={!personRecords[person.id] || !!edit?.pending}
                      onClick={() => setEditingPersonId(editingProfile ? null : person.id)}
                    >
                      {editingProfile ? "Done" : "Edit"}
                    </Button>
                  )}
                </div>
                {(editorOnly || editingProfile) && (
                  <SaveControls
                    entityType="person"
                    entityId={person.id}
                    allowDelete={!editorOnly}
                  />
                )}
              </div>
              {!editorOnly && !editingProfile && person.description && (
                <p className="m-0 whitespace-pre-wrap break-words leading-5 text-vn-muted">
                  {person.description}
                </p>
              )}
              {(editorOnly || editingProfile) && (
                <fieldset className="flex min-w-0 flex-col gap-2.5 border-0 p-0" disabled={locked}>
                  <FieldGroup>
                    <Field>
                      <FieldLabel variant="workspace" className="mt-2" htmlFor="profile-name">
                        Display name
                      </FieldLabel>
                      <Input
                        variant="workspace"
                        id="profile-name"
                        name="displayName"
                        required
                        maxLength={200}
                        value={person.displayName}
                        onChange={(event) =>
                          updatePerson({ ...person, displayName: event.target.value })
                        }
                      />
                    </Field>
                    <Field>
                      <FieldLabel
                        variant="workspace"
                        className="mt-2"
                        htmlFor="profile-description"
                      >
                        Description
                      </FieldLabel>
                      <Textarea
                        variant="workspace"
                        id="profile-description"
                        name="description"
                        rows={5}
                        maxLength={5000}
                        value={person.description}
                        onChange={(event) =>
                          updatePerson({ ...person, description: event.target.value })
                        }
                      />
                    </Field>
                  </FieldGroup>
                </fieldset>
              )}
              {personRecords[person.id] && session && (
                <ContactDetailsEditor
                  key={`${epoch}:${session.user.id}:${person.id}`}
                  workspaceId={session.workspace.id}
                  personId={person.id}
                  editing={editorOnly || editingProfile}
                />
              )}
              {editorOnly && personRecords[person.id] && session && (
                <ContactResearchPanel
                  key={`research:${epoch}:${session.user.id}:${person.id}`}
                  workspaceId={session.workspace.id}
                  personId={person.id}
                  profileRevision={personRecords[person.id]!.revision}
                  displayName={personRecords[person.id]!.displayName}
                />
              )}
              {editorOnly && personRecords[person.id] && <PersonAppearances personId={person.id} />}
              {!editorOnly && personRecords[person.id] && session && (
                <Tabs key={`${epoch}:${person.id}`} defaultValue="research" className="mt-[22px]">
                  <TabsList
                    variant="line"
                    aria-label="Profile sections"
                    className="h-11 w-full justify-start gap-6"
                  >
                    <TabsTrigger variant="line" value="research">
                      Research
                    </TabsTrigger>
                    <TabsTrigger variant="line" value="recordings">
                      Recordings
                    </TabsTrigger>
                  </TabsList>
                  <TabsContent
                    value="research"
                    forceMount
                    className="mt-[22px] data-[state=inactive]:hidden"
                  >
                    <ContactResearchPanel
                      workspaceId={session.workspace.id}
                      personId={person.id}
                      profileRevision={personRecords[person.id]!.revision}
                      displayName={personRecords[person.id]!.displayName}
                    />
                  </TabsContent>
                  <TabsContent value="recordings" className="mt-[22px]">
                    <PersonAppearances personId={person.id} />
                  </TabsContent>
                </Tabs>
              )}
            </>
          ) : profileId ? (
            unavailable[`person:${profileId}`] ? (
              <Empty className="min-h-[180px] border-0 px-2 py-6 md:px-2 md:py-6">
                <EmptyHeader>
                  <EmptyTitle>
                    {unavailable[`person:${profileId}`] === "forbidden"
                      ? "Profile unavailable"
                      : "Profile not found"}
                  </EmptyTitle>
                  <EmptyDescription>
                    {unavailable[`person:${profileId}`] === "forbidden"
                      ? "You don’t have access to this profile."
                      : "This profile may have been deleted or the link may be incorrect."}
                  </EmptyDescription>
                </EmptyHeader>
                <div className="flex flex-wrap gap-2">
                  <Button asChild variant="outline">
                    <Link href="/profiles" className={cn(!editorOnly && "min-[761px]:hidden")}>
                      Back to profiles
                    </Link>
                  </Button>
                  <Button variant="ghost" onClick={() => void detail.refetch()}>
                    Retry
                  </Button>
                </div>
              </Empty>
            ) : recordError ? (
              <Alert variant="destructive">
                <AlertDescription className="flex flex-col items-start gap-3">
                  <span>{recordError}</span>
                  <div className="flex gap-2">
                    <Button asChild variant="outline">
                      <Link href="/profiles" className={cn(!editorOnly && "min-[761px]:hidden")}>
                        Back to profiles
                      </Link>
                    </Button>
                    <Button variant="ghost" onClick={() => void detail.refetch()}>
                      Retry
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            ) : (
              <div className="flex min-h-[180px] flex-col items-start gap-4 text-vn-muted">
                <p className="m-0" role="status" aria-live="polite">
                  Loading profile…
                </p>
                <Skeleton className="h-16 w-full" aria-hidden="true" />
                <Button asChild variant="ghost">
                  <Link href="/profiles" className={cn(!editorOnly && "min-[761px]:hidden")}>
                    Back to profiles
                  </Link>
                </Button>
              </div>
            )
          ) : (
            <div className="flex min-h-[180px] items-center text-vn-muted">
              <p>Select a profile to view and edit its details.</p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

export default People;
