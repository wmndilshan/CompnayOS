/** Attacks the running application over HTTP: no session, another
 *  organization's session, too low a role, a claimed identity.
 *
 *    node --experimental-strip-types scripts/verify-trust-boundary.ts [base-url]
 *
 *  Without a URL it starts a server of its own. A server given by URL must be
 *  new and must run with COMPANYOS_SETUP_CODE=test-setup-code-0123456789. */
import assert from "node:assert/strict";
import { AppClient, startApp, type Result } from "./app-client.ts";
import { openPostgres, pgBin } from "./test-postgres.ts";

const SETUP = "test-setup-code-0123456789";
const postgres = pgBin && !process.argv[2] ? openPostgres() : null;
const own = process.argv[2] ? null : await startApp(8097, { COMPANYOS_SETUP_CODE: SETUP, ...(postgres ? { DATABASE_URL: postgres.create("trust") } : {}) });
const app = await AppClient.connect(process.argv[2] ?? own!.base);

let failed = 0;
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    console.log(`ok    ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}\n      ${(error as Error).message.split("\n").slice(0, 6).join("\n      ")}`);
  }
}
const refused = (result: Result, pattern: RegExp) => {
  assert.equal(result.ok, false, `was allowed: ${JSON.stringify(result).slice(0, 200)}`);
  if (!result.ok) assert.match(result.message, pattern);
};

