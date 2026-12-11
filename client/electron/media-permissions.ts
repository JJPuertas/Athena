// Only `media` is restricted: the app may use the microphone, from its own page, and nothing else that media
// covers. Every other permission returns null, which main.ts answers with true, as Electron does with no handler.
// Kept free of any `electron` import so it can be unit tested in plain Node.

function pageKey(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // Hash and query never tell one page from another.
  if (url.protocol === "file:") {
    let pathname = url.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // Keep the raw path; it will not match.
    }
    return `file:${pathname.toLowerCase()}`;
  }
  if (url.protocol === "http:" || url.protocol === "https:") return `${url.origin}${url.pathname}`;
  return null;
}

function isAppPage(requestingUrl: string | undefined, appUrl: string): boolean {
  const requested = pageKey(requestingUrl);
  return requested !== null && requested === pageKey(appUrl);
}

// The permission check may report only the origin of the page: `file:///` or `file://` for a file page.
function isAppOrigin(origin: string, appUrl: string): boolean {
  let app: URL;
  try {
    app = new URL(appUrl);
  } catch {
    return false;
  }
  if (app.protocol === "file:") return /^file:\/\/\/?$/i.test(origin);
  try {
    return new URL(origin).origin === app.origin;
  } catch {
    return false;
  }
}

export function isAllowedMediaRequest(
  permission: string,
  details: { mediaTypes?: string[]; requestingUrl?: string; isMainFrame?: boolean },
  appUrl: string,
): boolean | null {
  if (permission !== "media") return null;
  const types = details.mediaTypes;
  if (!Array.isArray(types) || types.length !== 1 || types[0] !== "audio") return false;
  return details.isMainFrame === true && isAppPage(details.requestingUrl, appUrl);
}

export function isAllowedMediaCheck(
  permission: string,
  requestingOrigin: string,
  details: { mediaType?: string; requestingUrl?: string; isMainFrame?: boolean },
  appUrl: string,
): boolean | null {
  if (permission !== "media") return null;
  if (details.mediaType !== "audio" || details.isMainFrame !== true) return false;
  return details.requestingUrl ? isAppPage(details.requestingUrl, appUrl) : isAppOrigin(requestingOrigin, appUrl);
}

/**
 * Chromium switches for a live test with a recorded WAV as the microphone. `use-fake-ui-for-media-stream` is left
 * out on purpose: it would skip the permission handler these tests are meant to exercise.
 */
export function fakeAudioSwitches(env: NodeJS.ProcessEnv): Array<[string, string | undefined]> {
  const wav = env.ATHENA_FAKE_AUDIO_WAV;
  if (!wav) return [];
  return [
    ["use-fake-device-for-media-stream", undefined],
    ["use-file-for-fake-audio-capture", wav],
  ];
}
