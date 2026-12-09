"use client";

import { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { createTranscriptMarkdown } from "@/lib/transcript";
import { loadTranscriptExport } from "@/queries/transcript-export";
import { useNoteStore } from "@/stores/use-note-store";

type Props = {
  noteId: string;
  title: string;
  runId: string;
  disabled?: boolean;
};

/** The transcript editor owns the keyed account/workspace/note/run lifetime. */
export function TranscriptDownload({ noteId, title, runId, disabled }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      inFlight.current?.abort();
    };
  }, []);

  async function download() {
    if (disabled || inFlight.current || !mounted.current) return;
    const { session, epoch } = useNoteStore.getState();
    if (!session) return;
    const owned = () => {
      const current = useNoteStore.getState();
      return (
        mounted.current &&
        current.epoch === epoch &&
        current.session?.user.id === session.user.id &&
        current.session?.workspace.id === session.workspace.id
      );
    };
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    setError(null);
    try {
      const turns = await loadTranscriptExport(
        { workspaceId: session.workspace.id, noteId, runId },
        controller.signal,
      );
      if (!owned()) return;
      const documentContent = createTranscriptMarkdown({ title, turns });
      const blob = new Blob([documentContent.markdown], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = documentContent.filename;
      document.body.appendChild(link);
      try {
        if (owned()) link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (failure) {
      if (owned())
        setError(failure instanceof Error ? failure.message : "Could not download transcript.");
    } finally {
      inFlight.current = null;
      if (owned()) setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-w-full [@media(max-width:760px)]:min-h-11"
        title="Download transcript as Markdown (.md)"
        disabled={disabled || busy}
        aria-busy={busy}
        onClick={() => void download()}
      >
        <Download data-icon="inline-start" aria-hidden="true" />
        <span aria-live="polite">{busy ? "Preparing Markdown…" : "Download transcript"}</span>
      </Button>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
