import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SAFE_EXTERNAL_PROTOCOLS = new Set(["http:", "https:"]);

export function normalizeExternalUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  try {
    const url = new URL(trimmed);
    if (!SAFE_EXTERNAL_PROTOCOLS.has(url.protocol)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * The local path a `file:` link names, or null. Agents embed such links for the files they touch. A link that
 * names another machine is a network path and is refused; the machine's own name, which terminals put in these
 * links, is this machine.
 */
export function localPathFromFileUrl(
  value: string,
  hostname: string = os.hostname(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "file:") return null;
  const named = url.hostname.toLowerCase();
  if (named && named !== "localhost" && named !== hostname.toLowerCase()) return null;
  url.hostname = "";
  try {
    return fileURLToPath(url, { windows: platform === "win32" });
  } catch {
    return null;
  }
}

/**
 * The local path a text in a pane names, or null: as it is when absolute, inside the pane's workspace when not.
 * Only a path on a local drive is ever looked at. A network path would make the machine knock on a server, and
 * the text comes from whatever the agent printed.
 */
export function resolveLocalPath(workspace: string, candidate: string, platform: NodeJS.Platform = process.platform): string | null {
  if (typeof candidate !== "string" || !candidate.trim() || candidate.length > 400 || candidate.includes("\0")) return null;
  const flavour = platform === "win32" ? path.win32 : path.posix;
  const isLocal = (value: string) => (platform === "win32" ? /^[A-Za-z]:[\\/]/.test(value) : value.startsWith("/") && !value.startsWith("//"));
  const named = candidate.trim();
  if (flavour.isAbsolute(named) || /^[A-Za-z]:/.test(named)) {
    return isLocal(named) ? flavour.normalize(named) : null;
  }
  if (typeof workspace !== "string" || !isLocal(workspace)) return null;
  const resolved = flavour.resolve(workspace, named);
  return isLocal(resolved) ? resolved : null;
}
