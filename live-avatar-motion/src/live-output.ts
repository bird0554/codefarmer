import type { MPMask } from "@mediapipe/tasks-vision";

const WIDTH = 720;
const HEIGHT = 1280;
export const LIVE_ACTOR_WIDTH = WIDTH;
export const LIVE_ACTOR_HEIGHT = 480;
const maxMatteSize = 384;

type PersonMask = Pick<MPMask, "width" | "height" | "getAsFloat32Array">;
type Point = { x: number; y: number };

export type LiveOutput = (() => void) & { setPersonMask(mask: PersonMask | null): void };

function coverCrop(sourceWidth: number, sourceHeight: number, height: number) {
  const scale = Math.max(WIDTH / sourceWidth, height / sourceHeight);
  const width = WIDTH / scale;
  const cropHeight = height / scale;
  return {
    x: (sourceWidth - width) / 2,
    y: (sourceHeight - cropHeight) / 2,
    width,
    height: cropHeight,
  };
}

export function projectLiveActorPoint(
  point: Point,
  sourceWidth: number,
  sourceHeight: number,
  mirrored: boolean,
): Point {
  const crop = coverCrop(sourceWidth, sourceHeight, LIVE_ACTOR_HEIGHT);
  const x = (point.x * sourceWidth - crop.x) / crop.width;
  return {
    x: mirrored ? 1 - x : x,
    y: (point.y * sourceHeight - crop.y) / crop.height,
  };
}

