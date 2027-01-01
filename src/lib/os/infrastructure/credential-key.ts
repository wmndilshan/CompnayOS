import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Sql } from "@/lib/db";
import { openFields, sealFields, VAULT_META_ID, wrappingKeyFromHex, type SecretFields } from "./credentials.ts";

/** The keys that seal stored credentials. They live outside the database, so
 *  that a copy of the database reveals no credential:
 *
 *  1. `COMPANYOS_CREDENTIAL_KEY` (and `COMPANYOS_CREDENTIAL_KEY_OLD` while rotating),
 *  2. `COMPANYOS_CREDENTIAL_KEY_FILE`: one key a line, the current one first,
 *  3. with the embedded database only: a private file that is made on first use.
 *
 *  With a database server and no key, credentials do not work at all. */
export interface CredentialKeys {
  current: { id: string; key: Buffer };
  byId: ReadonlyMap<string, Buffer>;
}

export class CredentialKeyError extends Error {}

export const keyId = (key: Buffer) => createHash("sha256").update("companyos credential key\0").update(key).digest("hex").slice(0, 16);

function fromLines(lines: string[], source: string): CredentialKeys {
  const keys = lines.map((l) => l.trim()).filter(Boolean).map((hex) => {
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new CredentialKeyError(`${source} must hold keys of 64 hexadecimal characters (openssl rand -hex 32).`);
    return wrappingKeyFromHex(hex);
  });
  if (!keys.length) throw new CredentialKeyError(`${source} holds no key.`);
  return { current: { id: keyId(keys[0]), key: keys[0] }, byId: new Map(keys.map((k) => [keyId(k), k])) };
}

function readKeyFile(path: string): CredentialKeys {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    throw new CredentialKeyError(`The credential key file ${path} cannot be read.`);
  }
  if (process.platform !== "win32" && mode & 0o077) throw new CredentialKeyError(`Other users can read the credential key file ${path}. Run chmod 600 on it.`);
  return fromLines(readFileSync(path, "utf8").split("\n"), path);
}

/** Makes the file unless there is one. Never replaces a key: what it sealed
 *  would be lost. */
function makeKeyFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let file: number;
  try {
    file = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw new CredentialKeyError(`The credential key file ${path} cannot be made: ${(error as Error).message}`);
  }
  try {
    writeSync(file, `${randomBytes(32).toString("hex")}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

export function loadCredentialKeys(env: NodeJS.ProcessEnv = process.env): CredentialKeys {
  if (env.COMPANYOS_CREDENTIAL_KEY?.trim()) return fromLines([env.COMPANYOS_CREDENTIAL_KEY, env.COMPANYOS_CREDENTIAL_KEY_OLD ?? ""], "COMPANYOS_CREDENTIAL_KEY");
  if (env.COMPANYOS_CREDENTIAL_KEY_FILE?.trim()) return readKeyFile(env.COMPANYOS_CREDENTIAL_KEY_FILE.trim());
  if (env.DATABASE_URL?.trim()) throw new CredentialKeyError("Stored credentials need COMPANYOS_CREDENTIAL_KEY or COMPANYOS_CREDENTIAL_KEY_FILE. See docs/security.md.");
  const path = join(env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "companyos", "credential.key");
  makeKeyFile(path);
  return readKeyFile(path);
}

type Row = Record<string, unknown>;
export const ownerOf = (id: string, companyId: string) => `${companyId}/${id}`;
const sealedOf = (r: Row) => ({ ciphertext: String(r.ciphertext), iv: String(r.iv), tag: String(r.tag) });

export function openRow(r: Row, keys: CredentialKeys): SecretFields {
  const key = keys.byId.get(String(r.key_id));
  if (!key) throw new CredentialKeyError(`Credential ${r.id} was sealed with key ${r.key_id}, which is not configured.`);
  return openFields(sealedOf(r), key, ownerOf(String(r.id), String(r.company_id)));
}

/** Seals everything with the current key: after a rotation, and once for
 *  databases that still hold the key they were sealed with, which is then
 *  deleted. Safe to repeat and to run twice at once. */
export async function rekeyCredentials(sql: Sql, keys: CredentialKeys): Promise<number> {
  const stored = await sql`select wrapping_key from vault_meta where id = ${VAULT_META_ID}`;
  const legacy = stored[0] ? wrappingKeyFromHex(String(stored[0].wrapping_key)) : null;
  const rows = await sql`select * from credentials where key_id is distinct from ${keys.current.id}`;
  let done = 0;
  for (const r of rows) {
    let fields: SecretFields;
    try {
      if (r.key_id === null && !legacy) throw new CredentialKeyError("the old key is gone");
      fields = r.key_id === null ? openFields(sealedOf(r), legacy!) : openRow(r, keys);
    } catch (error) {
      console.error(`[credentials] ${r.id} cannot be opened and stays as it is: ${(error as Error).message}`);
      continue;
    }
    const sealed = sealFields(fields, keys.current.key, ownerOf(String(r.id), String(r.company_id)));
    await sql`update credentials set ciphertext = ${sealed.ciphertext}, iv = ${sealed.iv}, tag = ${sealed.tag}, key_id = ${keys.current.id} where id = ${r.id} and iv = ${r.iv}`;
    done++;
  }
  if (legacy) {
    await sql`delete from vault_meta where id = ${VAULT_META_ID}`;
    // A deleted row stays in the table's file until it is rewritten.
    await sql`vacuum full vault_meta`;
    await sql`vacuum full credentials`;
    console.warn("[credentials] The key was moved out of the database. Older backups and the database log still hold it: replace the credentials that were stored before.");
  }
  return done;
}
