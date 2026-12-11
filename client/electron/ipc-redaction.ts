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

/** What the breadcrumb file keeps of a call's arguments: sizes for redacted channels, a short preview otherwise. */
export function summarizeIpcArgs(args: unknown[], redactStrings = false): unknown[] {
  return args.map((arg) => {
    if (typeof arg === "string") {
      return redactStrings
        ? { type: "string", length: arg.length }
        : { type: "string", length: arg.length, preview: arg.slice(0, 80) };
    }
    if (typeof arg === "number" || typeof arg === "boolean" || arg == null) return arg;
    if (Array.isArray(arg)) return { type: "array", length: arg.length };
    if (typeof arg === "object") return { type: "object", keys: Object.keys(arg).slice(0, 20) };
    return { type: typeof arg };
  });
}
