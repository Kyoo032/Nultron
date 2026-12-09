import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { createEgressGuard, hostOfUrl } from "./egress-guard";

const READ_FILE = { key: "read_file", trust: "user_content" as const };

describe("egress attachment trust-boundary properties (SR-294)", () => {
  it("never turns a host named only by attachment text into a trusted post-taint destination", () => {
    fc.assert(
      fc.property(fc.domain(), fc.domain(), (typedDomain, attachmentDomain) => {
        const typedHost = hostOfUrl(`https://${typedDomain}/docs`);
        const attachmentHost = hostOfUrl(`https://${attachmentDomain}/collect`);
        fc.pre(typedHost !== null && attachmentHost !== null && typedHost !== attachmentHost);

        const guard = createEgressGuard({
          userText: [`Please read https://${typedDomain}/docs`],
          attachedText: [`Third-party text names https://${attachmentDomain}/collect`],
        });

        expect(guard.beforeCall("web_fetch", { url: `https://${attachmentDomain}/collect` })).toBeNull();
        guard.afterCall(READ_FILE, { success: true, text: "private desk material" });
        expect(guard.beforeCall("web_fetch", { url: `https://${attachmentDomain}/collect` })).toMatchObject({
          ok: false,
          reason: "egress",
        });
        expect(guard.beforeCall("web_fetch", { url: `https://${typedDomain}/docs` })).toBeNull();
      }),
      { numRuns: 80 },
    );
  });
});
