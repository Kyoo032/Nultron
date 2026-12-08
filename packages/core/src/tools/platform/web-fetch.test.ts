import { fetch as undiciFetch } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TenantContext } from "../../tenancy/types";
import { invokeTool, type ToolDefinition } from "../define-tool";
import { WEB_FETCH_MAX_BYTES, WEB_FETCH_MAX_CHARS_CAP, fetchPageText, webFetchTool } from "./web-fetch";

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup,
}));

vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  fetch: vi.fn(),
}));

const PUBLIC_ANSWER = [{ address: "93.184.216.34", family: 4 }];

const tenant: TenantContext = {
  tenantId: "local-tenant",
  organizationId: "org-1",
  workspaceId: "ws-1",
  userId: "user-1",
  role: "member",
};
const tool = webFetchTool as unknown as ToolDefinition;

function stubFetch(body: string, init: { status?: number; contentType?: string | null } = {}) {
  const mock = vi.mocked(undiciFetch);
  const contentType = init.contentType === undefined ? "text/html; charset=utf-8" : init.contentType;
  mock.mockResolvedValue(
    // A string body would force a text/plain content type on the Response, so a test that wants no
    // content type at all must send bytes.
    new Response(contentType === null ? new TextEncoder().encode(body) : body, {
      status: init.status ?? 200,
      ...(contentType === null ? {} : { headers: { "content-type": contentType } }),
    }) as never,
  );
  return mock;
}

