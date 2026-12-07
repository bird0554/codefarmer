import type { Detection, FilesetResolver } from "@mediapipe/tasks-vision";
import type { Landmark } from "./avatar-engine";

const PHONE_LABEL = "cell phone";
const ACQUIRE_SCORE = 0.42;
const KEEP_SCORE = 0.30;
const MIN_WRIST_VISIBILITY = 0.5;
const HOLD_MS = 420;
const WRISTS = [
  { hand: "left", index: 15 },
  { hand: "right", index: 16 },
] as const;

export type PhoneHand = (typeof WRISTS)[number]["hand"];

export type TrackedPhone = {
  hand: PhoneHand;
  box: { x: number; y: number; width: number; height: number };
  score: number;
};

type Match = TrackedPhone & { distance: number };

export async function createPhoneDetector(
  vision: Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>,
) {
  const { ObjectDetector } = await import("@mediapipe/tasks-vision");
  return ObjectDetector.createFromOptions(vision, {
    baseOptions: { modelAssetPath: "/models/efficientdet_lite0.tflite", delegate: "CPU" },
    runningMode: "VIDEO",
    categoryAllowlist: [PHONE_LABEL],
    scoreThreshold: KEEP_SCORE,
    maxResults: 4,
  });
}

function phoneMatches(
  detections: readonly Detection[],
  pose: readonly Landmark[],
  width: number,
  height: number,
  previousHand: PhoneHand | undefined,
) {
  const shortSide = Math.min(width, height);
  const leftShoulder = pose[11];
  const rightShoulder = pose[12];
  const shoulderDistance = leftShoulder && rightShoulder
    ? Math.hypot((leftShoulder.x - rightShoulder.x) * width, (leftShoulder.y - rightShoulder.y) * height)
    : shortSide * 0.18;
  const wristRange = Math.max(shortSide * 0.035, Math.min(shortSide * 0.11, shoulderDistance * 0.45));
  const matches: Match[] = [];

  for (const detection of detections) {
    const phone = detection.categories.find((category) => category.categoryName === PHONE_LABEL);
    const bounds = detection.boundingBox;
    if (!phone || !Number.isFinite(phone.score) || phone.score < KEEP_SCORE || !bounds) continue;

    const x = Math.max(0, bounds.originX);
    const y = Math.max(0, bounds.originY);
    const right = Math.min(width, bounds.originX + bounds.width);
    const bottom = Math.min(height, bounds.originY + bounds.height);
    if (!(right > x && bottom > y)) continue;

    for (const { hand, index } of WRISTS) {
      const wrist = pose[index];
      const requiredScore = hand === previousHand ? KEEP_SCORE : ACQUIRE_SCORE;
      if (phone.score < requiredScore || !wrist || (wrist.visibility ?? 1) < MIN_WRIST_VISIBILITY) continue;

      const wristX = wrist.x * width;
      const wristY = wrist.y * height;
      if (!(wristX >= 0 && wristX <= width && wristY >= 0 && wristY <= height)) continue;

      const edgeDistance = Math.hypot(Math.max(0, x - wristX, wristX - right), Math.max(0, y - wristY, wristY - bottom));
      if (edgeDistance > wristRange) continue;

      const centerDistance = Math.hypot(wristX - (x + right) / 2, wristY - (y + bottom) / 2);
      matches.push({
        hand,
        box: { x: x / width, y: y / height, width: (right - x) / width, height: (bottom - y) / height },
        score: phone.score,
        distance: (edgeDistance + centerDistance * 0.35) / shortSide,
      });
    }
  }

  return matches.sort((first, second) => first.distance - second.distance || second.score - first.score);
}

export class PhoneTracker {
  private phone: TrackedPhone | null = null;
  private lastMatchAt = -Infinity;
  private pending: { hand: PhoneHand; timestamp: number } | null = null;

  reset() {
    this.phone = null;
    this.lastMatchAt = -Infinity;
    this.pending = null;
  }

  update(
    detections: readonly Detection[],
    pose: readonly Landmark[] | null,
    width: number,
    height: number,
    timestampMs: number,
  ): TrackedPhone | null {
    if (timestampMs < this.lastMatchAt || timestampMs - this.lastMatchAt > HOLD_MS) this.phone = null;

    const matches = pose && width > 0 && height > 0
      ? phoneMatches(detections, pose, width, height, this.phone?.hand)
      : [];
    const best = matches[0];
    if (!best) {
      this.pending = null;
      return this.phone;
    }

    const currentHand = matches.find((match) => match.hand === this.phone?.hand);
    const match = currentHand && currentHand.distance <= best.distance + 0.022 ? currentHand : best;
    const pendingDelay = this.pending ? timestampMs - this.pending.timestamp : -1;
    if (match.hand === this.phone?.hand || (this.pending?.hand === match.hand && pendingDelay > 0 && pendingDelay <= HOLD_MS)) {
      const { hand, box, score } = match;
      this.phone = { hand, box, score };
      this.lastMatchAt = timestampMs;
      this.pending = null;
    } else {
      this.pending = { hand: match.hand, timestamp: timestampMs };
    }

    return this.phone;
  }
}
