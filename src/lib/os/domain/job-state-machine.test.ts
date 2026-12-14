import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canTransitionJob, createBackgroundJob, isJobTerminal, transitionJob, InvalidJobTransitionError, JobTerminalError } from "./job-state-machine.ts";

describe("job state machine — valid transitions", () => {
  it("QUEUED -> CLAIMED -> RUNNING -> SUCCEEDED", () => {
    assert.equal(canTransitionJob("QUEUED", "CLAIMED"), true);
    assert.equal(canTransitionJob("CLAIMED", "RUNNING"), true);
    assert.equal(canTransitionJob("RUNNING", "SUCCEEDED"), true);
  });

  it("RUNNING -> RETRY_WAIT -> QUEUED", () => {
    assert.equal(canTransitionJob("RUNNING", "RETRY_WAIT"), true);
    assert.equal(canTransitionJob("RETRY_WAIT", "QUEUED"), true);
  });

  it("RUNNING -> FAILED -> DEAD_LETTER", () => {
    assert.equal(canTransitionJob("RUNNING", "FAILED"), true);
    assert.equal(canTransitionJob("FAILED", "DEAD_LETTER"), true);
  });

  it("QUEUED/CLAIMED/RETRY_WAIT -> CANCELLED", () => {
    assert.equal(canTransitionJob("QUEUED", "CANCELLED"), true);
    assert.equal(canTransitionJob("CLAIMED", "CANCELLED"), true);
    assert.equal(canTransitionJob("RETRY_WAIT", "CANCELLED"), true);
  });
});

describe("job state machine — invalid transitions", () => {
  it("SUCCEEDED/DEAD_LETTER/CANCELLED are terminal with no outgoing edges", () => {
    assert.equal(isJobTerminal("SUCCEEDED"), true);
    assert.equal(isJobTerminal("DEAD_LETTER"), true);
    assert.equal(isJobTerminal("CANCELLED"), true);
    assert.equal(canTransitionJob("SUCCEEDED", "QUEUED"), false);
  });

  it("QUEUED cannot jump straight to RUNNING or SUCCEEDED", () => {
    assert.equal(canTransitionJob("QUEUED", "RUNNING"), false);
    assert.equal(canTransitionJob("QUEUED", "SUCCEEDED"), false);
  });

  it("transitionJob throws InvalidJobTransitionError on an illegal edge", () => {
    const job = createBackgroundJob({ id: "job_1", type: "test", payload: {} });
    assert.throws(() => transitionJob(job, { to: "SUCCEEDED" }), InvalidJobTransitionError);
  });

  it("transitionJob throws JobTerminalError once terminal", () => {
    let job = createBackgroundJob({ id: "job_2", type: "test", payload: {} });
    job = transitionJob(job, { to: "CANCELLED" });
    assert.throws(() => transitionJob(job, { to: "QUEUED" }), JobTerminalError);
  });
});

describe("createBackgroundJob defaults", () => {
  it("starts QUEUED, attempt 0, leaseToken 0, no lease owner", () => {
    const job = createBackgroundJob({ id: "job_3", type: "agent.health.sweep", payload: { x: 1 } });
    assert.equal(job.state, "QUEUED");
    assert.equal(job.attempt, 0);
    assert.equal(job.leaseToken, 0);
    assert.equal(job.leaseOwner, null);
    assert.equal(job.priority, "NORMAL");
    assert.equal(job.maxAttempts, 5);
  });
});
