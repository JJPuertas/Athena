import type { RestoreProblem, UnrestoredEmbeddedTerminal } from "./electron";

// While the restore dialog waits for a folder to come back (a drive being plugged in), how often it looks again.
export const restoreRetryIntervalMs = 3_000;

export type RestoreNoticeAgent = { id: string; title: string; reason: string };

// What the restore dialog says about the saved agents of a project that did not come back. They stay saved whatever
// the user picks: Retry tries again, Cancel keeps them for the next time the project is opened, Forget drops them.
export type RestoreNotice = {
  title: string;
  message: string;
  agents: RestoreNoticeAgent[];
  // Some agents wait for their folder: the dialog looks for it on its own and they come back when it is there.
  waitsForFolder: boolean;
};

export function restoreNotice(
  workspaceName: string,
  workspacePath: string,
  unrestored: readonly UnrestoredEmbeddedTerminal[],
): RestoreNotice {
  const count = unrestored.length;
  const one = count === 1;
  const waitsForFolder = unrestored.some((item) => item.problem === "workspace-unavailable");
  const title = waitsForFolder
    ? `${workspaceName} isn't available`
    : one ? `An agent in ${workspaceName} didn't come back` : `${count} agents in ${workspaceName} didn't come back`;
  const lead = waitsForFolder
    ? `Athena can't reach ${workspacePath}. If it's on a drive that isn't connected, connect it and ${one ? "its agent comes back on its own" : `its ${count} agents come back on their own`}.`
    : "Retry tries again.";
  const them = one ? "it" : "them";
  return {
    title,
    message: `${lead} Cancel keeps ${them} saved for the next time you open this project; Forget drops ${them}.`,
    agents: unrestored.map((item) => ({ id: item.id, title: item.title, reason: restoreProblemReason(item.problem, item.detail) })),
    waitsForFolder,
  };
}

export function restoreProblemReason(problem: RestoreProblem, detail: string | null): string {
  switch (problem) {
    case "workspace-unavailable":
      return "Waiting for the folder";
    case "session-missing":
      return "Its conversation no longer exists";
    case "launch-deferred":
      return detail ? `Not started: ${detail}` : "Not started";
    case "launch-failed":
      return detail ? `Couldn't start: ${detail}` : "Couldn't start";
  }
}

// Whether two restore reports name the same agents for the same reasons (a repeated check with no news).
export function sameUnrestored(
  left: readonly UnrestoredEmbeddedTerminal[],
  right: readonly UnrestoredEmbeddedTerminal[],
): boolean {
  return left.length === right.length && left.every((item, index) => {
    const other = right[index];
    return item.id === other.id && item.problem === other.problem && item.detail === other.detail && item.title === other.title;
  });
}
