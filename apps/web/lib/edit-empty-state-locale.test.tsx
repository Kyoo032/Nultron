import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { EditEmptyState } from "@/components/edit-empty-state";
import { applyLocale, resetLocaleForTests } from "./i18n";

describe("EditEmptyState starter localization & ChannelsPage agent names", () => {
  afterEach(() => {
    resetLocaleForTests();
  });

  it("renders starter names and descriptions in English and Bahasa Indonesia", () => {
    applyLocale("en");
    const enHtml = renderToStaticMarkup(
      <EditEmptyState
        items={[]}
        starterId="blank-16x9"
        projectName="Demo"
        onStarter={() => {}}
        onProjectName={() => {}}
        onNewProject={() => {}}
        onOpen={() => {}}
      />,
    );
    expect(enHtml).toContain("Blank 16:9");
    expect(enHtml).toContain("Empty landscape timeline.");

    applyLocale("id");
    const idHtml = renderToStaticMarkup(
      <EditEmptyState
        items={[]}
        starterId="blank-16x9"
        projectName="Demo"
        onStarter={() => {}}
        onProjectName={() => {}}
        onNewProject={() => {}}
        onOpen={() => {}}
      />,
    );
    expect(idHtml).toContain("Kosong 16:9");
    expect(idHtml).toContain("Timeline lanskap kosong.");
    expect(idHtml).not.toContain("Blank 16:9");
    expect(idHtml).not.toContain("Empty landscape timeline.");
  });

  it("renders localized virtualAgentName instead of raw slugs in ChannelsPage email select", () => {
    const channels = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../components/channels-page.tsx"),
      "utf8",
    );
    expect(channels).toContain("unifiedAgentDisplayName(agent, assistantName)");
    expect(channels).not.toMatch(/<option key=\{agent\.agentId\}[^>]*>\s*\{agent\.id\}\s*<\/option>/);
  });
});
