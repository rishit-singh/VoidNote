export async function assistantOperationId(input: {
  workspaceId: string;
  threadId: string;
  turnId: string;
  toolCallId: string;
  name: string;
}): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      "assistant-operation-v1",
      input.workspaceId,
      input.threadId,
      input.turnId,
      input.toolCallId,
      input.name,
    ]),
  );

  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 16);

  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
