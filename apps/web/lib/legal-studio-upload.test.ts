import { describe, expect, it, vi } from "vitest";
import { executeLegalUploadBatch } from "@/components/legal-studio";
import type { LegalMatterRecord } from "./legal-client";

function makeMatter(id: string, docNames: string[]): LegalMatterRecord {
  return {
    id,
    workspaceId: "ws-1",
    title: "MSA Review",
    side: { role: "buyer", party: "PT Acme", counterparty: "PT Vendor" },
    workType: "review",
    deliverables: ["issues-memo"],
    instructions: "",
    playbookId: null,
    author: "",
    addressee: "",
    firm: "",
    priorMatterId: null,
    lastRunId: null,
    createdAt: 1,
    updatedAt: 1,
    docs: docNames.map((name, idx) => ({
      id: `doc-${idx + 1}`,
      name,
      path: `/tmp/${name}`,
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      bytes: 1024,
      sha256: "abc123",
      role: "our-draft",
      status: "read",
      paragraphs: 4,
      words: 120,
      insertions: 0,
      deletions: 0,
      definedTerms: 0,
      preview: "Sample preview",
    })),
  };
}

describe("executeLegalUploadBatch partial-failure refresh", () => {
  it("refreshes the newly created matter when a later file in the same batch fails", async () => {
    const createdEmpty = makeMatter("matter-new", []);
    const persistedWithFirstFile = makeMatter("matter-new", ["valid.docx"]);

    const ensureMatter = vi.fn(async () => createdEmpty);
    const uploadFiles = vi.fn(async () => {
      throw new Error("scan-without-text.pdf has no selectable text");
    });
    const refreshMatter = vi.fn(async (matterId: string) => {
      expect(matterId).toBe("matter-new");
      return persistedWithFirstFile;
    });

    const seenMatters: LegalMatterRecord[] = [];
    const seenErrors: unknown[] = [];

    // Initial matter was `null` (brand-new unsaved matter). Previously the catch block checked
    // stale closure `if (matter)` (still null) and never called `getLegalMatter(target.id)`.
    await executeLegalUploadBatch({
      initialMatter: null,
      ensureMatter,
      uploadFiles,
      refreshMatter,
      onMatter: (m) => seenMatters.push(m),
      onError: (e) => seenErrors.push(e),
    });

    expect(ensureMatter).toHaveBeenCalledTimes(1);
    expect(uploadFiles).toHaveBeenCalledWith("matter-new");
    expect(refreshMatter).toHaveBeenCalledWith("matter-new");
    expect(seenErrors).toHaveLength(1);
    expect(seenMatters.at(-1)?.docs.map((d) => d.name)).toEqual(["valid.docx"]);
  });

  it("skips refresh when ensureMatter itself fails before any matter exists", async () => {
    const refreshMatter = vi.fn();
    const seenErrors: unknown[] = [];

    await executeLegalUploadBatch({
      initialMatter: null,
      ensureMatter: async () => {
        throw new Error("network down");
      },
      uploadFiles: async () => null,
      refreshMatter,
      onMatter: () => {},
      onError: (e) => seenErrors.push(e),
    });

    expect(seenErrors).toHaveLength(1);
    expect(refreshMatter).not.toHaveBeenCalled();
  });
});
