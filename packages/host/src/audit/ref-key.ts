import { hkdfSync, randomBytes } from "node:crypto";
import { isServerMode } from "@agentforge/core";
import {
  decodeVaultKey,
  getLocalVaultKey,
  hasKeyLikeVariety,
  MIN_VAULT_KEY_BYTES,
  vaultKeyEntropyBytes,
} from "@agentforge/db/vault-key";

type EnvLike = Record<string, string | undefined>;

let processOnlyKey: Buffer | undefined;

/**
 * The HMAC key for audit `refHash` digests (`settings.change` before/after).
 *
 * Normally an HKDF subkey of the desk's wrap key, so the digests stay comparable across restarts and
 * the raw wrap key is never used directly. A desk (not the hosted server, which refuses weak keys at
 * startup) may still run on a typed `AGENTFORGE_SECRETS_KEY`; a digest keyed by that would let anyone
 * holding an audit export test guesses at the secret offline. Such a desk gets a random key that lives
 * only in this process instead: the digests still prove a change happened, and say nothing about the
 * vault secret.
 */
export function auditRefKey(env: EnvLike = process.env): Buffer {
  const fromEnv = env.AGENTFORGE_SECRETS_KEY?.trim();
  const weakDeskSecret =
    !isServerMode(env) &&
    !!fromEnv &&
    (vaultKeyEntropyBytes(fromEnv) < MIN_VAULT_KEY_BYTES || !hasKeyLikeVariety(decodeVaultKey(fromEnv)));
  if (weakDeskSecret) {
    processOnlyKey ??= randomBytes(32);
    return processOnlyKey;
  }
  return Buffer.from(hkdfSync("sha256", getLocalVaultKey(env), Buffer.alloc(0), "audit-ref-v1", 32));
}
