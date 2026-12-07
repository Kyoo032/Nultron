#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function hasStageDirectorySegment(dirPath: string, stagePrefix: string): boolean {
  const prefix = process.platform === "win32" ? stagePrefix.toLowerCase() : stagePrefix;
  return path
    .resolve(dirPath)
    .split(path.sep)
    .some((segment) => (process.platform === "win32" ? segment.toLowerCase() : segment).startsWith(prefix));
}

function validateEndpointKeysOutPath(
  keysOut: string,
  options: { readonly stagePrefix: string; readonly lockFile: string; readonly destDataDir?: string },
): string {
  const resolved = path.resolve(keysOut);
  const parent = path.dirname(resolved);
  if (hasStageDirectorySegment(parent, options.stagePrefix)) {
    throw new Error(`--endpoint-keys-out must not be inside a ${options.stagePrefix}* directory: ${resolved}`);
  }
  try {
    if (!fs.statSync(parent).isDirectory()) {
      throw new Error(`--endpoint-keys-out parent is not a directory: ${parent}`);
    }
    fs.accessSync(parent, fs.constants.W_OK);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("--endpoint-keys-out")) throw error;
    throw new Error(`--endpoint-keys-out parent directory is missing or not writable: ${parent}`);
  }
  const realParent = fs.realpathSync(parent);
  if (hasStageDirectorySegment(realParent, options.stagePrefix)) {
    throw new Error(`--endpoint-keys-out must not be inside a ${options.stagePrefix}* directory: ${resolved}`);
  }
  const fileName = path.basename(resolved);
  const normalizedName = process.platform === "win32" ? fileName.toLowerCase() : fileName;
  const normalizedLock = process.platform === "win32" ? options.lockFile.toLowerCase() : options.lockFile;
  if (
    normalizedName === normalizedLock ||
    normalizedName === `${normalizedLock}-journal` ||
    normalizedName === `${normalizedLock}-wal` ||
    normalizedName === `${normalizedLock}-shm`
  ) {
    throw new Error(`--endpoint-keys-out must not target migration lock file: ${resolved}`);
  }
  if (options.destDataDir) {
    const destResolved = fs.existsSync(options.destDataDir)
      ? fs.realpathSync(options.destDataDir)
      : path.resolve(options.destDataDir);
    const sameDir =
      process.platform === "win32"
        ? realParent.toLowerCase() === destResolved.toLowerCase()
        : realParent === destResolved;
    if (
      sameDir &&
      (normalizedName === "agentforge.sqlite" ||
        normalizedName === "agentforge.sqlite-wal" ||
        normalizedName === "agentforge.sqlite-shm" ||
        normalizedName === "agentforge.sqlite-journal")
    ) {
      throw new Error(`--endpoint-keys-out must not overwrite destination SQLite file: ${resolved}`);
    }
  }
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isDirectory()) {
      throw new Error(`--endpoint-keys-out must be a file path, not a directory: ${resolved}`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`--endpoint-keys-out must not be a symlink: ${resolved}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return resolved;
}

function writeEndpointKeysAtomic(resolvedPath: string, payload: unknown): void {
  const parent = path.dirname(resolvedPath);
  const tmpPath = path.join(parent, `.${path.basename(resolvedPath)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { flag: "wx", mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, resolvedPath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

function usage(): never {
  console.error(
    "usage: migrate-preview-desks <inventory|preflight|import|verify> --manifest <file> [--dest <dir>] [--wave <wave|all>] [--endpoint-keys-out <file>] --wrap-key-env <ENV>",
  );
  process.exit(2);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || !["inventory", "preflight", "import", "verify"].includes(command)) usage();
  const manifestPath = argValue(args, "--manifest");
  if (!manifestPath) usage();
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const envName = argValue(args, "--wrap-key-env");
  const secret = envName ? process.env[envName] : undefined;
  const [{ wrappingKeyFromSecret }, engine] = await Promise.all([
    import("@agentforge/core/crypto/envelope"),
    import("../packages/host/src/preview-migration/index"),
  ]);
  const wrapKey = secret ? wrappingKeyFromSecret(secret) : undefined;
  const wave = argValue(args, "--wave") ?? "all";
  const destDataDir = argValue(args, "--dest");
  const keysOut = argValue(args, "--endpoint-keys-out");
  const resolvedKeysOut =
    keysOut && (command === "preflight" || command === "import")
      ? validateEndpointKeysOutPath(keysOut, {
          stagePrefix: engine.MIGRATION_STAGE_PREFIX,
          lockFile: engine.MIGRATION_LOCK_FILE,
          destDataDir,
        })
      : undefined;

  let result: {
    ok?: boolean;
    extractedEndpointKeys?: unknown[];
    assignedEndpointKeyDesks?: string[];
  };
  if (command === "inventory") {
    result = await engine.inventoryDesks(manifest, { wrapKey });
  } else {
    if (!secret || !wrapKey) usage();
    if ((command === "import" || command === "verify") && !destDataDir) usage();
    const requiredDestDataDir = command === "import" || command === "verify" ? (destDataDir as string) : "";
    if (command === "preflight") {
      const preflight = await engine.preflightDesks(manifest, { wrapKey, wave });
      if (!resolvedKeysOut && preflight.assignedEndpointKeyDesks.length > 0) {
        throw new Error(
          `assigned endpoint keys would be extracted for [${preflight.assignedEndpointKeyDesks.join(", ")}]; pass --endpoint-keys-out <file>`,
        );
      }
      result = preflight;
    } else if (command === "import") {
      if (!resolvedKeysOut) {
        const preflight = await engine.preflightDesks(manifest, { wrapKey, wave });
        if (preflight.assignedEndpointKeyDesks.length > 0) {
          throw new Error(
            `assigned endpoint keys would be extracted for [${preflight.assignedEndpointKeyDesks.join(", ")}]; pass --endpoint-keys-out <file>`,
          );
        }
      }
      result = await engine.importWave(manifest, {
        destDataDir: requiredDestDataDir,
        wrapKey,
        wave,
        ...(resolvedKeysOut
          ? {
              onEndpointKeys: (keys) => {
                if (keys.length > 0) writeEndpointKeysAtomic(resolvedKeysOut, keys);
              },
            }
          : {}),
      });
      if (result.extractedEndpointKeys?.length && !resolvedKeysOut) {
        throw new Error("assigned endpoint keys were extracted but --endpoint-keys-out was not provided");
      }
    } else {
      result = await engine.verifyMigration(manifest, { destDataDir: requiredDestDataDir, wrapKey, wave });
    }
  }

  const clean = { ...result };
  delete clean.extractedEndpointKeys;
  console.log(JSON.stringify(clean, null, 2));
  process.exit(result.ok === false ? 1 : 0);
}

main().catch((error) => {
  console.error(
    error instanceof Error ? error.message.replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]") : "migration failed",
  );
  process.exit(1);
});
