/**
 * Tiny atomic JSON file helpers (write temp file in the same directory, then
 * rename — atomic on POSIX). Used by the feed poller, keeper state and
 * calibration logs so a kill mid-write never corrupts the file.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";

export function readJsonFile<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  const raw = readFileSync(path, "utf8");
  if (raw.trim() === "") return fallback;
  return JSON.parse(raw) as T;
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

/** Append one entry to a JSON-array file, atomically. */
export function appendJsonArray<T>(path: string, entry: T): void {
  const arr = readJsonFile<T[]>(path, []);
  if (!Array.isArray(arr)) throw new Error(`${path} exists but is not a JSON array`);
  arr.push(entry);
  writeJsonAtomic(path, arr);
}
