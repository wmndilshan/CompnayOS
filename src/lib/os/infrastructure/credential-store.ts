import { getSql } from "@/lib/db";
import { newId, isoNow } from "../domain/ids.ts";
import { loadCredentialKeys, openRow, ownerOf, rekeyCredentials, type CredentialKeys } from "./credential-key.ts";
import { last4Of, sealFields, type SecretFields } from "./credentials.ts";

/** Stored credentials: sealed with AES-256-GCM under a key that is not in the
 *  database (credential-key.ts). */

let ready: Promise<CredentialKeys> | null = null;
export function credentialKeys(): Promise<CredentialKeys> {
  ready ??= (async () => {
    const keys = loadCredentialKeys();
    await rekeyCredentials(await getSql(), keys);
    return keys;
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

export interface PublicCredential {
  id: string;
  companyId: string;
  name: string;
  provider: string;
  kind: string;
  last4: string;
  fieldNames: string[];
  createdAt: string;
  lastUsedAt: string | null;
}

function mapCredential(r: Record<string, unknown>): PublicCredential {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    name: String(r.name),
    provider: String(r.provider),
    kind: String(r.kind),
    last4: String(r.last4),
    fieldNames: JSON.parse(String(r.field_names ?? "[]")),
    createdAt: String(r.created_at),
    lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
  };
}

export async function listCredentials(companyIds: string[]): Promise<PublicCredential[]> {
  const sql = await getSql();
  const rows = await sql`select * from credentials where company_id = any(${companyIds}) order by created_at desc`;
  return rows.map(mapCredential);
}

export async function createCredential(input: { companyId: string; name: string; provider: string; kind: string; fields: SecretFields }): Promise<PublicCredential> {
  const { current } = await credentialKeys();
  const id = newId("cred");
  const sealed = sealFields(input.fields, current.key, ownerOf(id, input.companyId));
  const fieldNames = Object.keys(input.fields);
  const primaryValue = Object.values(input.fields)[0] ?? "";
  const last4 = last4Of(primaryValue);
  const sql = await getSql();
  await sql`insert into credentials (id, company_id, name, provider, kind, ciphertext, iv, tag, last4, field_names, key_id)
    values (${id}, ${input.companyId}, ${input.name}, ${input.provider}, ${input.kind}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${last4}, ${JSON.stringify(fieldNames)}, ${current.id})`;
  return { id, companyId: input.companyId, name: input.name, provider: input.provider, kind: input.kind, last4, fieldNames, createdAt: isoNow(), lastUsedAt: null };
}

export async function deleteCredential(id: string): Promise<void> {
  const sql = await getSql();
  await sql`delete from credentials where id = ${id}`;
}

/** Opens a sealed credential's plaintext fields — server-only, used
 *  exclusively to verify a real connection (never logged, never sent to a
 *  client). Marks last_used_at so the UI can show genuine usage, not a fake
 *  "tested" claim with no real check behind it. */
export async function openCredential(id: string): Promise<SecretFields | null> {
  const keys = await credentialKeys(); // may seal the row again, so first
  const sql = await getSql();
  const rows = await sql`select * from credentials where id = ${id}`;
  if (!rows[0]) return null;
  const fields = openRow(rows[0], keys);
  await sql`update credentials set last_used_at = ${isoNow()} where id = ${id}`;
  return fields;
}
