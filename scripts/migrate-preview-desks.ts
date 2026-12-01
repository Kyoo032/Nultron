#!/usr/bin/env node
import fs from "node:fs";

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function usage(): never {
  console.error(
    "usage: migrate-preview-desks <inventory|preflight|import|verify> --manifest <file> [--dest <dir>] [--wave <wave|all>] --wrap-key-env <ENV>",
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
    import("@agentforge/core"),
    import("../packages/host/src/preview-migration/index"),
  ]);
  const wrapKey = secret ? wrappingKeyFromSecret(secret) : undefined;
  const wave = argValue(args, "--wave") ?? "all";
  const destDataDir = argValue(args, "--dest");

  let result: { ok?: boolean; extractedEndpointKeys?: unknown[] };
  if (command === "inventory") {
    result = await engine.inventoryDesks(manifest, { wrapKey });
  } else {
    if (!secret || !wrapKey) usage();
    if ((command === "import" || command === "verify") && !destDataDir) usage();
    const requiredDestDataDir = command === "import" || command === "verify" ? (destDataDir as string) : "";
    if (command === "preflight") result = await engine.preflightDesks(manifest, { wrapKey, wave });
    else if (command === "import")
      result = await engine.importWave(manifest, { destDataDir: requiredDestDataDir, wrapKey, wave });
    else result = await engine.verifyMigration(manifest, { destDataDir: requiredDestDataDir, wrapKey, wave });
  }

  const keysOut = argValue(args, "--endpoint-keys-out");
  if (keysOut && result.extractedEndpointKeys?.length) {
    fs.writeFileSync(keysOut, JSON.stringify(result.extractedEndpointKeys, null, 2));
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
