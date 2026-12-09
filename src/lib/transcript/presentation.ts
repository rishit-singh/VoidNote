import type { CorrectedTurn } from "../../contracts/transcript-corrections";

export function transcriptTimestamp(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60)
    .toString()
    .padStart(2, "0");
  if (minutes < 60) return `${minutes}:${remainder}`;
  return `${Math.floor(minutes / 60)}:${(minutes % 60).toString().padStart(2, "0")}:${remainder}`;
}

export function transcriptSpeaker(
  turn: Pick<CorrectedTurn, "assignment" | "personName" | "speakerLabel">,
): string {
  switch (turn.assignment.kind) {
    case "unknown":
      return "Unknown speaker";
    case "person":
      return turn.personName ?? "Speaker";
    case "unassigned":
      return turn.speakerLabel.replace(
        /^SPEAKER_0*(\d+)$/i,
        (_, number: string) => `Speaker ${Number(number) + 1}`,
      );
  }
}
