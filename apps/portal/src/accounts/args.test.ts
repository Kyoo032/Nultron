import { describe, expect, it } from "vitest";
import { AccountArgsError, parseAccountArgs } from "./args";

describe("set-endpoint --key-stdin", () => {
  it("is a bare flag: the key is never an argument", () => {
    const command = parseAccountArgs([
      "set-endpoint",
      "--tenant",
      "acme",
      "--email",
      "person@acme.test",
      "--gateway-endpoint",
      "https://www.pusattokenai.com/v1",
      "--key-stdin",
    ]);
    expect(command).toMatchObject({ command: "set-endpoint", keyFromStdin: true });
  });

  it("never waits for a value: the next flag is not its argument", () => {
    const command = parseAccountArgs([
      "set-endpoint",
      "--tenant",
      "acme",
      "--email",
      "person@acme.test",
      "--key-stdin",
      "--gateway-endpoint",
      "https://www.pusattokenai.com/v1",
    ]);
    expect(command).toMatchObject({
      command: "set-endpoint",
      keyFromStdin: true,
      gatewayEndpoint: "https://www.pusattokenai.com/v1",
    });
  });

  it("refuses an inline value on the flag", () => {
    expect(() =>
      parseAccountArgs([
        "set-endpoint",
        "--tenant",
        "acme",
        "--email",
        "person@acme.test",
        "--gateway-endpoint",
        "https://www.pusattokenai.com/v1",
        "--key-stdin=sk-should-not-be-argv",
      ]),
    ).toThrow(AccountArgsError);
  });

  it("has no meaning next to --clear", () => {
    expect(() =>
      parseAccountArgs(["set-endpoint", "--tenant", "acme", "--email", "person@acme.test", "--clear", "--key-stdin"]),
    ).toThrow(AccountArgsError);
  });
});

describe("import-legacy arguments", () => {
  const IMPORT_ARGS = [
    "import-legacy",
    "--tenant",
    "acme",
    "--username",
    "legacy.person",
    "--email",
    "legacy@acme.test",
    "--role",
    "member",
    "--org-slug",
    "legacy-org",
    "--hash-stdin",
  ];

  it("accepts any well-formed Postgres UUID for explicit ids, not only v1 through v5", () => {
    const orgId = "ffffffff-ffff-ffff-ffff-ffffffffffff";
    const userId = "018f3d3c-7d2a-7abc-8def-0123456789ab";
    const command = parseAccountArgs([...IMPORT_ARGS, "--org-id", orgId, "--user-id", userId]);
    expect(command).toMatchObject({ command: "import-legacy", orgId, userId, hashFromStdin: true });
  });

  it("requires --hash-stdin as a bare flag", () => {
    expect(() => parseAccountArgs(IMPORT_ARGS.filter((arg) => arg !== "--hash-stdin"))).toThrow(AccountArgsError);
    expect(() => parseAccountArgs([...IMPORT_ARGS.slice(0, -1), "--hash-stdin=$2b$10$not-argv"])).toThrow(
      AccountArgsError,
    );
  });
});
