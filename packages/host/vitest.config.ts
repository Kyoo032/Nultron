import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

// Evaluated once, in the vitest main process, before any worker starts. The pid keeps two
// concurrent runs off each other's desk; ./test/global-setup.ts reaps it at the end.
const hostTestRoot = join(tmpdir(), `agentforge-host-vitest-${process.pid}`);
// Read by global-setup.ts (same process) and handed to the workers through `test.env` below.
process.env.AGENTFORGE_HOST_TEST_ROOT = hostTestRoot;

// Start subprocess-heavy and long-running suites first on cold CI checkouts so worker cores never
// sit idle waiting on a single slow tail file at the end of a full host test run.
const SLOW_FIRST = new Map(
  [
    "src/preview-migration/preview-migration.test.ts",
    "src/first-run-modes.test.ts",
    "src/chat-documents/handler.test.ts",
    "src/handlers/legal-extract.test.ts",
    "src/chat-documents/original.test.ts",
    "src/file-extract/index.test.ts",
    "src/chat-documents/gate.test.ts",
    "src/wrap-key-rotation-script.test.ts",
    "src/file-extract/privacy.test.ts",
    "src/code-runner/run-code.test.ts",
  ].map((file, idx) => [file, idx]),
);

class SlowFirstSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const ordered = await super.sort(files);
    const rank = (spec: TestSpecification): number => {
      const rel = relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
      return SLOW_FIRST.get(rel) ?? SLOW_FIRST.size;
    };
    return [...ordered].sort((a, b) => rank(a) - rank(b));
  }
}

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // The default 5 s fails the source-tree scanners and the desk-booting tests whenever the machine is busy.
    testTimeout: 30_000,
    // The default 10 s fails a beforeAll that boots mock gateways and a portal under `turbo test
    // --concurrency=4` (gateway-key-isolation hit it while the rest of the host suite ran).
    hookTimeout: 30_000,
    sequence: {
      sequencer: SlowFirstSequencer,
    },
    globalSetup: ["./test/global-setup.ts"],
    // Runs before every test module: points the suite at a throwaway desk instead of the
    // operator's data/ directory, so a stored gateway key can't turn "stub" into a live call.
    setupFiles: ["./test/setup.ts"],
    env: {
      AGENTFORGE_HOST_TEST_ROOT: hostTestRoot,
    },
  },
});
