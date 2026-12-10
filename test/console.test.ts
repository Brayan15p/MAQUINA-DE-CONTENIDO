import { test } from "node:test";
import assert from "node:assert/strict";
import { authorized } from "../api/state.js";
import { workerAuthorized } from "../api/upload-token.js";

test("console API fails closed and checks the access key", () => {
  const env = { ...process.env };
  try {
    delete process.env.CONSOLE_ACCESS_KEY;
    delete process.env.CONSOLE_ALLOW_OPEN;
    assert.equal(authorized("Bearer anything"), false, "no key configured means no access");
    process.env.CONSOLE_ACCESS_KEY = "s3cret-key";
    assert.equal(authorized(undefined), false);
    assert.equal(authorized("Bearer wrong"), false);
    assert.equal(authorized("Bearer s3cret-key"), true);
    process.env.CONSOLE_ALLOW_OPEN = "1";
    assert.equal(authorized("Bearer wrong"), false, "a configured key cannot be bypassed");
  } finally {
    process.env = env;
  }
});

test("upload-token broker refuses a missing or weak worker secret", () => {
  const env = { ...process.env };
  try {
    delete process.env.WORKER_UPLOAD_SECRET;
    assert.equal(workerAuthorized("Bearer x"), false);
    process.env.WORKER_UPLOAD_SECRET = "short";
    assert.equal(workerAuthorized("Bearer short"), false, "secrets under 32 chars are rejected");
    process.env.WORKER_UPLOAD_SECRET = "a".repeat(40);
    assert.equal(workerAuthorized(`Bearer ${"a".repeat(40)}`), true);
    assert.equal(workerAuthorized(`Bearer ${"a".repeat(39)}`), false);
  } finally {
    process.env = env;
  }
});
