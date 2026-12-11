// Settings › Dictation, as stored. Pure, so it runs in node tests; ui-preferences.ts reads and writes them.

export const dictationDeviceStorageKey = "context-workspace:dictationDevice";
export const dictationCorrectionsStorageKey = "context-workspace:dictationCorrections";

/** The microphone's device id, or null for the system default. */
export function parseDictationDevice(value: string | null): string | null {
  return value ? value : null;
}

/**
 * The corrections list: [heard, write] pairs, in the order they apply. Only pairs of two strings whose heard text
 * is not blank are kept; an empty write drops the heard words.
 */
export function parseDictationCorrections(value: string | null): [string, string][] {
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const pairs: [string, string][] = [];
  for (const pair of parsed) {
    if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string" && pair[0].trim() !== "") {
      pairs.push([pair[0], pair[1]]);
    }
  }
  return pairs;
}

export function serializeDictationCorrections(list: [string, string][]): string {
  return JSON.stringify(list);
}
