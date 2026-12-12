import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

// The message store lives under os.homedir(); point it at a throwaway home
// before the module under test ever resolves the path.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "athena-message-queue-"));
const previousHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home;
process.env.USERPROFILE = home;

const {
  QUEUED_MESSAGE_MAX_AGE_MS,
  agentMessageStatus,
  createAgentMessage,
  expireQueuedAgentMessages,
  flushAgentMessages,
  listAgentMessages,
} = await import("../dist-electron/agent-messages.js");

const WORKSPACE = path.join(home, "demo");

after(() => {
  flushAgentMessages();
  for (const [key, value] of Object.entries(previousHome)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

function queue(terminalId, text, extra = {}) {
  return createAgentMessage({ workspace: WORKSPACE, to: "claude#1", toTerminalId: terminalId, text, source: "test", status: "queued", ...extra });
}

function find(id) {
  return listAgentMessages(null, 500).find((message) => message.id === id);
}

test("an ordinary queued message still expires after two minutes", () => {
  assert.equal(QUEUED_MESSAGE_MAX_AGE_MS, 120_000);
  const message = queue("pane-a", "ordinary");
  const sentAt = Date.parse(message.at);
  assert.equal(Object.hasOwn(message, "waitWhileTargetRuns"), false, "ordinary messages keep their shape");

  expireQueuedAgentMessages("pane-a", sentAt + 60_000);
  assert.equal(find(message.id).status, "queued");

  expireQueuedAgentMessages("pane-a", sentAt + QUEUED_MESSAGE_MAX_AGE_MS + 1);
  const expired = find(message.id);
  assert.equal(expired.status, "failed");
  assert.equal(expired.error, "Timed out waiting for the target terminal to become idle.");
});

test("a message that waits while its target runs outlives two minutes", () => {
  const ordinary = queue("pane-b", "ordinary");
  const patient = queue("pane-b", "reply ready", { waitWhileTargetRuns: true });
  assert.equal(patient.waitWhileTargetRuns, true);
  const sentAt = Date.parse(patient.at);

  expireQueuedAgentMessages("pane-b", sentAt + 60 * 60_000);
  assert.equal(find(ordinary.id).status, "failed");
  assert.equal(find(patient.id).status, "queued");
  assert.equal(agentMessageStatus(patient.id), "queued");
  assert.equal(agentMessageStatus("missing"), null);
});

test("interrupted injection is uncertain, only a queued envelope is known to have failed before writing", async () => {
  const { expireInFlightAgentMessages, updateAgentMessageStatus } = await import("../dist-electron/agent-messages.js");
  const waiting = queue("pane-c", "one");
  const writing = queue("pane-c", "two");
  updateAgentMessageStatus(writing.id, "injecting");
  expireInFlightAgentMessages("Restart");
  assert.equal(agentMessageStatus(waiting.id), "failed");
  assert.equal(agentMessageStatus(writing.id), "uncertain");
  assert.deepEqual((await import("../dist-electron/agent-messages.js")).queuedAgentMessagesForTerminal("pane-c"), []);
});
