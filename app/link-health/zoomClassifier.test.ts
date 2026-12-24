/**
 * The tests that matter.
 *
 * Central has no test suite. This file is the counter-argument: the classifier
 * decides whether a working group's meeting gets labelled dead, so it is the
 * one piece of code that must be pinned down by tests before anything writes a
 * verdict into the database.
 *
 * Run with `npm test` (node:test + esbuild-register; no extra dependency).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { classifyZoomJoinApiResponse } from "./zoomClassifier";
import { probeKey } from "./probe.server";

/** Build a raw join-API payload the way Zoom returns it. */
function payload(body: Record<string, unknown>, httpStatus = 200) {
  return classifyZoomJoinApiResponse({
    httpStatus,
    payload: JSON.stringify({ status: false, result: null, ...body }),
  });
}

test("status:true is valid", () => {
  assert.equal(payload({ status: true }).status, "valid");
});

test("3001 (meeting does not exist) is invalid_link", () => {
  const result = payload({
    errorCode: 3001,
    errorMessage: "This meeting link is invalid",
  });
  assert.equal(result.status, "invalid_link");
});

test("3610 (MEETING_NOT_EXIST_ALT) is invalid_link", () => {
  assert.equal(
    payload({ errorCode: 3610, errorMessage: "error" }).status,
    "invalid_link",
  );
});

// The regression this file exists to prevent: 3004 means WRONG MEETING
// PASSWORD, i.e. the meeting EXISTS. Treating it as invalid falsely accused
// representatives of dead links.
test("3004 (wrong passcode) is valid — the meeting exists", () => {
  assert.equal(
    payload({ errorCode: 3004, errorMessage: "error" }).status,
    "valid",
  );
});

const EXISTENCE_CODES: [number, string][] = [
  [3003, "Not meeting host"],
  [3005, "Another meeting is running"],
  [3008, "Meeting has not started"],
  [3009, "Removed from meeting"],
  [3051, "Sign in to join this meeting"],
  [3603, "Does not support web client"],
  [3611, "Use desktop or mobile"],
  [3620, "Email blocked by administrator"],
];

for (const [code, message] of EXISTENCE_CODES) {
  test(`code ${code} proves existence and is valid`, () => {
    assert.equal(
      payload({ errorCode: code, errorMessage: message }).status,
      "valid",
    );
  });
}

for (const code of [9505, 9503, 1003]) {
  test(`throttle-ish code ${code} is rate_limited`, () => {
    const result = payload({ errorCode: code, errorMessage: "error" });
    assert.equal(result.status, "rate_limited");
  });
}

test("an unknown code is never invalid_link (treated as unverified)", () => {
  const result = payload({ errorCode: 424242, errorMessage: "something new" });
  assert.equal(result.status, "blocked");
});

test("HTTP 500 is rate_limited", () => {
  assert.equal(payload({ errorCode: 1234 }, 500).status, "rate_limited");
});

test("non-JSON throttle page is rate_limited", () => {
  const result = classifyZoomJoinApiResponse({
    httpStatus: 200,
    payload: "<html>You are being rate limited</html>",
  });
  assert.equal(result.status, "rate_limited");
});

// --- Probe identity -------------------------------------------------------
// Many directory rows share one Zoom room; the queue must probe it once, and a
// passcode change must not orphan the link's history.

test("probe identity ignores the passcode", () => {
  assert.equal(
    probeKey("https://us02web.zoom.us/j/123456789?pwd=aaa"),
    probeKey("https://us02web.zoom.us/j/123456789?pwd=bbb"),
  );
});

test("probe identity ignores trailing slashes and case in the host", () => {
  assert.equal(
    probeKey("https://US02WEB.ZOOM.US/j/123456789/"),
    probeKey("https://us02web.zoom.us/j/123456789"),
  );
});

test("different meeting ids are different probes", () => {
  assert.notEqual(
    probeKey("https://us02web.zoom.us/j/123456789"),
    probeKey("https://us02web.zoom.us/j/987654321"),
  );
});

test("non-Zoom links get their own identity and are never probed", () => {
  assert.equal(
    probeKey("https://meet.google.com/abc-defg-hij"),
    "nonzoom:https://meet.google.com/abc-defg-hij",
  );
});
