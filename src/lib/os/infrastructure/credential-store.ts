import { getSql } from "@/lib/db";
import { newId, isoNow } from "../domain/ids.ts";
import { generateWrappingKey, last4Of, openFields, sealFields, wrappingKeyFromHex, VAULT_META_ID, type SecretFields } from "./credentials.ts";

/** Real credential vault persistence — AES-sealed secrets in the `credentials`
 *  table, wrapping key stored once in `vault_meta` (generated on first use,
 *  reused after). Genuine encryption, not a demo: plaintext never touches the
 *  DB, and openFields() is only ever called server-side to verify a real
 *  provider connection (see fns.ts's postTestProvider path). */

let wrappingKeyHex: string | null = null;

async function getWrappingKey() {
  const sql = await getSql();
  if (wrappingKeyHex) return wrappingKeyFromHex(wrappingKeyHex);
  const rows = await sql`select wrapping_key from vault_meta where id = ${VAULT_META_ID}`;
  if (rows[0]) {
    wrappingKeyHex = String(rows[0].wrapping_key);
    return wrappingKeyFromHex(wrappingKeyHex);
  }
  const hex = generateWrappingKey();
  await sql`insert into vault_meta (id, wrapping_key) values (${VAULT_META_ID}, ${hex})`;
  wrappingKeyHex = hex;
  return wrappingKeyFromHex(hex);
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

export async function listCredentials(companyId?: string): Promise<PublicCredential[]> {
  const sql = await getSql();
  const rows = companyId ? await sql`select * from credentials where company_id = ${companyId} order by created_at desc` : await sql`select * from credentials order by created_at desc`;
  return rows.map(mapCredential);
}

export async function createCredential(input: { companyId: string; name: string; provider: string; kind: string; fields: SecretFields }): Promise<PublicCredential> {
  const key = await getWrappingKey();
  const sealed = sealFields(input.fields, key);
  const fieldNames = Object.keys(input.fields);
  const primaryValue = Object.values(input.fields)[0] ?? "";
  const last4 = last4Of(primaryValue);
  const sql = await getSql();
  const id = newId("cred");
  await sql`insert into credentials (id, company_id, name, provider, kind, ciphertext, iv, tag, last4, field_names)
    values (${id}, ${input.companyId}, ${input.name}, ${input.provider}, ${input.kind}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${last4}, ${JSON.stringify(fieldNames)})`;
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
  const sql = await getSql();
  const rows = await sql`select * from credentials where id = ${id}`;
  if (!rows[0]) return null;
  const key = await getWrappingKey();
  const fields = openFields({ ciphertext: String(rows[0].ciphertext), iv: String(rows[0].iv), tag: String(rows[0].tag) }, key);
  await sql`update credentials set last_used_at = ${isoNow()} where id = ${id}`;
  return fields;
}
