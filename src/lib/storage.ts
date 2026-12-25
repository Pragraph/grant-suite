import { get, set, del, keys } from "idb-keyval";
import { nanoid } from "nanoid";
import type {
  Project,
  Document,
  PhaseProgress,
  AppSettings,
  StepStatus,
} from "./types";
import { STORAGE_KEYS } from "./types";
import {
  APP_KEY_PREFIX,
  collectSavedWork,
  parseSavedWork,
  removeProjectData,
  removeStoredKeys,
  type RestorableWork,
  type SavedWork,
} from "./project-data";

// ─── Helpers ────────────────────────────────────────────────────────────────

function readJSON<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  localStorage.setItem(key, JSON.stringify(value));
}

// ─── Default settings ───────────────────────────────────────────────────────

const DEFAULT_SETTINGS: AppSettings = {
  theme: "dark",
  sidebarCollapsed: false,
  defaultExportFormat: "md",
};

// Version 2 adds `savedWork`: finished drafts, prompts, form inputs and form
// files. Version 1 files do not have it and are still read.
const BACKUP_VERSION = 2;

interface ImportData {
  projects: Project[];
  /** Null when the file is a backup of one project, which carries no settings. */
  settings: AppSettings | null;
  progress: Record<string, PhaseProgress>;
  documents: Record<string, Document[]>;
  savedWork: Record<string, RestorableWork>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertProject(value: unknown): Project {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.title !== "string") {
    throw new Error("Backup contains an invalid project entry.");
  }
  return value as unknown as Project;
}

function assertSettings(value: unknown): AppSettings {
  if (!isRecord(value)) return DEFAULT_SETTINGS;
  const theme = value.theme === "light" || value.theme === "dark" || value.theme === "system"
    ? value.theme
    : DEFAULT_SETTINGS.theme;
  const defaultExportFormat = value.defaultExportFormat === "docx" ? "docx" : "md";
  return {
    theme,
    sidebarCollapsed:
      typeof value.sidebarCollapsed === "boolean"
        ? value.sidebarCollapsed
        : DEFAULT_SETTINGS.sidebarCollapsed,
    defaultExportFormat,
  };
}

function assertProgressMap(value: unknown): Record<string, PhaseProgress> {
  if (!isRecord(value)) return {};
  return value as Record<string, PhaseProgress>;
}

function assertDocument(value: unknown): Document {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.projectId !== "string" ||
    typeof value.canonicalName !== "string" ||
    typeof value.content !== "string"
  ) {
    throw new Error("Backup contains an invalid document entry.");
  }
  return {
    ...value,
    name: typeof value.name === "string" ? value.name : value.canonicalName,
    format: "md",
    version: typeof value.version === "number" ? value.version : 1,
    isCurrent: typeof value.isCurrent === "boolean" ? value.isCurrent : true,
    wordCount: typeof value.wordCount === "number" ? value.wordCount : 0,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : new Date().toISOString(),
  } as Document;
}

function assertDocumentMap(value: unknown): Record<string, Document[]> {
  if (!isRecord(value)) return {};
  const documentMap: Record<string, Document[]> = {};
  for (const [projectId, docs] of Object.entries(value)) {
    if (!Array.isArray(docs)) {
      throw new Error(`Backup documents for project ${projectId} must be an array.`);
    }
    documentMap[projectId] = docs.map(assertDocument);
  }
  return documentMap;
}

function parseSavedWorkMap(
  projects: Project[],
  value: unknown,
): Record<string, RestorableWork> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    projects.map((project) => [project.id, parseSavedWork(project.id, value[project.id])]),
  );
}

function parseImportData(json: string): ImportData {
  const parsed = JSON.parse(json) as unknown;
  if (!isRecord(parsed)) {
    throw new Error("Backup file must contain a JSON object.");
  }

  if ("project" in parsed) {
    const project = assertProject(parsed.project);
    return {
      projects: [project],
      settings: null,
      progress: parsed.progress ? { [project.id]: parsed.progress as PhaseProgress } : {},
      documents: {
        [project.id]: Array.isArray(parsed.documents)
          ? parsed.documents.map(assertDocument)
          : [],
      },
      savedWork: parseSavedWorkMap([project], parsed.savedWork),
    };
  }

  if (!Array.isArray(parsed.projects)) {
    throw new Error("Backup file must include a projects array.");
  }

  const projects = parsed.projects.map(assertProject);
  return {
    projects,
    settings: assertSettings(parsed.settings),
    progress: assertProgressMap(parsed.progress),
    documents: assertDocumentMap(parsed.documents),
    savedWork: parseSavedWorkMap(projects, parsed.savedWork),
  };
}

// ─── Storage Service ────────────────────────────────────────────────────────

