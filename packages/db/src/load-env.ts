import { config } from "dotenv";
import { resolve } from "node:path";

/**
 * Load `.env` and `.env.local` from the repository root (when invoked inside a workspace package)
 * and the current working directory without opening SQLite. Existing environment variables always
 * win (`dotenv` default `override: false`).
 */
export function loadAgentforgeDotenv(cwd: string = process.cwd()): void {
  config({ path: resolve(cwd, "../../.env") });
  config({ path: resolve(cwd, "../../.env.local") });
  config({ path: resolve(cwd, ".env") });
  config({ path: resolve(cwd, ".env.local") });
}
