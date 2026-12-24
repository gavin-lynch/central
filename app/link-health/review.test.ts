import assert from "node:assert/strict";
import test from "node:test";

import { applyReview } from "./review";

const text = {
  valid: "A person marked this working",
  invalid_link: "A person marked this broken",
};
const external = {
  status: "blocked",
  kind: "external_meeting",
  reason: "Zoom asks…",
};

test("review: the same 🟠 page keeps the person's answer", () => {
  const r = applyReview(
    external,
    { reviewedAs: "valid", reviewedKind: "external_meeting" },
    text,
  );
  assert.equal(r.keepReview, true);
  assert.equal(r.outcome.status, "valid");
  assert.equal(r.outcome.kind, "external_meeting");
  assert.equal(r.outcome.reason, text.valid);
  const broken = applyReview(
    external,
    { reviewedAs: "invalid_link", reviewedKind: "external_meeting" },
    text,
  );
  assert.equal(broken.outcome.status, "invalid_link");
});

test("review: a different answer from Zoom clears it", () => {
  const review = { reviewedAs: "valid", reviewedKind: "external_meeting" };
  for (const outcome of [
    { status: "invalid_link", kind: "not_found", reason: "invalid" },
    { status: "valid", kind: "pre_join", reason: "ok" },
    {
      status: "blocked",
      kind: "registration_open",
      reason: "a different 🟠 page",
    },
  ]) {
    const r = applyReview(outcome, review, text);
    assert.equal(r.keepReview, false);
    assert.deepEqual(r.outcome, outcome, "recorded as Zoom said");
  }
});

test("review: a check without an answer leaves it in place", () => {
  const r = applyReview(
    { status: "rate_limited", reason: "bot check" },
    { reviewedAs: "valid", reviewedKind: "external_meeting" },
    text,
  );
  assert.equal(r.keepReview, true);
  assert.equal(r.outcome.status, "rate_limited");
});

test("review: no review, nothing changes", () => {
  const r = applyReview(
    external,
    { reviewedAs: null, reviewedKind: null },
    text,
  );
  assert.deepEqual(r, { outcome: external, keepReview: false });
});
