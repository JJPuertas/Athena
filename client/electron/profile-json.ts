import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Reads used to update an existing profile must distinguish an absent file from
// a transient read error. A new snapshot is safe only in the former case.
export function readProfileJson(file: string, forUpdate: boolean, valid: (value: unknown) => boolean): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (forUpdate && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    value = null;
  }
  // Keep the original bytes before replacing an invalid or partially readable
  // file. If the backup fails, the caller must leave the original in place.
  if (forUpdate && !valid(value)) {
    const { dir, name, ext } = path.parse(file);
    const backup = path.join(dir, name + ".invalid-" + randomUUID() + ext);
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  }
  return value;
}

// A failed write must never truncate the last valid snapshot.
export function writeProfileJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
