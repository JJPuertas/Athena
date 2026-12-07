// Links in a pane's terminal: finding the addresses printed as plain text, and deciding what a link may open.
// Kept apart from the terminal itself so it can be tested without a browser.

export type TerminalLinkCell = { getChars: () => string; getWidth: () => number };
export type TerminalLinkLine = {
  /** True when this row continues the row above it: the terminal wrapped one long line. */
  isWrapped: boolean;
  length: number;
  getCell: (x: number) => TerminalLinkCell | undefined;
};
export type TerminalLinkBuffer = { getLine: (y: number) => TerminalLinkLine | undefined };
/** Positions are 1-based, as the terminal's link ranges are. */
export type TerminalUrlMatch = {
  url: string;
  start: { x: number; y: number };
  end: { x: number; y: number };
};

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
// How far a wrapped line is followed up and down from the row asked about. An address never needs more.
const MAX_WRAPPED_ROWS = 64;

/**
 * The web addresses that touch row `lineNumber` (1-based). A line too long for the pane is wrapped over several
 * rows; they are read as the one line they are, so an address is found whole from any of its rows. Looking at
 * one row at a time used to cut such an address at the pane's edge and open the wrong page.
 */
export function findTerminalUrls(buffer: TerminalLinkBuffer, lineNumber: number): TerminalUrlMatch[] {
  const row = lineNumber - 1;
  if (!buffer.getLine(row)) return [];
  let first = row;
  while (first > 0 && row - first < MAX_WRAPPED_ROWS && buffer.getLine(first)?.isWrapped) first -= 1;
  let last = row;
  while (last - row < MAX_WRAPPED_ROWS && buffer.getLine(last + 1)?.isWrapped) last += 1;

  // The text of the whole line, and the cell each of its UTF-16 units sits in: a double-width character is one
  // unit over two cells, an emoji two units in one.
  let text = "";
  const cells: Array<{ x: number; y: number }> = [];
  for (let y = first; y <= last; y += 1) {
    const line = buffer.getLine(y);
    if (!line) break;
    for (let x = 0; x < line.length; x += 1) {
      const cell = line.getCell(x);
      if (!cell) break;
      if (cell.getWidth() === 0) continue;
      const chars = cell.getChars() || " ";
      for (let unit = 0; unit < chars.length; unit += 1) cells.push({ x: x + 1, y: y + 1 });
      text += chars;
    }
  }

  const matches: TerminalUrlMatch[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimTerminalUrl(match[0]);
    if (!url || match.index === undefined) continue;
    const start = cells[match.index];
    const end = cells[match.index + url.length - 1];
    if (!start || !end || start.y > lineNumber || end.y < lineNumber) continue;
    matches.push({ url, start: { ...start }, end: { ...end } });
  }
  return matches;
}

function trimTerminalUrl(value: string): string {
  let trimmed = value.replace(/[.,;:!?]+$/g, "");
  while (/[)\]}]$/.test(trimmed) && hasUnmatchedClosingBracket(trimmed)) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function hasUnmatchedClosingBracket(value: string): boolean {
  const last = value.at(-1);
  if (!last) return false;
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const opener = pairs[last];
  if (!opener) return false;
  return countChars(value, last) > countChars(value, opener);
}

function countChars(value: string, char: string): number {
  return Array.from(value).filter((item) => item === char).length;
}

/**
 * What a link may do. Agents embed links whose address the user never sees, so only two kinds are followed: a
 * web address opens in the browser, and a file is shown in its folder (never opened, which could run it).
 */
export function terminalLinkTarget(address: string): { kind: "web" | "file"; url: string } | null {
  const url = address.trim();
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return null;
  }
  if (protocol === "http:" || protocol === "https:") return { kind: "web", url };
  if (protocol === "file:") return { kind: "file", url };
  return null;
}
