// The one list of every place a project's data is kept in the browser.
// Deleting a project, exporting a backup and importing one all read this list,
// so a delete removes exactly what a backup carries. A new per-project key must
// be added here.

import { get, del, keys } from "idb-keyval";
import { DRAFT_PREFIX } from "./external-drafting/uploads";
import { CACHE_PREFIX } from "./form-schema/docx-markdown-cache";
import { FILE_PREFIX, SCHEMA_PREFIX } from "./form-schema/storage";
import { WORKSPACE_PREFIX } from "./form-schema/workspace-state";
import { STORAGE_KEYS } from "./types";

export const APP_KEY_PREFIX = "grant-suite-";

export interface SavedFile {
  type: string;
  base64: string;
}

export interface StoredEntry {
  key: string;
  value: unknown;
  /** The entry's `blob`, which JSON cannot hold. */
  file?: SavedFile;
}

/** Everything of a project except its record, progress and saved documents. */
export interface SavedWork {
  entries: Record<string, string>;
  stored: StoredEntry[];
}

export interface RestorableWork {
  entries: Record<string, string>;
  stored: Array<{ key: string; value: unknown }>;
}

// ─── Which keys belong to a project ─────────────────────────────────────────

function isProjectLocalKey(projectId: string, key: string): boolean {
  return (
    key === `${STORAGE_KEYS.PROGRESS_PREFIX}${projectId}` ||
    key === `grant-suite-gate-results-${projectId}` ||
    key === `grant-suite-import-shown-${projectId}` ||
    key.startsWith(`grant-suite-executor-${projectId}-`) ||
    key.startsWith(`grant-suite-wizard-${projectId}-`) ||
    (/^grant-suite-phase\d+-/.test(key) && key.endsWith(`-${projectId}`))
  );
}

function isProjectDocumentKey(projectId: string, key: string): boolean {
  return key.startsWith(`${STORAGE_KEYS.DOCUMENTS_PREFIX}${projectId}/`);
}

function isProjectFileKey(projectId: string, key: string): boolean {
  return (
    key.startsWith(`${DRAFT_PREFIX}${projectId}:`) ||
    key.startsWith(`${FILE_PREFIX}${projectId}:`)
  );
}

function isProjectStoredKey(projectId: string, key: string): boolean {
  return (
    isProjectFileKey(projectId, key) ||
    key === `${SCHEMA_PREFIX}${projectId}` ||
    key === `${WORKSPACE_PREFIX}${projectId}` ||
    key.startsWith(`${CACHE_PREFIX}${projectId}:`)
  );
}

export function isCompletedDraftKey(key: string): boolean {
  return key.startsWith(DRAFT_PREFIX);
}

function listLocalKeys(projectId: string): string[] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(
    (key): key is string => key !== null && isProjectLocalKey(projectId, key),
  );
}

async function listStoredKeys(matches: (key: string) => boolean): Promise<string[]> {
  const allKeys = await keys();
  return allKeys.filter((key): key is string => typeof key === "string" && matches(key));
}

// ─── Delete ─────────────────────────────────────────────────────────────────

export async function removeStoredKeys(matches: (key: string) => boolean): Promise<void> {
  for (const key of await listStoredKeys(matches)) {
    await del(key);
  }
}

export async function removeProjectData(projectId: string): Promise<void> {
  await removeStoredKeys(
    (key) => isProjectDocumentKey(projectId, key) || isProjectStoredKey(projectId, key),
  );
  listLocalKeys(projectId).forEach((key) => localStorage.removeItem(key));
}

// ─── Files as text ──────────────────────────────────────────────────────────

function encodeFile(blob: Blob): Promise<SavedFile> {
  // Some browsers give an empty file a data URL without a comma.
  if (blob.size === 0) return Promise.resolve({ type: blob.type, base64: "" });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      resolve({ type: blob.type, base64: dataUrl.slice(dataUrl.indexOf(",") + 1) });
    };
    reader.onerror = () => reject(reader.error ?? new Error("A saved file could not be read."));
    reader.readAsDataURL(blob);
  });
}

function decodeFile(file: unknown): Blob {
  const { type, base64 } = (file ?? {}) as Partial<SavedFile>;
  if (typeof type !== "string" || typeof base64 !== "string") {
    throw new Error("Backup contains a damaged file.");
  }
  try {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    return new Blob([bytes], { type });
  } catch {
    throw new Error("Backup contains a damaged file.");
  }
}

// ─── Backup ─────────────────────────────────────────────────────────────────

async function toStoredEntry(key: string): Promise<StoredEntry> {
  const value = await get<unknown>(key);
  if (isRecord(value) && value.blob instanceof Blob) {
    const { blob, ...rest } = value;
    return { key, value: rest, file: await encodeFile(blob as Blob) };
  }
  return { key, value };
}

export async function collectSavedWork(projectId: string): Promise<SavedWork> {
  const progressKey = `${STORAGE_KEYS.PROGRESS_PREFIX}${projectId}`;
  const entries = Object.fromEntries(
    listLocalKeys(projectId)
      .filter((key) => key !== progressKey)
      .map((key) => [key, localStorage.getItem(key) ?? ""]),
  );
  const storedKeys = await listStoredKeys((key) => isProjectStoredKey(projectId, key));
  const stored: StoredEntry[] = [];
  for (const key of storedKeys) {
    stored.push(await toStoredEntry(key));
  }
  return { entries, stored };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredEntry(projectId: string, entry: unknown): { key: string; value: unknown } {
  if (!isRecord(entry) || typeof entry.key !== "string" || !isProjectStoredKey(projectId, entry.key)) {
    throw new Error("Backup contains saved work that does not belong to its project.");
  }
  if (!isProjectFileKey(projectId, entry.key)) {
    return { key: entry.key, value: entry.value };
  }
  if (!isRecord(entry.value)) {
    throw new Error("Backup contains a damaged file.");
  }
  return { key: entry.key, value: { ...entry.value, blob: decodeFile(entry.file) } };
}

/** Checks the saved work of one project in a backup file before anything is written. */
export function parseSavedWork(projectId: string, value: unknown): RestorableWork {
  if (!isRecord(value)) return { entries: {}, stored: [] };
  const entries = isRecord(value.entries) ? value.entries : {};
  for (const [key, text] of Object.entries(entries)) {
    if (typeof text !== "string" || !isProjectLocalKey(projectId, key)) {
      throw new Error("Backup contains saved work that does not belong to its project.");
    }
  }
  const stored = Array.isArray(value.stored) ? value.stored : [];
  return {
    entries: entries as Record<string, string>,
    stored: stored.map((entry) => parseStoredEntry(projectId, entry)),
  };
}
