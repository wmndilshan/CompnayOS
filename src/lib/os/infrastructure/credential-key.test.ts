import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import { CredentialKeyError, loadCredentialKeys, openRow, ownerOf, rekeyCredentials } from "./credential-key.ts";
import { generateWrappingKey, sealFields, VAULT_META_ID, wrappingKeyFromHex } from "./credentials.ts";

const dir = mkdtempSync(join(tmpdir(), "credential-key-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const A = "a".repeat(64);
const B = "b".repeat(64);

describe("where the key comes from", () => {
  it("makes a private file once and keeps it", () => {
    const env = { XDG_CONFIG_HOME: dir };
    const first = loadCredentialKeys(env);
    assert.equal(loadCredentialKeys(env).current.id, first.current.id);
    assert.equal(statSync(join(dir, "companyos/credential.key")).mode & 0o777, 0o600);
  });
  it("refuses to work with a database server and no key", () => {
    assert.throws(() => loadCredentialKeys({ DATABASE_URL: "postgres://db", XDG_CONFIG_HOME: dir }), CredentialKeyError);
  });
  it("refuses a missing file, an open one and a bad key", () => {
    assert.throws(() => loadCredentialKeys({ COMPANYOS_CREDENTIAL_KEY_FILE: join(dir, "none") }), CredentialKeyError);
    const open = join(dir, "open");
    writeFileSync(open, A);
    chmodSync(open, 0o644);
    assert.throws(() => loadCredentialKeys({ COMPANYOS_CREDENTIAL_KEY_FILE: open }), /Other users/);
    assert.throws(() => loadCredentialKeys({ COMPANYOS_CREDENTIAL_KEY: "short" }), CredentialKeyError);
  });
});

it("moves an old vault to a key outside the database, rotates it, and notices swapped rows", async () => {
  const pg = new PGlite();
  const sql = (async (parts: TemplateStringsArray, ...values: unknown[]) => (await pg.query(parts.reduce((text, part, i) => `${text}$${i}${part}`), values)).rows) as unknown as Sql;
  const migration = (name: string) => readFileSync(new URL(`../../../../migrations/${name}`, import.meta.url), "utf8");
  await pg.exec(migration("0005_workflow_builder.sql"));
  await pg.exec(migration("0019_credential_keys.sql"));
  const oldKey = generateWrappingKey();
  await sql`insert into vault_meta (id, wrapping_key) values (${VAULT_META_ID}, ${oldKey})`;
  for (const [id, secret] of [["c1", "first-secret"], ["c2", "second-secret"]]) {
    const s = sealFields({ apiKey: secret }, wrappingKeyFromHex(oldKey));
    await sql`insert into credentials (id, company_id, name, provider, kind, ciphertext, iv, tag, last4) values (${id}, 'co', 'n', 'p', 'k', ${s.ciphertext}, ${s.iv}, ${s.tag}, 'cret')`;
  }
  const rows = () => sql`select * from credentials order by id`;

  const keys = loadCredentialKeys({ COMPANYOS_CREDENTIAL_KEY: A });
  assert.equal(await rekeyCredentials(sql, keys), 2);
  assert.equal(await rekeyCredentials(sql, keys), 0, "a second pass changes nothing");
  assert.deepEqual((await rows()).map((r) => openRow(r, keys).apiKey), ["first-secret", "second-secret"]);
  assert.equal((await sql`select * from vault_meta`).length, 0);

  // The seal names its row, so one company's secret cannot be served as another's.
  const [first] = await rows();
  assert.throws(() => openRow({ ...first, company_id: "other" }, keys));
  assert.notEqual(ownerOf("c1", "co"), ownerOf("c1", "other"));

  const rotated = loadCredentialKeys({ COMPANYOS_CREDENTIAL_KEY: B, COMPANYOS_CREDENTIAL_KEY_OLD: A });
  assert.equal(await rekeyCredentials(sql, rotated), 2);
  assert.deepEqual((await rows()).map((r) => openRow(r, loadCredentialKeys({ COMPANYOS_CREDENTIAL_KEY: B })).apiKey), ["first-secret", "second-secret"]);
  assert.throws(() => openRow(first, loadCredentialKeys({ COMPANYOS_CREDENTIAL_KEY: B })), /not configured/);

  // A wrong key destroys nothing.
  const wrong = loadCredentialKeys({ COMPANYOS_CREDENTIAL_KEY: "c".repeat(64) });
  assert.equal(await rekeyCredentials(sql, wrong), 0);
  assert.equal(openRow((await rows())[0], rotated).apiKey, "first-secret");
  await pg.close();
});
