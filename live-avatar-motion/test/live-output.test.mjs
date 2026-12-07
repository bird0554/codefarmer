import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LIVE_ACTOR_HEIGHT,
  LIVE_ACTOR_WIDTH,
  openLiveOutput,
  projectLiveActorPoint,
} from "../src/live-output.ts";

function createCanvasStub(hasContext) {
  const operations = [];
  const stack = [];
  const context = {
    globalCompositeOperation: "source-over",
    clearRect: (...args) => operations.push(["clear", ...args]),
    fillRect: (...args) => operations.push(["fill", ...args]),
    translate: (...args) => operations.push(["translate", ...args]),
    scale: (...args) => operations.push(["scale", ...args]),
    createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    putImageData(data) { operations.push(["put", Uint8ClampedArray.from(data.data)]); },
    drawImage(...args) { operations.push(["draw", this.globalCompositeOperation, ...args]); },
    save() { stack.push(this.globalCompositeOperation); },
    restore() { this.globalCompositeOperation = stack.pop(); },
  };
  return { width: 0, height: 0, style: {}, operations, getContext: () => hasContext ? context : null };
}

function stubWindow(t, { blocked = false, contextFailure = -1 } = {}) {
  const canvases = [];
  const frames = new Map();
  const listeners = new Map();
  let frameId = 0;
  const popup = {
    closed: false,
    focusCalls: 0,
    closeCalls: 0,
    document: {
      body: { style: {}, replaceChildren: () => undefined },
      createElement() {
        const canvas = createCanvasStub(canvases.length !== contextFailure);
        canvases.push(canvas);
        return canvas;
      },
    },
    focus() { this.focusCalls += 1; },
    close() {
      this.closeCalls += 1;
      this.closed = true;
      listeners.get("pagehide")?.();
    },
    requestAnimationFrame(callback) {
      frameId += 1;
      frames.set(frameId, callback);
      return frameId;
    },
    cancelAnimationFrame(id) { frames.delete(id); },
    addEventListener(event, callback) { listeners.set(event, callback); },
    removeEventListener(event) { listeners.delete(event); },
  };
  const originalWindow = globalThis.window;
  const originalMediaElement = globalThis.HTMLMediaElement;
  globalThis.window = { open: () => blocked ? null : popup };
  globalThis.HTMLMediaElement = { HAVE_CURRENT_DATA: 2 };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    if (originalMediaElement === undefined) delete globalThis.HTMLMediaElement;
    else globalThis.HTMLMediaElement = originalMediaElement;
  });
  return {
    popup,
    canvases,
    frames,
    listeners,
    drawFrame() {
      const [id, draw] = frames.entries().next().value;
      frames.delete(id);
      draw();
    },
  };
}

const actorFrame = { width: 360, height: 240 };
const source = { readyState: 2, videoWidth: 1920, videoHeight: 1080, paused: true };
const alphaValues = [0, 1, 0.2, NaN];
const personMask = { width: 2, height: 2, getAsFloat32Array: () => Float32Array.from(alphaValues) };

test("projects points through the centered upper video crop and optional mirror", () => {
  const point = { x: 0.3125, y: 0.25 };
  assert.deepEqual(projectLiveActorPoint(point, 1920, 1080, false), { x: 5 / 18, y: 0.25 });
  assert.deepEqual(projectLiveActorPoint(point, 1920, 1080, true), { x: 13 / 18, y: 0.25 });
  assert.deepEqual(projectLiveActorPoint({ x: 0.5, y: 0.5 }, 480, 720, false), { x: 0.5, y: 0.5 });
});

test("composites video matte and room beneath the actor with the normal source in the lower panel", (t) => {
  const { popup, canvases, drawFrame } = stubWindow(t);
  const stop = openLiveOutput({ actorFrame, source, mirrored: () => true, onClose() {} });
  const [output, room, sample, matte] = canvases;
  assert.equal(popup.focusCalls, 1);
  assert.deepEqual([output.width, output.height], [720, 1280]);
  assert.deepEqual([room.width, room.height], [LIVE_ACTOR_WIDTH, LIVE_ACTOR_HEIGHT]);
  stop.setPersonMask(personMask);
  drawFrame();

  const [alpha] = matte.operations.filter(([op]) => op === "put").map(([, data]) => [...data].filter((_, i) => i % 4 === 3));
  assert.deepEqual(alpha, [0, 255, 128, 255]);
  assert.deepEqual(sample.operations.map(([op]) => op), [
    "clear", "translate", "scale", "draw", "translate", "scale", "draw",
  ]);
  assert.deepEqual(sample.operations.filter(([op]) => op === "draw"), [
    ["draw", "source-over", source, 150, 0, 1620, 1080, 0, 0, 720, 480],
    ["draw", "destination-out", matte, 0.15625, 0, 1.6875, 2, 0, 0, 720, 480],
  ]);
  assert.deepEqual(room.operations.slice(-1), [["draw", "source-over", sample, 0, 0]]);
  const layers = output.operations.filter(([op]) => op === "draw").slice(-3);
  assert.deepEqual(layers, [
    ["draw", "source-over", room, 0, 0],
    ["draw", "source-over", actorFrame, 0, 0, 720, 480],
    ["draw", "source-over", source, 474, 0, 972, 1080, 0, 480, 720, 800],
  ]);
  stop();
});

test("retains the last room when the matte is missing and resets it if the video projection changes", (t) => {
  const { canvases } = stubWindow(t);
  let mirror = false;
  const stop = openLiveOutput({ actorFrame, source, mirrored: () => mirror, onClose() {} });
  const [, room] = canvases;
  stop.setPersonMask(personMask);
  assert.deepEqual(room.operations.map(([op]) => op), ["clear", "draw"]);
  stop.setPersonMask(null);
  stop.setPersonMask({ ...personMask, getAsFloat32Array() { throw new Error("expired"); } });
  assert.deepEqual(room.operations.map(([op]) => op), ["clear", "draw"]);
  stop.setPersonMask(personMask);
  mirror = true;
  stop.setPersonMask(personMask);
  assert.deepEqual(room.operations.map(([op]) => op), ["clear", "draw", "draw", "clear", "draw"]);
  stop();
});

test("pagehide and explicit closure stop rendering, notify once, and release the callback", (t) => {
  const { popup, frames, listeners } = stubWindow(t);
  let closeCount = 0;
  const stop = openLiveOutput({ actorFrame, source, mirrored: () => false, onClose: () => { closeCount += 1; } });
  assert.equal(frames.size, 1);
  popup.close();
  stop();
  stop.setPersonMask({ ...personMask, getAsFloat32Array() { assert.fail("closed popup consumed a mask"); } });
  assert.equal(frames.size, 0);
  assert.equal(listeners.size, 0);
  assert.equal(popup.closeCalls, 1);
  assert.equal(closeCount, 1);
});

test("reports a blocked popup", (t) => {
  stubWindow(t, { blocked: true });
  assert.throws(() => openLiveOutput({ actorFrame, source, mirrored: () => false, onClose() {} }), /无法打开直播分屏/);
});

test("closes the popup when a compositor canvas cannot be initialized", (t) => {
  const { popup, frames } = stubWindow(t, { contextFailure: 2 });
  assert.throws(() => openLiveOutput({ actorFrame, source, mirrored: () => false, onClose() {} }), /无法初始化直播分屏画布/);
  assert.equal(popup.closeCalls, 1);
  assert.equal(frames.size, 0);
});