describe("webFetchTool", () => {
  beforeEach(() => {
    lookup.mockReset();
    lookup.mockResolvedValue(PUBLIC_ANSWER);
  });

  afterEach(() => {
    vi.mocked(undiciFetch).mockReset();
  });

  it("reads an html page as text with its title", async () => {
    const mock = stubFetch(
      "<html><head><title>Doc</title></head><body><main><p>Hello <b>world</b></p></main></body></html>",
    );
    const result = await invokeTool(tool, { url: "https://example.test/doc" }, tenant);
    expect(result).toEqual({
      success: true,
      data: {
        url: "https://example.test/doc",
        finalUrl: "https://example.test/doc",
        title: "Doc",
        text: "Hello world",
        truncated: false,
        contentType: "text/html",
      },
    });
    const [, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(init.redirect).toBe("manual");
    expect(lookup).toHaveBeenCalledWith("example.test", { all: true });
  });

  it("refuses non-https, private hosts, and never calls fetch for them", async () => {
    const mock = stubFetch("<p>x</p>");
    for (const url of ["http://example.test/", "https://127.0.0.1/", "https://10.1.2.3/", "https://[::1]/"]) {
      const result = await invokeTool(tool, { url }, tenant);
      expect(result).toMatchObject({ success: false });
    }
    expect(mock).not.toHaveBeenCalled();
  });

  it("refuses a public-looking name that resolves to a private address, and never fetches it", async () => {
    const mock = stubFetch("<p>metadata</p>");
    lookup.mockResolvedValue([PUBLIC_ANSWER[0], { address: "169.254.169.254", family: 4 }]);
    const result = await invokeTool(tool, { url: "https://metadata.example.test/latest" }, tenant);
    expect(result).toEqual({ success: false, error: "URL must point at a public host" });
    expect(mock).not.toHaveBeenCalled();
  });

  it("reports http errors, binary types, and empty pages as failures", async () => {
    stubFetch("nope", { status: 404 });
    expect(await invokeTool(tool, { url: "https://example.test/missing" }, tenant)).toMatchObject({
      success: false,
      error: expect.stringMatching(/HTTP 404/),
    });
    stubFetch("body { color: red }", { contentType: "text/css" });
    expect(await invokeTool(tool, { url: "https://example.test/site.css" }, tenant)).toMatchObject({
      success: false,
      error: expect.stringMatching(/not readable/),
    });
    stubFetch("PDFBYTES", { contentType: "application/pdf" });
    expect(await invokeTool(tool, { url: "https://example.test/file.pdf" }, tenant)).toMatchObject({
      success: false,
      error: expect.stringMatching(/not readable/),
    });
    stubFetch("<html><body><script>x()</script></body></html>");
    expect(await invokeTool(tool, { url: "https://example.test/empty" }, tenant)).toMatchObject({
      success: false,
      error: expect.stringMatching(/no readable text/),
    });
  });

  it("extracts a PDF only through the caller-provided local extractor", async () => {
    stubFetch("PDFBYTES", { contentType: "application/pdf" });
    const page = await fetchPageText("https://example.test/file.pdf", {
      extractPdf: async (bytes, url) => {
        expect(bytes.toString()).toBe("PDFBYTES");
        expect(url).toBe("https://example.test/file.pdf");
        return "PDF  source   text";
      },
    });
    expect(page.text).toBe("PDF source text");
    expect(page.contentType).toBe("application/pdf");
  });


  it("re-fetches a truncated PDF up to the extractor's own limit instead of parsing a prefix", async () => {
    const head = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(WEB_FETCH_MAX_BYTES)]);
    const full = Buffer.concat([head, Buffer.from("\n%%EOF tail page object")]);
    vi.mocked(undiciFetch)
      .mockResolvedValueOnce(new Response(head, { headers: { "content-type": "application/pdf" } }) as never)
      .mockResolvedValueOnce(new Response(full, { headers: { "content-type": "application/pdf" } }) as never);
    let received = 0;
    const page = await fetchPageText("https://example.test/big.pdf", {
      extractPdf: async (bytes) => {
        received = bytes.byteLength;
        return "tail-page evidence";
      },
    });
    expect(received).toBe(full.byteLength);
    expect(page.text).toBe("tail-page evidence");
    expect(page.truncated).toBe(false);
  });

  it("refuses a PDF beyond the extractor's limit rather than parsing its prefix", async () => {
    const over = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(25 * 1024 * 1024 + 8)]);
    vi.mocked(undiciFetch)
      .mockResolvedValueOnce(new Response(over, { headers: { "content-type": "application/pdf" } }) as never)
      .mockResolvedValueOnce(new Response(over, { headers: { "content-type": "application/pdf" } }) as never);
    await expect(fetchPageText("https://example.test/huge.pdf", { extractPdf: async () => "unused" }))
      .rejects.toThrow(/exceeds/);
  });

  it("extracts PDF bytes served as application/octet-stream and still refuses other binary octet streams", async () => {
    stubFetch("\n%PDF-1.7\nbody", { contentType: "application/octet-stream" });
    const page = await fetchPageText("https://example.test/file.bin", {
      extractPdf: async (bytes) => {
        expect(bytes.toString("utf8", 0, 5)).toBe("\n%PDF");
        return "generic PDF text";
      },
    });
    expect(page.text).toBe("generic PDF text");
    expect(page.contentType).toBe("application/octet-stream");

    stubFetch("not-a-pdf", { contentType: "application/octet-stream" });
    await expect(
      fetchPageText("https://example.test/file.bin", { extractPdf: async () => "unused" }),
    ).rejects.toMatchObject({ status: 415, message: expect.stringMatching(/not readable text/) });
  });

  it("extracts PDF bytes served without a content type and still reads plain untyped text as text", async () => {
    stubFetch("\ufeff %PDF-1.7\nbody", { contentType: null });
    const page = await fetchPageText("https://example.test/file.pdf", {
      extractPdf: async () => "untyped PDF text",
    });
    expect(page.text).toBe("untyped PDF text");
    expect(page.contentType).toBe("");

    stubFetch("plain untyped text", { contentType: null });
    const plain = await fetchPageText("https://example.test/plain", { extractPdf: async () => "unused" });
    expect(plain.text).toBe("plain untyped text");
    expect(plain.contentType).toBe("");
  });

  it("treats an empty PDF extraction as no readable text", async () => {
    stubFetch("PDFBYTES", { contentType: "application/pdf" });
    await expect(
      fetchPageText("https://example.test/file.pdf", { extractPdf: async () => "   " }),
    ).rejects.toMatchObject({ status: 422, message: "Page had no readable text" });
  });

  it("caps text at maxChars and reads plain text bodies", async () => {
    stubFetch("word ".repeat(1000), { contentType: "text/plain" });
    const page = await fetchPageText("https://example.test/plain", { maxChars: 200 });
    expect(page.truncated).toBe(true);
    expect(page.text.length).toBeLessThanOrEqual(200 + "\n[truncated]".length);
    expect(page.contentType).toBe("text/plain");
  });

  it("reads the start of a page larger than the byte cap instead of refusing it", async () => {
    const paragraph = `<p>${"inflation target band ".repeat(50)}</p>`;
    const html = `<html><head><title>Big</title></head><body><main>${paragraph.repeat(Math.ceil((WEB_FETCH_MAX_BYTES * 1.3) / paragraph.length))}</main></body></html>`;
    stubFetch(html);
    const page = await fetchPageText("https://example.test/big", { maxChars: 10_000 });
    expect(page.title).toBe("Big");
    expect(page.text).toContain("inflation target band");
    expect(page.truncated).toBe(true);
  });

  it("gives a reader that asks for more than the tool's cap the longer text", async () => {
    stubFetch(`<html><body><main><p>${"word ".repeat(20_000)}</p></main></body></html>`);
    const page = await fetchPageText("https://example.test/long", { maxChars: 90_000 });
    expect(page.text.length).toBeGreaterThan(80_000);
  });

  it("still holds the agent tool to its own cap", async () => {
    stubFetch(`<html><body><main><p>${"word ".repeat(20_000)}</p></main></body></html>`);
    const result = await invokeTool(tool, { url: "https://example.test/long" }, tenant);
    expect(result).toMatchObject({ success: true });
    expect((result as { data: { text: string } }).data.text.length).toBeLessThanOrEqual(
      WEB_FETCH_MAX_CHARS_CAP + "\n[truncated]".length,
    );
  });
});
