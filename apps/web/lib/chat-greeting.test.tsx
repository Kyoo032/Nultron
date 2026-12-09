import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { CHAT_IDEAS, ChatGreeting, ChatIdeaChips } from "@/components/chat-greeting";
import { applyLocale, resetLocaleForTests } from "./i18n";
import en from "../locales/en/chat.json";
import id from "../locales/id/chat.json";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const session = readFileSync(join(web, "components", "chat-session.tsx"), "utf8").replace(/\r\n/g, "\n");

function render(node: React.ReactNode): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={["/chat"]}>{node}</MemoryRouter>);
}

afterEach(() => resetLocaleForTests());

describe("the default agent's empty chat (v3 single-viewport centered mascot + greeting)", () => {
  it("draws the centered mascot, greeting hero, headline, and key status dot cleanly", () => {
    const html = render(<ChatGreeting />);
    expect(html).toContain('data-testid="chat-empty"');
    expect(html).toContain('data-layout="greeting"');
    expect(html).toMatch(/data-needs-key="(true|false)"/);
    expect(html).toContain('data-testid="chat-hero"');
    expect(html).toContain('data-testid="chat-hero-mascot"');
    expect(html).toContain('data-state="idle"');
    expect(html).toContain('data-testid="chat-key-status"');
    expect(html).toContain(en.empty.headline);
    expect(html).toContain('data-testid="chat-build-team"');
  });

  it("says the headline and mascot label in Indonesian on an id desk", () => {
    applyLocale("id");
    const html = render(<ChatGreeting />);
    expect(html).toContain(id.empty.headline);
    expect(html).toContain(`aria-label="${id.empty.mascotHello}"`);
  });

  it("offers the four interactive idea chips with icons and staggered rise indices", () => {
    const filled: string[] = [];
    const html = render(<ChatIdeaChips onSuggest={(text) => filled.push(text)} />);
    expect(html).toContain('data-testid="chat-suggestions"');
    expect(html.match(/data-testid="chat-suggestion"/g)).toHaveLength(CHAT_IDEAS.length);
    for (const [index, idea] of CHAT_IDEAS.entries()) {
      expect(html).toContain(`data-idea="${idea}"`);
      expect(html).toContain(`--i:${index}`);
      expect(html).toContain(en.empty.ideas[idea].label);
    }
  });

  it("is what chat-session draws for the generalist in the shell, with the ideas under the composer only while empty", () => {
    expect(session).toContain("const greeting = empty && !error && shell?.agent.isDefault === true;");
    expect(session).toMatch(/\) : shell \? \(\s*<ChatGreeting \/>/);
    expect(session).toContain("{agentIdReady && greeting ? <ChatIdeaChips onSuggest={setComposerDraft} /> : null}");
    const ledge = session.indexOf('className="chat-composer-ledge"');
    const chips = session.indexOf("<ChatIdeaChips");
    expect(ledge).toBeGreaterThan(-1);
    expect(chips).toBeGreaterThan(ledge);
  });
});