export const storage = {
  // ── Projects (localStorage — small metadata) ───────────────────────────

  getProjects(): Project[] {
    return readJSON<Project[]>(STORAGE_KEYS.PROJECTS, []);
  },

  getProject(id: string): Project | null {
    return this.getProjects().find((p) => p.id === id) ?? null;
  },

  saveProject(project: Project): void {
    const projects = this.getProjects();
    const idx = projects.findIndex((p) => p.id === project.id);
    if (idx >= 0) {
      projects[idx] = { ...project, updatedAt: new Date().toISOString() };
    } else {
      projects.push(project);
    }
    writeJSON(STORAGE_KEYS.PROJECTS, projects);
  },

  // The stored files go first: if that fails, the project stays listed and the
  // delete can be tried again.
  async deleteProject(id: string): Promise<void> {
    await removeProjectData(id);
    const projects = this.getProjects().filter((p) => p.id !== id);
    writeJSON(STORAGE_KEYS.PROJECTS, projects);
  },

  // ── Documents (IndexedDB — large content) ─────────────────────────────

  async getDocuments(projectId: string): Promise<Document[]> {
    const allKeys = await keys();
    const prefix = `${STORAGE_KEYS.DOCUMENTS_PREFIX}${projectId}/`;
    const docKeys = allKeys.filter(
      (k) => typeof k === "string" && k.startsWith(prefix)
    );
    const docs: Document[] = [];
    for (const key of docKeys) {
      const doc = await get<Document>(key as string);
      if (doc) docs.push(doc);
    }
    return docs;
  },

  async getDocument(
    projectId: string,
    canonicalName: string
  ): Promise<Document | null> {
    const docs = await this.getDocuments(projectId);
    return (
      docs.find((d) => d.canonicalName === canonicalName && d.isCurrent) ?? null
    );
  },

  async saveDocument(projectId: string, doc: Document): Promise<void> {
    const history = await this.getDocumentHistory(projectId, doc.canonicalName);
    const nextVersion =
      Math.max(0, ...history.map((existing) => existing.version)) + 1;

    for (const existing of history) {
      if (existing.isCurrent && existing.id !== doc.id) {
        await this._setDocumentRaw(projectId, { ...existing, isCurrent: false });
      }
    }

    await this._setDocumentRaw(projectId, {
      ...doc,
      isCurrent: true,
      version: Math.max(doc.version, nextVersion),
    });
  },

  async _setDocumentRaw(projectId: string, doc: Document): Promise<void> {
    const key = `${STORAGE_KEYS.DOCUMENTS_PREFIX}${projectId}/${doc.id}`;
    await set(key, doc);
  },

  async getDocumentHistory(
    projectId: string,
    canonicalName: string
  ): Promise<Document[]> {
    const docs = await this.getDocuments(projectId);
    return docs
      .filter((d) => d.canonicalName === canonicalName)
      .sort((a, b) => b.version - a.version);
  },

  // Merging an older backup can bring back a version that was current then.
  async _keepNewestVersionCurrent(projectId: string): Promise<void> {
    const current = (await this.getDocuments(projectId))
      .filter((d) => d.isCurrent)
      .sort((a, b) => b.version - a.version || b.createdAt.localeCompare(a.createdAt));
    const seen = new Set<string>();
    for (const doc of current) {
      if (seen.has(doc.canonicalName)) {
        await this._setDocumentRaw(projectId, { ...doc, isCurrent: false });
      }
      seen.add(doc.canonicalName);
    }
  },

  // ── Phase Progress (localStorage) ─────────────────────────────────────

  getProgress(projectId: string): PhaseProgress {
    return readJSON<PhaseProgress>(
      STORAGE_KEYS.PROGRESS_PREFIX + projectId,
      { phases: {} }
    );
  },

  updateProgress(
    projectId: string,
    phase: number,
    step: number,
    status: StepStatus
  ): void {
    const progress = this.getProgress(projectId);
    if (!progress.phases[phase]) {
      progress.phases[phase] = { steps: {}, gateStatus: "not-checked" };
    }
    progress.phases[phase].steps[step] = status;
    writeJSON(STORAGE_KEYS.PROGRESS_PREFIX + projectId, progress);
  },

  // ── Settings (localStorage) ───────────────────────────────────────────

  getSettings(): AppSettings {
    return readJSON<AppSettings>(STORAGE_KEYS.SETTINGS, DEFAULT_SETTINGS);
  },

  saveSettings(settings: AppSettings): void {
    writeJSON(STORAGE_KEYS.SETTINGS, settings);
  },

  // ── Import / Export ───────────────────────────────────────────────────

  async exportAllData(): Promise<string> {
    const projects = this.getProjects();
    const settings = this.getSettings();

    const progress: Record<string, PhaseProgress> = {};
    const documents: Record<string, Document[]> = {};
    const savedWork: Record<string, SavedWork> = {};

    for (const project of projects) {
      progress[project.id] = this.getProgress(project.id);
      documents[project.id] = await this.getDocuments(project.id);
      savedWork[project.id] = await collectSavedWork(project.id);
    }

    return JSON.stringify(
      { version: BACKUP_VERSION, exportedAt: new Date().toISOString(), projects, settings, progress, documents, savedWork },
      null,
      2
    );
  },

  async exportProjectData(projectId: string): Promise<string> {
    const project = this.getProject(projectId);
    if (!project) throw new Error("This project was not found.");
    return JSON.stringify(
      {
        version: BACKUP_VERSION,
        exportedAt: new Date().toISOString(),
        project,
        documents: await this.getDocuments(projectId),
        progress: this.getProgress(projectId),
        savedWork: { [projectId]: await collectSavedWork(projectId) },
      },
      null,
      2
    );
  },

  validateImportData(json: string): ImportData {
    return parseImportData(json);
  },

  async importData(json: string): Promise<void> {
    const data = parseImportData(json);

    for (const [projectId, docs] of Object.entries(data.documents)) {
      for (const doc of docs) {
        await this._setDocumentRaw(projectId, doc);
      }
      await this._keepNewestVersionCurrent(projectId);
    }

    for (const work of Object.values(data.savedWork)) {
      for (const { key, value } of work.stored) {
        await set(key, value);
      }
      for (const [key, text] of Object.entries(work.entries)) {
        localStorage.setItem(key, text);
      }
    }

    for (const [projectId, progress] of Object.entries(data.progress)) {
      writeJSON(STORAGE_KEYS.PROGRESS_PREFIX + projectId, progress);
    }

    // Projects that are not in the file stay.
    const importedIds = new Set(data.projects.map((p) => p.id));
    const kept = this.getProjects().filter((p) => !importedIds.has(p.id));
    writeJSON(STORAGE_KEYS.PROJECTS, [...kept, ...data.projects]);
    if (data.settings) writeJSON(STORAGE_KEYS.SETTINGS, data.settings);
  },

  async clearAllData(): Promise<void> {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(APP_KEY_PREFIX)) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
    await removeStoredKeys((key) => key.startsWith(APP_KEY_PREFIX));
  },

  // ── Phase / Step Reset Helpers ────────────────────────────────────────

  async getDocumentsByPhase(
    projectId: string,
    phase: number,
  ): Promise<Document[]> {
    const docs = await this.getDocuments(projectId);
    return docs.filter((d) => d.phase === phase);
  },

  async deleteDocumentsByPhase(
    projectId: string,
    phase: number,
  ): Promise<void> {
    const allKeys = await keys();
    const prefix = `${STORAGE_KEYS.DOCUMENTS_PREFIX}${projectId}/`;
    for (const key of allKeys) {
      if (typeof key !== "string" || !key.startsWith(prefix)) continue;
      const doc = await get<Document>(key);
      if (doc && doc.phase === phase) {
        await del(key);
      }
    }
  },

  async deleteDocumentByCanonicalName(
    projectId: string,
    canonicalName: string,
  ): Promise<void> {
    const docs = await this.getDocumentHistory(projectId, canonicalName);
    for (const doc of docs) {
      const key = `${STORAGE_KEYS.DOCUMENTS_PREFIX}${projectId}/${doc.id}`;
      await del(key);
    }
  },

  resetPhaseLocalStorage(projectId: string, phase: number): void {
    if (typeof window === "undefined") return;

    const executorPrefix = `grant-suite-executor-${projectId}-${phase}-`;
    const wizardPrefix = `grant-suite-wizard-${projectId}-`; // Phase 1 methods
    const phasePrefix = `grant-suite-phase${phase}-`;
    const phaseSuffix = `-${projectId}`;

    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (key.startsWith(executorPrefix) || (phase === 1 && key.startsWith(wizardPrefix))) {
        keysToRemove.push(key);
      } else if (key.startsWith(phasePrefix) && key.endsWith(phaseSuffix)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }

    const gateKey = `grant-suite-gate-results-${projectId}`;
    try {
      const raw = localStorage.getItem(gateKey);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        delete parsed[String(phase)];
        if (Object.keys(parsed).length === 0) {
          localStorage.removeItem(gateKey);
        } else {
          localStorage.setItem(gateKey, JSON.stringify(parsed));
        }
      }
    } catch {
      localStorage.removeItem(gateKey);
    }
  },

  resetStepLocalStorage(projectId: string, phase: number, step: number): void {
    if (typeof window === "undefined") return;
    localStorage.removeItem(
      `grant-suite-executor-${projectId}-${phase}-${step}`,
    );
  },

  clearPhaseProgress(projectId: string, phase: number): void {
    const progress = this.getProgress(projectId);
    if (progress.phases[phase]) {
      delete progress.phases[phase];
      writeJSON(STORAGE_KEYS.PROGRESS_PREFIX + projectId, progress);
    }
  },

  revertStepStatus(projectId: string, phase: number, step: number): void {
    const progress = this.getProgress(projectId);
    if (progress.phases[phase]?.steps[step]) {
      delete progress.phases[phase].steps[step];
      writeJSON(STORAGE_KEYS.PROGRESS_PREFIX + projectId, progress);
    }
  },

  // ── Utilities ─────────────────────────────────────────────────────────

  createId(): string {
    return nanoid();
  },
};
