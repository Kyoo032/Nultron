#!/usr/bin/env node
import fs from "node:fs";

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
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
    import("@agentforge/core"),
    import("../packages/host/src/preview-migration/index"),
  ]);
  const wrapKey = secret ? wrappingKeyFromSecret(secret) : undefined;
  const wave = argValue(args, "--wave") ?? "all";
  const destDataDir = argValue(args, "--dest");
  const keysOut = argValue(args, "--endpoint-keys-out");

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
      if (!keysOut && preflight.assignedEndpointKeyDesks.length > 0) {
        throw new Error(
          `assigned endpoint keys would be extracted for [${preflight.assignedEndpointKeyDesks.join(", ")}]; pass --endpoint-keys-out <file>`,
        );
      }
      result = preflight;
    } else if (command === "import") {
      if (!keysOut) {
        const preflight = await engine.preflightDesks(manifest, { wrapKey, wave });
        if (preflight.assignedEndpointKeyDesks.length > 0) {
          throw new Error(
            `assigned endpoint keys would be extracted for [${preflight.assignedEndpointKeyDesks.join(", ")}]; pass --endpoint-keys-out <file>`,
          );
        }
      }
      result = await engine.importWave(manifest, { destDataDir: requiredDestDataDir, wrapKey, wave });
      if (result.extractedEndpointKeys?.length && !keysOut) {
        throw new Error("assigned endpoint keys were extracted but --endpoint-keys-out was not provided");
      }
    } else {
      result = await engine.verifyMigration(manifest, { destDataDir: requiredDestDataDir, wrapKey, wave });
    }
  }

  if (keysOut && result.extractedEndpointKeys?.length) {
    fs.writeFileSync(keysOut, JSON.stringify(result.extractedEndpointKeys, null, 2), { mode: 0o600 });
    fs.chmodSync(keysOut, 0o600);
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
