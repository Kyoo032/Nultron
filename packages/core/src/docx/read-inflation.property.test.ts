import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildZip } from "./__fixtures__/build-zip";
import { readDocx } from "./read";
import { DocxInflatedSizeError } from "./zip-limits";

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

function documentWithPadding(paddingBytes: number): string {
  const padding = "x".repeat(paddingBytes);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W_NS}"><w:body><w:p><w:r><w:t>${padding}</w:t></w:r></w:p></w:body></w:document>`;
}

describe("docx inflation budget properties", () => {
  it("accepts exactly at the measured byte cap and rejects every smaller cap", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 4096 }),
        fc.integer({ min: 0, max: 128 }),
        async (padding, slack) => {
          const document = documentWithPadding(padding);
          const actualBytes = new TextEncoder().encode(document).byteLength;
          const archive = await buildZip([{ name: "word/document.xml", body: document }]);
          const underCap = Math.max(0, actualBytes - 1 - slack);

          await expect(readDocx(archive, { maxInflatedBytes: actualBytes })).resolves.toMatchObject({
            stats: { paragraphs: 1 },
          });
          await expect(readDocx(archive, { maxInflatedBytes: underCap })).rejects.toBeInstanceOf(
            DocxInflatedSizeError,
          );
        },
      ),
      { numRuns: 30 },
    );
  });
});
