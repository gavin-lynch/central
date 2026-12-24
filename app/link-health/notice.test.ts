import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildDigest,
  buildNotice,
  DIGEST_LIST_MAX,
  MAX_NOTICES,
  noticeStage,
} from "./notice";

const strings = {
  first: {
    buttonText: "Review {meeting}",
    headline: "We could not join {meeting} on two checks.",
    instructions: "It is still listed publicly.",
    subject: "A link on your listing may need updating",
  },
  last: {
    buttonText: "Update the link",
    headline: "{meeting} still did not let anyone in.",
    instructions: "This is the last automatic reminder.",
    subject: "Second check: {meeting} still looks broken",
  },
};

test("at most two notices are ever sent", () => {
  assert.equal(noticeStage(0), 1);
  assert.equal(noticeStage(1), 2);
  assert.equal(noticeStage(2), null);
  assert.equal(noticeStage(99), null);
  assert.equal(MAX_NOTICES, 2);
});

test("the first notice names the meeting but not the failure count", () => {
  const notice = buildNotice({
    groupName: "Monday Group",
    meetingName: "Monday Step Study",
    stage: 1,
    strings,
  });
  assert.equal(notice.subject, "A link on your listing may need updating");
  assert.equal(
    notice.headline,
    "We could not join Monday Step Study on two checks.",
  );
});

test("the second notice is different words, not the same email twice", () => {
  const first = buildNotice({
    groupName: "g",
    meetingName: "m",
    stage: 1,
    strings,
  });
  const last = buildNotice({
    groupName: "g",
    meetingName: "m",
    stage: 2,
    strings,
  });
  assert.notEqual(first.subject, last.subject);
  assert.notEqual(first.instructions, last.instructions);
  assert.match(last.subject, /m/);
});

test("placeholders are filled and unknown ones are left alone", () => {
  const notice = buildNotice({
    groupName: "Monday Group",
    meetingName: "Monday Step Study",
    stage: 1,
    strings: {
      first: { ...strings.first, subject: "{group} / {meeting} / {nope}" },
      last: strings.last,
    },
  });
  assert.equal(notice.subject, "Monday Group / Monday Step Study / {nope}");
});

test("no notice claims the meeting was removed or is fake", () => {
  // Guards the promise made to groups: annotate, never hide.
  for (const stage of [1, 2] as const) {
    const notice = buildNotice({
      groupName: "g",
      meetingName: "m",
      stage,
      strings,
    });
    const text = [
      notice.subject,
      notice.headline,
      notice.instructions,
      notice.buttonText,
    ].join(" ");
    assert.doesNotMatch(text, /removed|deleted|hidden|suspended|fake/i);
  }
});
const digestStrings = {
  buttonText: "Review the meetings",
  headline: "We could not join {count} of your meetings: {list}.",
  instructions: "They are still listed.",
  lastNote: "Last reminder for some.",
  lastAll: "Last reminder.",
  subjectLast: "Second check: {count} links",
  more: "{list} and {count} more",
  subject: "{count} links may need updating",
};

test("one email names several meetings, and counts the rest past ten", () => {
  const two = buildDigest({
    meetings: [
      { name: "Mon", stage: 1 },
      { name: "Tue", stage: 1 },
    ],
    groupNames: ["G"],
    strings: digestStrings,
  });
  assert.equal(two.subject, "2 links may need updating");
  assert.equal(two.headline, "We could not join 2 of your meetings: Mon, Tue.");
  assert.equal(two.instructions, "They are still listed.");

  const many = Array.from({ length: DIGEST_LIST_MAX + 3 }, (_, i) => ({
    name: `M${i}`,
    stage: 1 as const,
  }));
  const cut = buildDigest({
    meetings: many,
    groupNames: ["G"],
    strings: digestStrings,
  });
  assert.match(cut.headline, /M9 and 3 more\.$/);
  assert.doesNotMatch(cut.headline, /M10/);
});

test("the digest says when some meetings are on their last reminder", () => {
  const d = buildDigest({
    meetings: [
      { name: "Mon", stage: 1 },
      { name: "Tue", stage: 2 },
    ],
    groupNames: ["G"],
    strings: digestStrings,
  });
  assert.equal(
    d.instructions,
    "They are still listed. Last reminder for some.",
  );
  assert.equal(d.subject, "2 links may need updating");
  const all = buildDigest({
    meetings: [
      { name: "Mon", stage: 2 },
      { name: "Tue", stage: 2 },
    ],
    groupNames: ["G"],
    strings: digestStrings,
  });
  assert.equal(all.instructions, "They are still listed. Last reminder.");
  assert.equal(all.subject, "Second check: 2 links");
});
