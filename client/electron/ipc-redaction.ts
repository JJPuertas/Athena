// Channels whose string arguments are what the user types, pastes, copies or dictates. The IPC breadcrumb file
// records only their size. Kept free of any `electron` import so it can be unit tested in plain Node.
export const IPC_REDACTED_STRING_CHANNELS: ReadonlySet<string> = new Set([
  "embeddedTerminal:write",
  "embeddedTerminal:submitDictation",
  "clipboard:writeText",
  "shell:resolvePaths",
  "shell:revealPath",
]);

export function isRedactedIpcChannel(channel: string): boolean {
  return IPC_REDACTED_STRING_CHANNELS.has(channel);
}
