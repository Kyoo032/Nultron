import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

const dir = path.dirname(fileURLToPath(import.meta.url));

const SLOW_FIRST = new Map(
  ["server/deck-download.test.ts", "server/boot-order.test.ts", "lib/company-key-access.test.tsx"].map((file, idx) => [
    file,
    idx,
  ]),
);

class SlowFirstSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const ordered = await super.sort(files);
    const rank = (spec: TestSpecification): number => {
      const rel = path.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
      return SLOW_FIRST.get(rel) ?? SLOW_FIRST.size;
    };
    return [...ordered].sort((a, b) => rank(a) - rank(b));
  }
}

export default defineConfig({
  resolve: {
    alias: { "@": dir },
  },
  test: {
    environment: "node",
    sequence: {
      sequencer: SlowFirstSequencer,
    },
    // `lib` is the renderer's; `server` holds the boot guards `server.ts` loads, which import
    // `@agentforge/host` and must not sit in a directory a component can reach through `@/lib`.
    include: ["lib/**/*.test.ts", "lib/**/*.test.tsx", "server/**/*.test.ts"],
    passWithNoTests: true,
  },
});
