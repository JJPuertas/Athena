import * as path from "node:path";
import { app } from "electron";
import { readProfileJson, writeProfileJson } from "./profile-json.js";

type Preferences = Record<string, string>;

function preferencesPath(): string {
  return path.join(app.getPath("userData"), "athena-preferences.json");
}

function readPreferencesFile(forUpdate = false): Preferences {
  const parsed = readProfileJson(preferencesPath(), forUpdate, (value) =>
    !!value && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).every((item) => typeof item === "string"),
  );
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export function getPreferences(): Preferences {
  return readPreferencesFile();
}

export function setPreference(key: string, value: string): Preferences {
  const trimmedKey = key.trim();
  if (!trimmedKey) throw new Error("Preference key cannot be empty.");
  const preferences = readPreferencesFile(true);
  preferences[trimmedKey] = value;
  writeProfileJson(preferencesPath(), preferences);
  return preferences;
}
