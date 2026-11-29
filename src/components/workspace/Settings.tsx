"use client";

import { ExclamationTriangleIcon, SpeakerLoudIcon } from "@radix-ui/react-icons";
import Link from "next/link";
import { useNoteStore } from "@/stores/use-note-store";
import { RecordingSettings } from "@/components/recording";
import { Button } from "@/components/ui/button";
import { AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ConnectorSettings } from "@/components/connectors";

export function Settings() {
  const session = useNoteStore((state) => state.session);
  const recoveryError = useNoteStore((state) => state.recoveryError);
  return (
    <section
      className="mx-auto flex min-h-0 w-full max-w-[960px] flex-1 flex-col gap-section overflow-hidden px-[clamp(24px,5.5vw,80px)] pb-6 pt-14 [@media(max-height:600px)]:!gap-3 [@media(max-height:600px)]:!py-3 [@media(max-width:760px)]:gap-[22px] [@media(max-width:760px)]:px-6 [@media(max-width:760px)]:pt-[30px]"
      aria-labelledby="settings-title"
    >
      <Link
        href="/"
        className="hidden shrink-0 self-start items-center gap-2 text-vn-muted [@media(max-width:760px)]:inline-flex"
      >
        ← Back to home
      </Link>
      <div className="flex min-h-11 shrink-0 items-center justify-between gap-4">
        <h1
          id="settings-title"
          className="m-0 text-title text-vn-text [@media(max-width:760px)]:text-[24px]"
        >
          Settings
        </h1>
      </div>
      <div
        role="region"
        aria-label="Settings content"
        tabIndex={0}
        className="mr-2 flex min-h-0 max-w-[800px] flex-1 flex-col gap-[26px] overflow-y-auto overscroll-contain pr-3 [&>*]:shrink-0"
      >
        <section
          className="flex shrink-0 flex-col gap-4 border-b border-vn-stroke pb-6"
          aria-labelledby="recording-settings-title"
        >
          <div className="sticky top-0 z-[1] flex items-start gap-3 bg-vn-page py-2">
            <SpeakerLoudIcon className="size-[17px] text-vn-muted" aria-hidden="true" />
            <div>
              <h2 id="recording-settings-title" className="m-0 text-base font-medium text-vn-text">
                Recording
              </h2>
            </div>
          </div>
          <RecordingSettings />
        </section>
        <section
          className="flex shrink-0 flex-col gap-4 border-b border-vn-stroke pb-6"
          aria-labelledby="privacy-title"
        >
          <h2
            id="privacy-title"
            className="sticky top-0 z-[1] m-0 bg-vn-page py-2 text-[15px] font-medium text-vn-text"
          >
            Transcription and privacy
          </h2>
          <p className="m-0 max-w-[68ch] leading-[1.7] text-vn-muted">
            Browser live text uses the speech recognition service provided by your browser and may
            be processed online. Microphone audio is saved locally first. Upload & transcribe on a
            note saves a private remote copy and sends that audio to pyannoteAI for finalized
            processing.
          </p>
          <div className="flex max-w-[700px] items-start gap-2.5 rounded-sm border border-vn-stroke-strong px-3.5 py-3 text-vn-secondary">
            <ExclamationTriangleIcon
              className="size-4 flex-none text-vn-muted"
              aria-hidden="true"
            />
            <p className="m-0 leading-[1.7] text-vn-muted">
              Browser live text and finalized transcription have independent lifecycles. Voice
              matching and provider selection are not available yet.
            </p>
          </div>
        </section>
        {session && (
          <ConnectorSettings
            key={`${session.user.id}:${session.workspace.id}`}
            userId={session.user.id}
            workspaceId={session.workspace.id}
          />
        )}
        <section
          className="flex shrink-0 flex-col gap-4 border-b border-vn-stroke pb-6"
          aria-labelledby="account-title"
        >
          <h2
            id="account-title"
            className="sticky top-0 z-[1] m-0 bg-vn-page py-2 text-[15px] font-medium text-vn-text"
          >
            Account
          </h2>
          <dl className="m-0 grid max-w-[520px] grid-cols-[minmax(100px,140px)_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
            <dt className="text-vn-muted">Signed in as</dt>
            <dd className="m-0 break-all text-vn-secondary">{session?.user.email ?? "—"}</dd>
          </dl>
          <p className="m-0 max-w-[68ch] leading-[1.7] text-vn-muted">
            Unsaved changes are kept in browser storage on this device for recovery when possible.
            Clearing browser data removes that recovery copy.
          </p>
          {recoveryError && (
            <Alert variant="destructive">
              <AlertDescription>{recoveryError}</AlertDescription>
            </Alert>
          )}
          <AlertDialogTrigger asChild>
            <Button className="self-start" variant="outline">
              Sign out
            </Button>
          </AlertDialogTrigger>
        </section>
      </div>
    </section>
  );
}

export default Settings;
