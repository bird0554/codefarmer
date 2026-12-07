import assert from "node:assert/strict";
import { test } from "node:test";
import { PhoneTracker } from "../src/phone-tracking.ts";

function pose() {
  const landmarks = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 1 }));
  landmarks[11] = { x: 0.4, y: 0.35, visibility: 1 };
  landmarks[12] = { x: 0.6, y: 0.35, visibility: 1 };
  landmarks[15] = { x: 0.3, y: 0.5, visibility: 1 };
  landmarks[16] = { x: 0.7, y: 0.5, visibility: 1 };
  return landmarks;
}

function phone(x = 230, y = 260, label = "cell phone", score = 0.9) {
  return [{
    categories: [{ categoryName: label, score }],
    boundingBox: { originX: x, originY: y, width: 60, height: 80 },
  }];
}

test("confirms a phone close to the left wrist and reports its normalized box", () => {
  const tracker = new PhoneTracker();
  assert.equal(tracker.update(phone(), pose(), 640, 480, 100), null);
  assert.deepEqual(tracker.update(phone(), pose(), 640, 480, 150), {
    hand: "left",
    box: { x: 230 / 640, y: 260 / 480, width: 60 / 640, height: 80 / 480 },
    score: 0.9,
  });
});

test("rejects other objects, distant phones, weak detections, and invisible wrists", () => {
  const tracker = new PhoneTracker();
  const landmarks = pose();
  assert.equal(tracker.update(phone(230, 260, "book"), landmarks, 640, 480, 100), null);
  assert.equal(tracker.update(phone(5), landmarks, 640, 480, 150), null);
  assert.equal(tracker.update(phone(230, 260, "cell phone", 0.2), landmarks, 640, 480, 200), null);
  landmarks[15] = { ...landmarks[15], visibility: 0.1 };
  assert.equal(tracker.update(phone(), landmarks, 640, 480, 250), null);
});

test("holds short detector gaps and expires the phone after the timeout", () => {
  const tracker = new PhoneTracker();
  tracker.update(phone(), pose(), 640, 480, 100);
  tracker.update(phone(), pose(), 640, 480, 150);
  assert.equal(tracker.update([], pose(), 640, 480, 500)?.hand, "left");
  assert.equal(tracker.update([], pose(), 640, 480, 571), null);
});

test("requires stable evidence before switching the tracked hand", () => {
  const tracker = new PhoneTracker();
  tracker.update(phone(), pose(), 640, 480, 100);
  tracker.update(phone(), pose(), 640, 480, 150);
  assert.equal(tracker.update(phone(475), pose(), 640, 480, 200)?.hand, "left");
  assert.equal(tracker.update(phone(475), pose(), 640, 480, 250)?.hand, "right");
});