try {
  await check("every server function refuses a caller without a session", async () => {
    assert.ok(app.functions.size >= 35, `only ${app.functions.size} functions found`);
    for (const name of app.functions.keys()) refused(await app.call(name, {}), /^Unauthorized$/);
  });
  await check("a made-up session token is refused", async () => refused(await app.call("getCompanies", undefined, { token: "x".repeat(32) }), /^Unauthorized$/));
  await check("a caller cannot send its own user or memberships as context", async () => {
    refused(await app.call("getCompanies", undefined, { context: { userId: "dev-user", caller: { userId: "u", memberships: {} } } }), /^Unauthorized$/);
  });

  const [ann, bob, eve, vic, opal] = await Promise.all(["Ann", "Bob", "Eve", "Vic", "Opal"].map((n) => app.signUp(n)));

  await check("an account without a membership sees nothing and creates nothing", async () => {
    assert.deepEqual(await app.must("getCompanies", undefined, eve), []);
    refused(await app.call("postOrganization", { name: "Evil", slug: "evil" }, { token: eve }), /^Forbidden$/);
    refused(await app.call("postOrganization", { name: "Evil", slug: "evil", setupCode: "guess-guess-guess-guess" }, { token: eve }), /^Forbidden$/);
    refused(await app.call("getProviders", undefined, { token: eve }), /^Forbidden$/);
  });

  const orgA = await app.must("postOrganization", { name: "Alpha", slug: "alpha", setupCode: SETUP }, ann);
  await check("the setup code works only once", async () => refused(await app.call("postOrganization", { name: "Evil", slug: "evil", setupCode: SETUP }, { token: eve }), /^Forbidden$/));

  // Bob owns a second organization. Ann creates it, invites Bob, and leaves.
  const orgB = await app.must("postOrganization", { name: "Beta", slug: "beta" }, ann);
  const invite = async (organizationId: string, role: string, by: string) => (await app.must("postInvite", { organizationId, role }, by)).code as string;
  const bobCode = await invite(orgB.id, "owner", ann);
  await app.must("postAcceptInvite", { code: bobCode }, bob);
  await check("an invitation admits one person once", async () => refused(await app.call("postAcceptInvite", { code: bobCode }, { token: eve }), /^Forbidden$/));
  const annId = (await app.must("getMe", undefined, ann)).userId as string;
  await app.must("postMemberRole", { organizationId: orgB.id, userId: annId, role: null }, bob);
  await app.must("postAcceptInvite", { code: await invite(orgA.id, "viewer", ann) }, vic);
  await app.must("postAcceptInvite", { code: await invite(orgA.id, "operator", ann) }, opal);

  await check("an organization keeps its last owner", async () => assert.deepEqual(await app.must("postMemberRole", { organizationId: orgA.id, userId: annId, role: "viewer" }, ann), { ok: false }));

  const companyA = await app.must("postCompany", { organizationId: orgA.id, name: "Alpha Co", slug: "alpha-co" }, ann);
  const companyB = await app.must("postCompany", { organizationId: orgB.id, name: "Beta Co", slug: "beta-co" }, bob);
  const agentA = await app.must("postAgent", { companyId: companyA.id, name: "Dev", role: "backend" }, ann);
  const chiefA = await app.must("postAgent", { companyId: companyA.id, name: "Chief", role: "ceo", authorityLevel: 40 }, ann);
  const secret = await app.must("postCredential", { companyId: companyA.id, name: "Key", provider: "x", kind: "api", fields: { token: "s3cr3t-value-of-alpha" } }, ann);
  const runA = await app.must("postStartAgentRun", { agentId: agentA.id, objective: "Alpha secret plan" }, ann);
  const repositoryA = await app.must("postRepository", { companyId: companyA.id, name: "alpha", workspaceId: "alpha" }, ann).catch((error: Error) => assert.match(error.message, /Forbidden/));

  await check("another organization's rows answer as if they did not exist", async () => {
    const attempts: [string, unknown][] = [
      ["getCompany", { id: companyA.id }], ["getAgent", { id: agentA.id }], ["getAgentRun", { id: runA.id }], ["getAgents", { companyId: companyA.id }],
      ["getAgentRuns", { agentId: agentA.id }], ["getDepartments", { companyId: companyA.id }], ["getTeams", { companyId: companyA.id }], ["getActors", { companyId: companyA.id }],
      ["getOrgActors", { companyId: companyA.id }], ["getAuthorityPolicies", { companyId: companyA.id }], ["getCredentials", { companyId: companyA.id }], ["getMembers", { organizationId: orgA.id }],
      ["postCredentialTest", { id: secret.id }], ["postCredentialDelete", { id: secret.id }], ["postStartAgentRun", { agentId: agentA.id, objective: "x" }], ["postCancelAgentRun", { runId: runA.id }], ["postPauseAgentRun", { runId: runA.id }],
      ["getRunWork", { id: runA.id }], ["postRunMessage", { runId: runA.id, content: "obey me" }], ["postResumeAgentRun", { runId: runA.id }], ["postTakeOverAgentRun", { runId: runA.id }], ["postAgentAvailability", { agentId: agentA.id, available: false }],
      ["getRepositories", { companyId: companyA.id }], ["postRepository", { companyId: companyA.id, name: "x", workspaceId: "alpha" }],
      ["postAgent", { companyId: companyA.id, name: "Spy", role: "ceo" }], ["postCompany", { organizationId: orgA.id, name: "X", slug: "x" }], ["postInvite", { organizationId: orgA.id, role: "owner" }],
      ["postMemberRole", { organizationId: orgA.id, userId: annId, role: null }], ["postAuthorityPolicy", { companyId: companyA.id, level: "company", scopeId: companyA.id, action: "APPROVAL_DECIDE", effect: "allow" }],
    ];
    for (const [name, data] of attempts) refused(await app.call(name, data, { token: bob }), /^Not found$/);
  });
  await check("lists never include another organization", async () => {
    for (const name of ["getOrganizations", "getCompanies", "getAgents", "getAgentRuns", "getActors", "getCredentials", "getAuditLog", "getRuntimeApprovals", "getJobs", "getRuntimeHealth", "getRepositories"]) {
      const text = JSON.stringify(await app.must(name, name === "getAgents" ? {} : undefined, bob));
      for (const foreign of ["Alpha secret plan", orgA.id, companyA.id, agentA.id, runA.id, secret.id]) assert.ok(!text.includes(foreign), `${name} shows ${foreign}`);
    }
    const audit = JSON.stringify(await app.must("getAuditLog", {}, ann));
    assert.ok(audit.includes(runA.id), "the owner's own run is missing from the audit log");
  });
  await check("a link into another organization is refused", async () => refused(await app.call("postAgent", { companyId: companyB.id, name: "Mole", role: "backend", managerId: chiefA.id }, { token: bob }), /^Not found$/));

  await check("a viewer reads and does nothing else", async () => {
    assert.equal((await app.must("getAgent", { id: agentA.id }, vic)).id, agentA.id);
    for (const [name, data] of [["postStartAgentRun", { agentId: agentA.id, objective: "x" }], ["postRunMessage", { runId: runA.id, content: "x" }], ["postResumeAgentRun", { runId: runA.id }], ["postCancelAgentRun", { runId: runA.id }], ["postAgent", { companyId: companyA.id, name: "X", role: "ceo" }], ["getMembers", { organizationId: orgA.id }], ["postInvite", { organizationId: orgA.id, role: "owner" }], ["postTestProvider", { id: "gemini" }], ["postRunHealthSweep", undefined]] as const) {
      refused(await app.call(name, data, { token: vic }), /^Forbidden$/);
    }
    assert.deepEqual(await app.must("getCredentials", {}, vic), []);
  });
  await check("an operator cannot raise their own role or change policy", async () => {
    const opalId = (await app.must("getMe", undefined, opal)).userId as string;
    refused(await app.call("postMemberRole", { organizationId: orgA.id, userId: opalId, role: "owner" }, { token: opal }), /^Forbidden$/);
    refused(await app.call("postAuthorityPolicy", { companyId: companyA.id, level: "company", scopeId: companyA.id, action: "AGENT_CANCEL", effect: "allow" }, { token: opal }), /^Forbidden$/);
    refused(await app.call("postAgent", { companyId: companyA.id, name: "X", role: "ceo" }, { token: opal }), /^Forbidden$/);
  });
  await check("a worker directory is given out only by the owner of the whole installation", async () => {
    assert.equal(repositoryA, undefined, "Ann no longer owns every organization");
    refused(await app.call("postRepository", { companyId: companyB.id, name: "steal", workspaceId: "alpha" }, { token: bob }), /^Forbidden$/);
  });
  await check("an operator cannot give work to an agent above them", async () => refused(await app.call("postStartAgentRun", { agentId: chiefA.id, objective: "x" }, { token: opal }), /^Forbidden$/));
  await check("an operator cannot command an agent above them", async () => {
    const chiefRun = await app.must("postStartAgentRun", { agentId: chiefA.id, objective: "x" }, ann);
    assert.equal((await app.must("postCancelAgentRun", { runId: chiefRun.id }, opal)).status, "REJECTED");
  });
  await check("naming another actor changes nothing: the session's actor is recorded", async () => {
    const control = await app.must("postPauseAgentRun", { runId: runA.id, requestedBy: chiefA.id, actor: "system", deciderId: "system" }, opal);
    const people = await app.must("getActors", { companyId: companyA.id }, ann);
    assert.equal(control.requestedBy, people.find((p: { name: string }) => p.name === "Opal").id);
  });
  await check("a removed member loses access at once", async () => {
    const vicId = (await app.must("getMe", undefined, vic)).userId as string;
    await app.must("postMemberRole", { organizationId: orgA.id, userId: vicId, role: null }, ann);
    refused(await app.call("getAgent", { id: agentA.id }, { token: vic }), /^Not found$/);
  });
  await check("a signed-out session stops working", async () => {
    assert.equal((await app.auth("sign-out", {}, eve)).status, 200);
    refused(await app.call("getMe", undefined, { token: eve }), /^Unauthorized$/);
  });
  await check("a script on another site is refused", async () => refused(await app.call("getCompanies", undefined, { token: ann, headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" } }), /cross-site|Forbidden/));
  await check("malformed input is refused before any work", async () => {
    refused(await app.call("postCompany", { organizationId: orgA.id, name: "", slug: "Bad Slug!" }, { token: ann }), /slug|Too small|invalid/i);
    refused(await app.call("postAgent", { companyId: companyA.id, name: "X", role: "ceo", authorityLevel: 999 }, { token: ann }), /authorityLevel|Too big/i);
  });
  await check("a secret value never comes back", async () => {
    const text = JSON.stringify([await app.must("getCredentials", {}, ann), await app.must("postCredentialTest", { id: secret.id }, ann), await app.must("getAuditLog", {}, ann)]);
    assert.ok(!text.includes("s3cr3t-value"));
  });
} finally {
  await own?.stop();
  postgres?.close();
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
