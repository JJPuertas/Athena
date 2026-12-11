import assert from "node:assert/strict";
import test from "node:test";

import {
  dictationCorrectionsStorageKey,
  dictationDeviceStorageKey,
  parseDictationCorrections,
  parseDictationDevice,
  serializeDictationCorrections,
} from "../src/voice/dictation-preferences.ts";

test("the dictation settings keep their storage keys", () => {
  assert.equal(dictationDeviceStorageKey, "context-workspace:dictationDevice");
  assert.equal(dictationCorrectionsStorageKey, "context-workspace:dictationCorrections");
});

test("corrections parse only well-formed pairs", () => {
  assert.deepEqual(parseDictationCorrections('[["a","b"],["","x"],["c"],5]'), [["a", "b"]]);
  assert.deepEqual(parseDictationCorrections("nope"), []);
});

test("corrections need a heard text that is not blank, and two strings exactly", () => {
  assert.deepEqual(parseDictationCorrections(null), []);
  assert.deepEqual(parseDictationCorrections(""), []);
  assert.deepEqual(parseDictationCorrections('{"a":"b"}'), []);
  assert.deepEqual(parseDictationCorrections('[["  ","x"],["a","b","c"],["a",1],[null,"b"],"ab"]'), []);
  // An empty replacement is allowed: the heard words are then dropped.
  assert.deepEqual(parseDictationCorrections('[["eh",""],["clod","Claude"]]'), [["eh", ""], ["clod", "Claude"]]);
});

test("corrections survive a round trip in order", () => {
  const list = [["clod", "Claude"], ["get hub", "GitHub"]];
  assert.deepEqual(parseDictationCorrections(serializeDictationCorrections(list)), list);
});

test("the microphone is a device id, or the system default", () => {
  assert.equal(parseDictationDevice("abc123"), "abc123");
  assert.equal(parseDictationDevice(""), null);
  assert.equal(parseDictationDevice(null), null);
});
