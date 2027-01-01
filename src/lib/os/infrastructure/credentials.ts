/** Encrypted credential vault. Plaintext never enters audit logs or model prompts. */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { hideSecrets } from "../domain/secret-text.ts";

export const VAULT_META_ID = "vault_northstar";

export type CredentialKind = "api_key" | "oauth" | "basic" | "token" | "webhook_secret";

export interface SecretFields {
  [key: string]: string;
}

export interface SealedCredential {
  ciphertext: string;
  iv: string;
  tag: string;
  last4: string;
  fieldNames: string[];
}

export interface PublicCredential {
  id: string;
  companyId: string;
  name: string;
  provider: string;
  kind: CredentialKind | string;
  last4: string;
  fieldNames: string[];
  status: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

const ALGO = "aes-256-gcm";
const SENSITIVE = /secret|password|token|apikey|api[_-]?key|ciphertext|authorization|private|passwd|credential/i;

export function generateWrappingKey(): string {
  return randomBytes(32).toString("hex");
}

export function wrappingKeyFromHex(hex: string): Buffer {
  const buf = Buffer.from(hex, "hex");
  if (buf.length !== 32) throw new Error("Wrapping key must be 32 bytes.");
  return buf;
}

export function last4Of(plain: string): string {
  const compact = plain.replace(/\s/g, "");
  if (!compact) return "????";
  return compact.slice(-4);
}

export function maskSecret(plain: string): string {
  return `••••${last4Of(plain)}`;
}

/** `owner` names the row a secret belongs to. Moved to another row, it no longer opens. */
export function sealFields(fields: SecretFields, wrappingKey: Buffer, owner = ""): SealedCredential {
  const names = Object.keys(fields).filter((k) => fields[k] != null && String(fields[k]).length > 0);
  const payload = JSON.stringify(fields);
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, wrappingKey, iv).setAAD(Buffer.from(owner));
  const enc = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const representative = fields.apiKey ?? fields.token ?? fields.password ?? fields.secret ?? Object.values(fields)[0] ?? "";
  return {
    ciphertext: enc.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    last4: last4Of(String(representative)),
    fieldNames: names,
  };
}

export function openFields(sealed: Pick<SealedCredential, "ciphertext" | "iv" | "tag">, wrappingKey: Buffer, owner = ""): SecretFields {
  const decipher = createDecipheriv(ALGO, wrappingKey, Buffer.from(sealed.iv, "base64")).setAAD(Buffer.from(owner));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(plain) as SecretFields;
  return parsed;
}

export function redactForLog(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value === "string") {
    if (value.length > 8 && !value.includes(" ")) return maskSecret(value);
    return hideSecrets(value);
  }
  if (Array.isArray(value)) return value.map(redactForLog);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE.test(k)) out[k] = typeof v === "string" ? maskSecret(v) : "[redacted]";
      else out[k] = redactForLog(v);
    }
    return out;
  }
  return value;
}

export function containsPlaintextLeak(text: string, secrets: string[]): boolean {
  return secrets.some((s) => s.length >= 6 && text.includes(s));
}
