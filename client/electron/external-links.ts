import os from "node:os";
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