function drawCover(
  ctx: CanvasRenderingContext2D,
  source: HTMLVideoElement | HTMLCanvasElement,
  sourceWidth: number,
  sourceHeight: number,
  top: number,
  height: number,
  mirrored: boolean,
) {
  const crop = coverCrop(sourceWidth, sourceHeight, height);
  ctx.save();
  if (mirrored) {
    ctx.translate(WIDTH, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, top, WIDTH, height);
  ctx.restore();
}

function hasVideoFrame(source: HTMLVideoElement) {
  return source.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && source.videoWidth > 0 && source.videoHeight > 0;
}

function createCanvas(document: Document, width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法初始化直播分屏画布。");
  return { canvas, context };
}

function createRoomBackground(document: Document, source: HTMLVideoElement, mirrored: () => boolean) {
  const room = createCanvas(document, LIVE_ACTOR_WIDTH, LIVE_ACTOR_HEIGHT);
  const sample = createCanvas(document, LIVE_ACTOR_WIDTH, LIVE_ACTOR_HEIGHT);
  const matte = createCanvas(document, 1, 1);
  let alpha: ImageData | undefined;
  let previousWidth = 0;
  let previousHeight = 0;
  let previousMirror = false;

  function sampleRoom(mask: PersonMask | null) {
    if (!mask || !Number.isInteger(mask.width) || !Number.isInteger(mask.height) ||
        mask.width < 1 || mask.height < 1 || !hasVideoFrame(source)) return;
    let confidence: Float32Array;
    try {
      confidence = mask.getAsFloat32Array();
    } catch {
      return;
    }
    if (confidence.length < mask.width * mask.height) return;

    const mirror = mirrored();
    const { videoWidth, videoHeight } = source;
    if (previousWidth !== videoWidth || previousHeight !== videoHeight || previousMirror !== mirror) {
      room.context.clearRect(0, 0, LIVE_ACTOR_WIDTH, LIVE_ACTOR_HEIGHT);
      previousWidth = videoWidth;
      previousHeight = videoHeight;
      previousMirror = mirror;
    }

    const scale = Math.min(1, maxMatteSize / Math.max(mask.width, mask.height));
    const width = Math.max(1, Math.round(mask.width * scale));
    const height = Math.max(1, Math.round(mask.height * scale));
    if (!alpha || alpha.width !== width || alpha.height !== height) {
      matte.canvas.width = width;
      matte.canvas.height = height;
      alpha = matte.context.createImageData(width, height);
    }

    // Protect the foreground region before copying visible pixels into the cached room.
    for (let y = 0; y < height; y += 1) {
      const row = Math.floor((y + 0.5) * mask.height / height) * mask.width;
      for (let x = 0; x < width; x += 1) {
        const probability = confidence[row + Math.floor((x + 0.5) * mask.width / width)];
        alpha.data[(y * width + x) * 4 + 3] = Number.isFinite(probability)
          ? 255 * (probability - 0.08) / 0.24
          : 255;
      }
    }
    matte.context.putImageData(alpha, 0, 0);

    const ctx = sample.context;
    ctx.clearRect(0, 0, LIVE_ACTOR_WIDTH, LIVE_ACTOR_HEIGHT);
    drawCover(ctx, source, videoWidth, videoHeight, 0, LIVE_ACTOR_HEIGHT, mirror);
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    // Project the matte through the same video crop even when its resolution differs.
    const crop = coverCrop(videoWidth, videoHeight, LIVE_ACTOR_HEIGHT);
    if (mirror) {
      ctx.translate(WIDTH, 0);
      ctx.scale(-1, 1);
    }
    const scaleX = width / videoWidth;
    const scaleY = height / videoHeight;
    ctx.drawImage(matte.canvas, crop.x * scaleX, crop.y * scaleY,
      crop.width * scaleX, crop.height * scaleY, 0, 0, LIVE_ACTOR_WIDTH, LIVE_ACTOR_HEIGHT);
    ctx.restore();
    room.context.drawImage(sample.canvas, 0, 0);
  }

  return { canvas: room.canvas, sampleRoom };
}

export function openLiveOutput({
  actorFrame,
  source,
  mirrored,
  onClose,
}: {
  actorFrame: HTMLCanvasElement;
  source: HTMLVideoElement;
  mirrored: () => boolean;
  onClose: () => void;
}): LiveOutput {
  const popup = window.open("", "live-avatar-output", "popup,width=450,height=800");
  if (!popup) throw new Error("无法打开直播分屏，请允许此页面打开新窗口。");

  const { document } = popup;
  document.title = "形随｜直播分屏";
  Object.assign(document.body.style, {
    margin: "0", background: "#0d100f", display: "grid",
    placeItems: "center", height: "100vh", overflow: "hidden",
  });
  let output: ReturnType<typeof createCanvas>;
  let room: ReturnType<typeof createRoomBackground>;
  try {
    output = createCanvas(document, WIDTH, HEIGHT);
    room = createRoomBackground(document, source, mirrored);
  } catch (error) {
    popup.close();
    throw error;
  }
  const { canvas, context: ctx } = output;
  canvas.style.cssText = "display:block;width:min(100vw,56.25vh);height:auto;aspect-ratio:9/16";
  document.body.replaceChildren(canvas);

  let frame = 0;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    popup.cancelAnimationFrame(frame);
    popup.removeEventListener("pagehide", stop);
    if (!popup.closed) popup.close();
    onClose();
  };
  const draw = () => {
    if (stopped) return;
    if (popup.closed) {
      stop();
      return;
    }
    ctx.fillStyle = "#171e1b";
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.drawImage(room.canvas, 0, 0);
    if (actorFrame.width > 1 && actorFrame.height > 1) {
      ctx.drawImage(actorFrame, 0, 0, LIVE_ACTOR_WIDTH, LIVE_ACTOR_HEIGHT);
    }
    if (hasVideoFrame(source)) {
      drawCover(ctx, source, source.videoWidth, source.videoHeight,
        LIVE_ACTOR_HEIGHT, HEIGHT - LIVE_ACTOR_HEIGHT, mirrored());
    }
    ctx.fillStyle = "#131917";
    ctx.fillRect(0, LIVE_ACTOR_HEIGHT - 2, WIDTH, 2);
    frame = popup.requestAnimationFrame(draw);
  };
  popup.addEventListener("pagehide", stop, { once: true });
  draw();
  popup.focus();
  return Object.assign(stop, {
    setPersonMask(mask: PersonMask | null) {
      if (!stopped && !popup.closed) room.sampleRoom(mask);
    },
  });
}
