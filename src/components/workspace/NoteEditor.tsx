"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { NoteActions } from "./note-actions";
import { NoteAudio } from "@/components/recording";
import { ProcessingPanel } from "@/components/recording/processing-panel";
import { useAudioPlaybackStore } from "@/stores/use-audio-playback-store";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useNoteEditor } from "@/hooks/use-note-editor";
import { useNoteStore } from "@/stores/use-note-store";
import { SummaryPanel } from "@/components/summary/SummaryPanel";
import { AuthoredNote } from "@/components/authored-note";
import { AssistantPanel, type AssistantScrollPosition } from "@/components/assistant";
import { layout } from "@/design/tokens";

const sideBySideQuery = `(min-width: ${layout.askMin}px)`;
const getWideLayout = () => window.matchMedia(sideBySideQuery).matches;
const getServerLayout = () => false;

export function NoteEditor({
  noteId,
  initialPlayback,
}: {
  noteId: string;
  initialPlayback?: { recordingId: string; seconds: number } | undefined;
}) {
  const { note, unavailable, error, update, retry, locked } = useNoteEditor(noteId);
  const epoch = useNoteStore((state) => state.epoch);
  const session = useNoteStore((state) => state.session);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantExpanded, setAssistantExpanded] = useState(false);
  const assistantScrollPosition = useRef<AssistantScrollPosition | null>(null);
  const onComposerReady = useCallback(
    (node: HTMLTextAreaElement | null) => {
      if (node && assistantOpen) node.focus({ preventScroll: true });
    },
    [assistantOpen],
  );
  const subscribeToLayout = useCallback((onChange: () => void) => {
    const query = window.matchMedia(sideBySideQuery);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  const wideLayout = useSyncExternalStore(subscribeToLayout, getWideLayout, getServerLayout);
  const askTrigger = useRef<HTMLButtonElement>(null);
  const consumedBookmark = useRef<string | null>(null);
  const loadedId = note?.id;
  const recordingId = initialPlayback?.recordingId;
  const seconds = initialPlayback?.seconds;
  useEffect(() => {
    if (!loadedId || unavailable || !recordingId || seconds === undefined) return;
    const state = useNoteStore.getState();
    const ownedNote = state.noteRecords[loadedId];
    if (
      !session ||
      state.epoch !== epoch ||
      state.session?.user.id !== session.user.id ||
      ownedNote?.workspaceId !== session.workspace.id ||
      ownedNote.deletedAt
    )
      return;
    const bookmark = `${epoch}:${session.user.id}:${session.workspace.id}:${loadedId}:${recordingId}:${seconds}`;
    if (consumedBookmark.current === bookmark) return;
    consumedBookmark.current = bookmark;
    // Profile appearance links select the same persistent player as transcript
    // timestamps. Loading a link queues its position without starting autoplay.
    void useAudioPlaybackStore.getState().loadRemote({ noteId: loadedId, recordingId }, seconds);
  }, [loadedId, unavailable, recordingId, seconds, epoch, session]);

  if (!note) {
    const forbidden = unavailable === "forbidden";
    return (
      <section
        className="flex min-h-0 w-full flex-1 flex-col gap-section overflow-hidden px-[clamp(24px,5.5vw,80px)] pb-6 pt-14 [@media(min-height:481px)_and_(max-height:600px)]:!gap-3 [@media(min-height:481px)_and_(max-height:600px)]:!py-3 [@media(max-height:480px)]:!gap-1 [@media(max-height:480px)]:!py-1 [@media(max-height:480px)]:overflow-y-auto [@media(max-height:480px)]:overscroll-contain [@media(max-width:760px)]:gap-[18px] [@media(max-width:760px)]:px-6 [@media(max-width:760px)]:pt-[30px]"
        aria-label="Note editor"
      >
        <Link
          href="/"
          className="hidden shrink-0 self-start items-center gap-2 text-vn-muted [@media(max-width:760px)]:inline-flex"
        >
          ← Back to notes
        </Link>
        <div
          role="region"
          aria-label="Note status"
          tabIndex={0}
          className="mr-2 min-h-0 flex-1 overflow-y-auto overscroll-contain pr-3 [@media(max-height:480px)]:min-h-16 [@media(max-height:480px)]:shrink-0"
        >
          {unavailable ? (
            <Empty className="min-h-80 border-0 px-2 py-6 md:px-2 md:py-6">
              <EmptyHeader>
                <EmptyTitle>{forbidden ? "Note unavailable" : "Note not found"}</EmptyTitle>
                <EmptyDescription>
                  {forbidden
                    ? "You don’t have access to this note."
                    : "This note may have been deleted or the link may be incorrect."}
                </EmptyDescription>
              </EmptyHeader>
              <Button variant="ghost" onClick={() => void retry()}>
                Retry
              </Button>
            </Empty>
          ) : error ? (
            <Alert variant="destructive">
              <AlertDescription className="flex flex-col items-start gap-3">
                <span>{error}</span>
                <Button variant="ghost" onClick={() => void retry()}>
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          ) : (
            <div className="flex flex-col gap-[18px] text-vn-muted" role="status">
              <Skeleton className="h-8 w-2/3" />
              <Skeleton className="h-64 w-full" />
              <span>Loading note…</span>
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      className={cn(
        "vn-content-enter mx-auto flex min-h-0 w-[calc(100%_-_48px)] min-w-0 flex-1 flex-col overflow-hidden pb-6 mobile:w-full mobile:pb-0 [@media(max-height:600px)]:!py-3 [@media(max-height:480px)]:!py-1",
        assistantOpen && wideLayout ? "max-w-note-wide" : "max-w-note",
      )}
      data-note-wide={assistantOpen && wideLayout ? "" : undefined}
      aria-labelledby="note-editor-title"
    >
      <Tabs
        defaultValue="transcript"
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-0 [@media(max-height:600px)]:gap-3 [@media(max-height:480px)]:!gap-1"
      >
        <div
          data-note-header
          className="flex shrink-0 flex-col gap-5 bg-vn-page pt-8 mobile:gap-4 mobile:px-6 mobile:pt-4 [@media(max-height:600px)]:!gap-3 [@media(max-height:600px)]:!pt-0 [@media(max-height:480px)]:!gap-1 [@media(max-height:480px)]:grid [@media(max-height:480px)]:grid-cols-[auto_minmax(0,1fr)] [@media(max-height:480px)]:items-center"
        >
          <Link
            href="/"
            aria-label="Back to notes"
            className="hidden shrink-0 items-center gap-2 text-vn-muted [@media(max-width:760px)]:inline-flex"
          >
            ← Notes
          </Link>
          <div className="flex min-w-0 shrink-0 items-start justify-between gap-5 [@media(max-height:480px)]:col-start-2">
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <h1 id="note-editor-title" className="sr-only">
                {note.title || "Untitled note"}
              </h1>
              <label className="sr-only" htmlFor="note-title">
                Title
              </label>
              <Input
                id="note-title"
                variant="noteTitle"
                maxLength={300}
                value={note.title}
                placeholder="Untitled note"
                aria-describedby="note-title-hint"
                disabled={locked}
                onChange={(event) => update({ title: event.target.value })}
              />
              <p className="m-0 text-meta text-vn-muted [@media(max-height:480px)]:sr-only">
                {note.updatedAt
                  ? new Date(note.updatedAt).toLocaleDateString(undefined, {
                      month: "short",
                      day: "numeric",
                    })
                  : "New note"}
              </p>
              <p id="note-title-hint" className="sr-only">
                Rename this note anytime
              </p>
            </div>
            <div className="max-h-[25dvh] max-w-[50%] overflow-y-auto overscroll-contain [@media(max-height:480px)]:max-h-11">
              <NoteActions noteId={note.id} />
            </div>
          </div>
          <div className="flex shrink-0 items-center justify-between gap-4 border-b border-vn-stroke [@media(max-height:480px)]:col-span-2">
            <TabsList
              variant="line"
              aria-label="Note content"
              className="h-[47px] border-b-0 [&>button]:h-full [@media(max-width:760px)]:h-[46px] [@media(max-height:480px)]:h-8"
            >
              <TabsTrigger variant="line" value="transcript">
                Transcript
              </TabsTrigger>
              <TabsTrigger variant="line" value="summary">
                Summary
              </TabsTrigger>
            </TabsList>
            {session && !!note.revision && (
              <Button
                ref={askTrigger}
                variant="workspace-ghost"
                aria-expanded={assistantOpen}
                aria-controls="note-ask-panel"
                onClick={() => {
                  setAssistantOpen(!assistantOpen);
                  if (!assistantOpen) setAssistantExpanded(false);
                }}
              >
                Ask
                <ArrowUpRight data-icon="inline-end" />
              </Button>
            )}
          </div>
        </div>
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
            assistantOpen &&
              wideLayout &&
              (assistantExpanded
                ? "grid grid-cols-[minmax(0,400fr)_40px_minmax(0,664fr)] grid-rows-[minmax(0,1fr)]"
                : "grid grid-cols-[minmax(0,640fr)_40px_minmax(0,424fr)] grid-rows-[minmax(0,1fr)]"),
          )}
        >
          <div
            className={cn(
              "mr-2 flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain pr-3 mobile:mr-0 mobile:px-6 [&>*]:shrink-0",
              assistantOpen && wideLayout && "col-start-1 row-start-1",
            )}
            role="region"
            aria-label="Note content"
            tabIndex={0}
          >
            {!!note.revision && session && (
              <AuthoredNote workspaceId={session.workspace.id} noteId={note.id} />
            )}
            <div className="flex shrink-0 flex-col empty:hidden [&:has(>section:empty)]:hidden [&:has([data-audio-ready])]:flex-1">
              <NoteAudio noteId={note.id} />
            </div>
            <TabsContent value="transcript" className="mt-0">
              {!!note.revision && (
                <ProcessingPanel
                  noteId={note.id}
                  title={note.title}
                  onSeek={(seconds, recordingId) => {
                    const player = useAudioPlaybackStore.getState();
                    void player
                      .loadRemote({ noteId: note.id, recordingId }, seconds)
                      .then((selected) => {
                        if (selected) void player.play();
                      });
                  }}
                />
              )}
            </TabsContent>
            <TabsContent value="summary" className="mt-0">
              <SummaryPanel
                key={`${epoch}:${session?.user.id ?? "signed-out"}:${session?.workspace.id ?? "no-workspace"}:${note.id}`}
                noteId={note.id}
                workspaceId={session?.workspace.id ?? ""}
              />
            </TabsContent>
          </div>
          {assistantOpen && session && !!note.revision && (
            <aside
              id="note-ask-panel"
              aria-label="Ask about this note"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  setAssistantOpen(false);
                  setAssistantExpanded(false);
                  askTrigger.current?.focus();
                }
              }}
              className={cn(
                "col-span-full flex h-[min(70dvh,640px)] max-h-full w-full min-h-0 min-w-0 shrink-0 flex-col overflow-hidden rounded-[8px] border border-vn-stroke-strong bg-vn-surface p-5 ask:col-start-3 ask:row-start-1 ask:h-full mobile:h-[400px] mobile:rounded-b-none mobile:rounded-t-xl mobile:px-6 mobile:pt-4",
                wideLayout ? "h-full" : "",
              )}
            >
              <AssistantPanel
                workspaceId={session.workspace.id}
                noteId={note.id}
                onComposerReady={onComposerReady}
                scrollPosition={assistantScrollPosition}
                expanded={assistantExpanded}
                onToggleExpanded={() => setAssistantExpanded((expanded) => !expanded)}
                onClose={() => {
                  setAssistantOpen(false);
                  setAssistantExpanded(false);
                  askTrigger.current?.focus();
                }}
              />
            </aside>
          )}
        </div>
      </Tabs>
    </section>
  );
}

export default NoteEditor;
