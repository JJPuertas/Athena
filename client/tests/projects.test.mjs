import assert from "node:assert/strict";
import test from "node:test";

import {
  knownWorkspace,
  maxProjects,
  parseProjectCatalog,
  recordProjectOpened,
  removeProject,
  renameProject,
  seedProjectCatalog,
  serializeProjectCatalog,
  sortProjects,
} from "../src/projects.ts";

const athena = { nativePath: "D:\\Work\\Athena", wslPath: "/mnt/d/Work/Athena", displayPath: "D:\\Work\\Athena" };
const website = { nativePath: "C:\\Work\\Website", wslPath: null, displayPath: "C:\\Work\\Website" };
const notes = { nativePath: "/home/dev/notes", wslPath: null, displayPath: "/home/dev/notes" };

const monday = "2026-11-30T09:00:00.000Z";
const tuesday = "2026-12-01T09:00:00.000Z";
const friday = "2026-12-04T09:00:00.000Z";

test("seeding keeps every open workspace once, in order, with no open time", () => {
  const sameFolderOtherSpelling = { ...athena, nativePath: "d:/work/athena/" };
  assert.deepEqual(seedProjectCatalog([athena, website, sameFolderOtherSpelling, notes]), [
    { workspace: athena, lastOpenedAt: null },
    { workspace: website, lastOpenedAt: null },
    { workspace: notes, lastOpenedAt: null },
  ]);
  assert.deepEqual(seedProjectCatalog([]), []);
});

test("opening a project moves it to the front and stamps the time", () => {
  const catalog = seedProjectCatalog([athena, website]);
  const opened = recordProjectOpened(catalog, website, friday);
  assert.deepEqual(opened, [
    { workspace: website, lastOpenedAt: friday },
    { workspace: athena, lastOpenedAt: null },
  ]);
  // The input is never mutated.
  assert.deepEqual(catalog, seedProjectCatalog([athena, website]));
});

test("opening a new folder adds it to the catalog", () => {
  const opened = recordProjectOpened(seedProjectCatalog([athena]), notes, tuesday);
  assert.deepEqual(opened.map((entry) => entry.workspace.nativePath), [notes.nativePath, athena.nativePath]);
  assert.equal(opened[0].lastOpenedAt, tuesday);
});

test("opening a renamed project keeps its name but takes the fresh paths", () => {
  const renamed = renameProject(seedProjectCatalog([athena]), athena, "Athena fork");
  const fresh = { ...athena, wslPath: null };
  const [entry] = recordProjectOpened(renamed, fresh, friday);
  assert.deepEqual(entry.workspace, { ...fresh, displayPath: "Athena fork" });
});

test("known workspaces come back with the name the user gave them", () => {
  const catalog = renameProject(seedProjectCatalog([athena, website]), website, "Company website");
  const fromDialog = { ...website };
  assert.deepEqual(knownWorkspace(catalog, fromDialog), { ...website, displayPath: "Company website" });
  assert.equal(knownWorkspace(catalog, notes), notes);
  assert.equal(knownWorkspace(catalog, athena), athena);
});

test("renaming touches only the matching project", () => {
  const catalog = recordProjectOpened(seedProjectCatalog([athena, website]), athena, monday);
  const renamed = renameProject(catalog, { ...website, nativePath: "c:/work/website" }, "Website");
  assert.equal(renamed[1].workspace.displayPath, "Website");
  assert.equal(renamed[0], catalog[0]);
  assert.equal(renamed[1].lastOpenedAt, null);
  assert.equal(renameProject(catalog, notes, "Nope"), catalog);
});

test("removing a project drops it and leaves the rest alone", () => {
  const catalog = seedProjectCatalog([athena, website, notes]);
  assert.deepEqual(removeProject(catalog, { ...website, nativePath: "C:/Work/Website/" }).map((entry) => entry.workspace), [athena, notes]);
  assert.equal(removeProject(catalog, { ...notes, nativePath: "/somewhere/else" }), catalog);
});

test("the catalog is capped, dropping the least recently opened", () => {
  let catalog = [];
  for (let index = 0; index < maxProjects + 5; index += 1) {
    const folder = { nativePath: `C:\\p\\${index}`, wslPath: null, displayPath: `C:\\p\\${index}` };
    catalog = recordProjectOpened(catalog, folder, new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString());
  }
  assert.equal(catalog.length, maxProjects);
  assert.equal(catalog[0].workspace.nativePath, `C:\\p\\${maxProjects + 4}`);
  assert.equal(catalog.at(-1).workspace.nativePath, "C:\\p\\5");
});

test("sorting puts the most recently opened first and unknown times last, keeping their order", () => {
  const catalog = [
    { workspace: notes, lastOpenedAt: null },
    { workspace: athena, lastOpenedAt: monday },
    { workspace: website, lastOpenedAt: friday },
    { workspace: { ...notes, nativePath: "/srv/other" }, lastOpenedAt: null },
  ];
  assert.deepEqual(sortProjects(catalog).map((entry) => entry.workspace.nativePath), [
    website.nativePath,
    athena.nativePath,
    notes.nativePath,
    "/srv/other",
  ]);
  assert.deepEqual(catalog[0].workspace, notes);
});

test("the stored catalog round-trips", () => {
  const catalog = recordProjectOpened(seedProjectCatalog([athena, website, notes]), notes, tuesday);
  assert.deepEqual(parseProjectCatalog(serializeProjectCatalog(catalog)), catalog);
  assert.deepEqual(parseProjectCatalog("[]"), []);
});

test("a missing or unusable stored catalog reads as null, so the caller seeds it", () => {
  assert.equal(parseProjectCatalog(null), null);
  assert.equal(parseProjectCatalog(""), null);
  assert.equal(parseProjectCatalog("{not json"), null);
  assert.equal(parseProjectCatalog("{\"workspace\":{}}"), null);
  assert.equal(parseProjectCatalog("42"), null);
  assert.equal(parseProjectCatalog("null"), null);
  assert.equal(parseProjectCatalog(JSON.stringify([null, 3, "x", { workspace: { nativePath: 7 } }])), null);
});

test("damaged entries are dropped and the good ones kept", () => {
  const stored = JSON.stringify([
    { workspace: athena, lastOpenedAt: friday },
    { workspace: { nativePath: "", wslPath: null, displayPath: "" }, lastOpenedAt: null },
    { workspace: { nativePath: "C:\\x", displayPath: 3 }, lastOpenedAt: null },
    { workspace: website, lastOpenedAt: "not a date" },
    { workspace: { nativePath: "C:\\no-wsl", displayPath: "C:\\no-wsl" }, lastOpenedAt: 12 },
    { workspace: { ...athena, displayPath: "Duplicate" }, lastOpenedAt: monday },
    "junk",
  ]);
  assert.deepEqual(parseProjectCatalog(stored), [
    { workspace: athena, lastOpenedAt: friday },
    { workspace: website, lastOpenedAt: null },
    { workspace: { nativePath: "C:\\no-wsl", wslPath: null, displayPath: "C:\\no-wsl" }, lastOpenedAt: null },
  ]);
});

test("a stored catalog longer than the cap is cut on read", () => {
  const stored = Array.from({ length: maxProjects + 3 }, (_, index) => ({
    workspace: { nativePath: `C:\\p\\${index}`, wslPath: null, displayPath: `C:\\p\\${index}` },
    lastOpenedAt: null,
  }));
  assert.equal(parseProjectCatalog(JSON.stringify(stored)).length, maxProjects);
});
