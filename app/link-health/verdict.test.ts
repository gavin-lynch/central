import assert from "node:assert/strict";
import test from "node:test";
import {
  applyProbeOutcome,
  EMPTY_STREAK,
  publicStatus,
  resetForNewUrl,
  type ProbeOutcome,
} from "./verdict";

const T0 = new Date("2026-12-18T09:00:00.000Z");
const T1 = new Date("2026-12-19T09:00:00.000Z");
const T2 = new Date("2026-12-20T09:00:00.000Z");

function outcome(status: ProbeOutcome["status"], checkedAt = T0): ProbeOutcome {
  return {
    status,
    reason: status,
    httpStatus: null,
    durationMs: 10,
    checkedAt,
  };
}

test("one failure is never a confirmation", () => {
  const first = applyProbeOutcome(EMPTY_STREAK, outcome("invalid_link", T0));
  assert.equal(first.consecutiveFailures, 1);
  assert.equal(first.confirmedInvalidAt, null);
  assert.equal(first.newlyConfirmed, false);
  assert.equal(publicStatus(first), null);
});

test("two consecutive failures confirm, and only once", () => {
  const first = applyProbeOutcome(EMPTY_STREAK, outcome("invalid_link", T0));
  const second = applyProbeOutcome(first, outcome("invalid_link", T1));
  assert.equal(second.consecutiveFailures, 2);
  assert.equal(second.newlyConfirmed, true);
  assert.equal(second.confirmedInvalidAt?.toISOString(), T1.toISOString());
  assert.equal(publicStatus(second), "invalid");

  const third = applyProbeOutcome(second, outcome("invalid_link", T2));
  assert.equal(third.newlyConfirmed, false);
  assert.equal(
    third.confirmedInvalidAt?.toISOString(),
    T1.toISOString(),
    "confirmation keeps its original timestamp",
  );
});

test("a throttle between failures does not advance or reset the streak", () => {
  const first = applyProbeOutcome(EMPTY_STREAK, outcome("invalid_link", T0));
  const throttled = applyProbeOutcome(first, outcome("rate_limited", T1));
  assert.deepEqual(
    {
      failures: throttled.consecutiveFailures,
      confirmed: throttled.confirmedInvalidAt,
    },
    { failures: 1, confirmed: null },
  );
  assert.equal(throttled.published, false);

  const confirmed = applyProbeOutcome(throttled, outcome("invalid_link", T2));
  assert.equal(
    confirmed.newlyConfirmed,
    true,
    "the second real failure still confirms",
  );
});

test("a blocked or errored probe never confirms on its own", () => {
  for (const status of [
    "blocked",
    "network_error",
    "invalid_format",
    "non_zoom",
  ] as const) {
    const state = applyProbeOutcome(EMPTY_STREAK, outcome(status));
    assert.equal(state.confirmedInvalidAt, null);
    assert.equal(state.published, false);
  }
});

test("a success clears the streak and any confirmation", () => {
  const confirmed = applyProbeOutcome(
    applyProbeOutcome(EMPTY_STREAK, outcome("invalid_link", T0)),
    outcome("invalid_link", T1),
  );
  const recovered = applyProbeOutcome(confirmed, outcome("valid", T2));
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.firstFailedAt, null);
  assert.equal(recovered.confirmedInvalidAt, null);
  assert.equal(recovered.published, true);
});

test("a group that fixes its URL inherits nothing", () => {
  const confirmed = applyProbeOutcome(
    applyProbeOutcome(EMPTY_STREAK, outcome("invalid_link", T0)),
    outcome("invalid_link", T1),
  );
  const fresh = resetForNewUrl(confirmed);
  assert.equal(fresh.consecutiveFailures, 0);
  assert.equal(fresh.firstFailedAt, null);
  assert.equal(fresh.confirmedInvalidAt, null);
  assert.equal(publicStatus(fresh), null);
});
