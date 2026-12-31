import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** A connection nothing refers to is closed by the garbage collector, and its lock would go with it. */
const held = new Set<Database>();

/**
 * Takes the lock at `path`; returns what releases it, or undefined at once when another holder has it. It is
 * an SQLite transaction because the system drops that with its process: there is no stale lock to clear.
 */
export const takeLock = (path: string): (() => void) | undefined => {
  mkdirSync(dirname(path), { recursive: true });
  const lock = new Database(path);
  try {
    lock.exec("PRAGMA busy_timeout = 0");
    lock.exec("BEGIN EXCLUSIVE");
    held.add(lock);
    return () => {
      held.delete(lock);
      lock.close();
    };
  } catch (error) {
    lock.close();
    if (String((error as { code?: unknown }).code).startsWith("SQLITE_BUSY")) return undefined;
    throw error;
  }
};
