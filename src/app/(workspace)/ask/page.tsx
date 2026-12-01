"use client";

import { AssistantPanel } from "@/components/assistant/AssistantPanel";
import { Skeleton } from "@/components/ui/skeleton";
import { useNoteStore } from "@/stores/use-note-store";

export default function AskPage() {
  const workspaceId = useNoteStore((state) => state.session?.workspace.id);

  if (!workspaceId) {
    return <Skeleton className="m-6 h-48" role="status" aria-label="Opening Ask" />;
  }

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-6">
      <AssistantPanel key={workspaceId} workspaceId={workspaceId} noteId={null} />
    </main>
  );
}
