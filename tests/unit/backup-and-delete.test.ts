import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Document, Project } from "@/lib/types";

const idbStore = new Map<string, unknown>();

vi.mock("idb-keyval", () => ({
  get: vi.fn((key: string) => Promise.resolve(idbStore.get(key))),
  set: vi.fn((key: string, value: unknown) => {
    idbStore.set(key, value);
    return Promise.resolve();
  }),
  del: vi.fn((key: string) => {
    idbStore.delete(key);
    return Promise.resolve();
  }),
  keys: vi.fn(() => Promise.resolve([...idbStore.keys()])),
}));

import { del } from "idb-keyval";
import { storage } from "@/lib/storage";
import {
  getCompletedDraftBlob,
  listCompletedDrafts,
  saveCompletedDraft,
} from "@/lib/external-drafting/uploads";
import { loadFormFiles, saveFormFile } from "@/lib/form-schema/storage";

// Every byte value, so a text round trip that damages binary files is caught.
const DOCX_BYTES = Uint8Array.from({ length: 70_000 }, (_, i) => i % 256);
const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function makeProject(id: string, title = `Project ${id}`): Project {
  return {
    id,
    title,
    discipline: "Engineering",
    country: "Malaysia",
    careerStage: "Senior",
    currentPhase: 5,
    currentStep: 1,
    status: "active",
    metadata: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeDocument(projectId: string, version = 1): Document {
  return {
    id: `doc-${projectId}-v${version}`,
    projectId,
    phase: 1,
    step: 1,
    name: "Grant Intelligence",
    canonicalName: "Grant_Intelligence.md",
    content: `Content v${version}`,
    format: "md",
    version,
    isCurrent: true,
    wordCount: 2,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function localEntries(id: string): Record<string, string> {
  return {
    [`grant-suite-progress-${id}`]: JSON.stringify({
      phases: { 1: { steps: { 1: "complete" }, gateStatus: "passed" } },
    }),
    [`grant-suite-gate-results-${id}`]: JSON.stringify({ 1: { passed: true } }),
    [`grant-suite-import-shown-${id}`]: "true",
    [`grant-suite-executor-${id}-5-2`]: JSON.stringify({
      state: "PROMPT_READY",
      compiledPrompt: `Prompt of ${id}`,
      pastedOutput: `Pasted text of ${id}`,
    }),
    [`grant-suite-wizard-${id}-method1`]: JSON.stringify({ currentStep: 1 }),
    [`grant-suite-phase3-modules-${id}`]: JSON.stringify({ module3A: true }),
    [`grant-suite-phase3-partners-${id}`]: JSON.stringify([{ name: "Partner" }]),
    [`grant-suite-phase4-roles-${id}`]: JSON.stringify([{ role: "PI" }]),
    [`grant-suite-phase4-budget-${id}`]: JSON.stringify([{ item: "GRA" }]),
    [`grant-suite-phase4-budget-meta-${id}`]: JSON.stringify({ years: 2 }),
  };
}

function storedEntries(id: string): Record<string, unknown> {
  return {
    [`grant-suite-docs-${id}/doc-${id}-v1`]: makeDocument(id),
    [`grant-suite-completed-draft-${id}:draft1`]: {
      id: "draft1",
      projectId: id,
      filename: "Proposal.docx",
      kind: "docx",
      version: 1,
      size: DOCX_BYTES.length,
      mimeType: DOCX_TYPE,
      uploadedAt: "2026-01-02T00:00:00.000Z",
      blob: new Blob([DOCX_BYTES], { type: DOCX_TYPE }),
    },
    [`grant-suite-form-schema-${id}`]: { form_metadata: { form_name: id } },
    [`grant-suite-form-file-${id}:form.pdf`]: {
      projectId: id,
      filename: "form.pdf",
      mimeType: "application/pdf",
      size: 3,
      uploadedAt: "2026-01-02T00:00:00.000Z",
      blob: new Blob(["pdf"], { type: "application/pdf" }),
    },
    [`grant-suite-phase5-workspace-${id}`]: { projectId: id, sectionStatuses: {} },
    [`grant-suite-docx-markdown-${id}:form.docx`]: "# Form",
  };
}

function seedProject(id: string): void {
  storage.saveProject(makeProject(id));
  Object.entries(localEntries(id)).forEach(([key, value]) => localStorage.setItem(key, value));
  Object.entries(storedEntries(id)).forEach(([key, value]) => idbStore.set(key, value));
}

function localKeys(): string[] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "");
}

function readBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

beforeEach(() => {
  localStorage.clear();
  idbStore.clear();
});

describe("Deleting a project", () => {
  it("leaves nothing of that project in either store", async () => {
    seedProject("alpha");
    seedProject("beta");

    await storage.deleteProject("alpha");

    expect(localKeys().filter((k) => k.includes("alpha"))).toEqual([]);
    expect([...idbStore.keys()].filter((k) => k.includes("alpha"))).toEqual([]);
    expect(localStorage.getItem("grant-suite-projects")).not.toContain("alpha");
  });

  it("keeps everything of the other projects", async () => {
    seedProject("alpha");
    seedProject("beta");

    await storage.deleteProject("alpha");

    expect(localKeys()).toEqual(expect.arrayContaining(Object.keys(localEntries("beta"))));
    expect([...idbStore.keys()].sort()).toEqual(Object.keys(storedEntries("beta")).sort());
    expect(storage.getProject("beta")).not.toBeNull();
  });

  it("does not touch a project whose id only starts the same", async () => {
    seedProject("p1");
    seedProject("p10");

    await storage.deleteProject("p1");

    expect(localKeys()).toEqual(expect.arrayContaining(Object.keys(localEntries("p10"))));
    expect([...idbStore.keys()].sort()).toEqual(Object.keys(storedEntries("p10")).sort());
  });

  it("keeps the project listed when the stored files cannot be removed", async () => {
    seedProject("alpha");
    vi.mocked(del).mockRejectedValueOnce(new Error("blocked"));

    await expect(storage.deleteProject("alpha")).rejects.toThrow("blocked");

    expect(storage.getProject("alpha")).not.toBeNull();
  });
});

describe("Resetting phase 1", () => {
  it("removes the saved work of its methods and keeps later phases", () => {
    seedProject("alpha");

    storage.resetPhaseLocalStorage("alpha", 1);

    expect(localStorage.getItem("grant-suite-wizard-alpha-method1")).toBeNull();
    expect(localStorage.getItem("grant-suite-executor-alpha-5-2")).not.toBeNull();
  });
});

describe("Clearing all data", () => {
  it("removes uploaded drafts and form files too, and nothing of other apps", async () => {
    seedProject("alpha");
    idbStore.set("other-app", 1);

    await storage.clearAllData();

    expect([...idbStore.keys()]).toEqual(["other-app"]);
    expect(localKeys().filter((k) => k.startsWith("grant-suite-"))).toEqual([]);
  });
});

describe("Backup round trip", () => {
  async function expectAlphaRestored(): Promise<void> {
    expect(storage.getProject("alpha")?.title).toBe("Project alpha");
    for (const [key, value] of Object.entries(localEntries("alpha"))) {
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toEqual(JSON.parse(value));
    }
    expect([...idbStore.keys()].filter((k) => k.includes("alpha")).sort()).toEqual(
      Object.keys(storedEntries("alpha")).sort(),
    );
    const drafts = await listCompletedDrafts("alpha");
    expect(drafts.map((d) => d.filename)).toEqual(["Proposal.docx"]);
    const record = await getCompletedDraftBlob("alpha", "draft1");
    expect(record?.blob.type).toBe(DOCX_TYPE);
    expect(await readBytes(record!.blob)).toEqual(DOCX_BYTES);
  }

  it("brings back finished drafts, prompts and form files from a full backup", async () => {
    seedProject("alpha");
    const json = await storage.exportAllData();
    localStorage.clear();
    idbStore.clear();

    await storage.importData(json);

    await expectAlphaRestored();
  });

  it("brings back files the app itself saved, empty and untyped ones too", async () => {
    storage.saveProject(makeProject("alpha"));
    await saveCompletedDraft("alpha", new File([DOCX_BYTES], "Final.docx"), "docx", { id: "d1" });
    await saveCompletedDraft("alpha", new File([], "Empty.md"), "md", { id: "d2" });
    await saveFormFile("alpha", new File([DOCX_BYTES], "form.pdf", { type: "application/pdf" }));
    const json = await storage.exportAllData();
    await storage.clearAllData();

    await storage.importData(json);

    const final = await getCompletedDraftBlob("alpha", "d1");
    expect(final?.filename).toBe("Final.docx");
    expect(await readBytes(final!.blob)).toEqual(DOCX_BYTES);
    expect((await getCompletedDraftBlob("alpha", "d2"))?.blob.size).toBe(0);
    const [form] = await loadFormFiles("alpha");
    expect(form.blob.type).toBe("application/pdf");
    expect(await readBytes(form.blob)).toEqual(DOCX_BYTES);
  });

  it("brings back the same from a backup of one project", async () => {
    seedProject("alpha");
    seedProject("beta");
    const json = await storage.exportProjectData("alpha");
    expect(json).not.toContain("beta");
    await storage.clearAllData();

    await storage.importData(json);

    await expectAlphaRestored();
  });

  it("keeps the other projects and the settings when one project is imported", async () => {
    seedProject("alpha");
    const json = await storage.exportProjectData("alpha");
    await storage.clearAllData();
    seedProject("beta");
    storage.saveSettings({ theme: "light", sidebarCollapsed: true, defaultExportFormat: "docx" });

    await storage.importData(json);

    expect(storage.getProjects().map((p) => p.id).sort()).toEqual(["alpha", "beta"]);
    expect(storage.getSettings().theme).toBe("light");
  });

  it("keeps the newest version current when an older backup is merged in", async () => {
    storage.saveProject(makeProject("alpha"));
    await storage.saveDocument("alpha", makeDocument("alpha", 1));
    const json = await storage.exportProjectData("alpha");
    await storage.saveDocument("alpha", makeDocument("alpha", 2));

    await storage.importData(json);

    const current = (await storage.getDocuments("alpha")).filter((d) => d.isCurrent);
    expect(current.map((d) => d.version)).toEqual([2]);
  });

  it("refuses saved work that belongs to no project in the file, and changes nothing", async () => {
    seedProject("alpha");
    const backup = JSON.parse(await storage.exportProjectData("alpha"));
    backup.savedWork.alpha.entries["grant-suite-progress-victim"] = "{}";
    await storage.clearAllData();

    await expect(storage.importData(JSON.stringify(backup))).rejects.toThrow(
      "Backup contains saved work that does not belong to its project.",
    );
    expect(localKeys()).toEqual([]);
    expect(idbStore.size).toBe(0);
  });

  it("refuses a draft whose file is missing or damaged", async () => {
    seedProject("alpha");
    const backup = JSON.parse(await storage.exportProjectData("alpha"));
    const draft = backup.savedWork.alpha.stored.find((s: { key: string }) =>
      s.key.includes("completed-draft"),
    );
    draft.file.base64 = "%%%";
    expect(() => storage.validateImportData(JSON.stringify(backup))).toThrow(
      "Backup contains a damaged file.",
    );
    delete draft.file;
    expect(() => storage.validateImportData(JSON.stringify(backup))).toThrow(
      "Backup contains a damaged file.",
    );
  });
});

describe("Older backup files", () => {
  const progress = { phases: { 1: { steps: { 1: "complete" }, gateStatus: "passed" } } };
  const settings = { theme: "light", sidebarCollapsed: false, defaultExportFormat: "md" };

  async function expectOldBackupRead(file: unknown): Promise<void> {
    await storage.importData(JSON.stringify(file));
    expect(storage.getProject("old")?.title).toBe("Project old");
    expect(storage.getProgress("old")).toEqual(progress);
    expect((await storage.getDocuments("old")).map((d) => d.content)).toEqual(["Content v1"]);
  }

  it("reads a version 1 backup of all data", async () => {
    await expectOldBackupRead({
      version: 1,
      exportedAt: "2026-01-01T00:00:00.000Z",
      projects: [makeProject("old")],
      settings,
      progress: { old: progress },
      documents: { old: [makeDocument("old")] },
    });
    expect(storage.getSettings().theme).toBe("light");
  });

  it("reads a version 1 backup of one project", async () => {
    await expectOldBackupRead({
      version: 1,
      exportedAt: "2026-01-01T00:00:00.000Z",
      project: makeProject("old"),
      documents: [makeDocument("old")],
      progress,
    });
  });

  it("reads the export from the projects page, which had no version", async () => {
    await expectOldBackupRead({
      project: makeProject("old"),
      documents: [makeDocument("old")],
      progress,
    });
  });
});
