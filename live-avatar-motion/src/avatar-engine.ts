export type Landmark = {
  x: number;
  y: number;
  visibility?: number;
};

const POSE_CONNECTIONS: Array<[number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 7], [0, 4], [4, 5], [5, 6], [6, 8],
  [9, 10], [11, 12], [11, 13], [13, 15], [15, 17], [15, 19], [15, 21],
  [17, 19], [12, 14], [14, 16], [16, 18], [16, 20], [16, 22], [18, 20],
  [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [27, 29], [29, 31],
  [27, 31], [24, 26], [26, 28], [28, 30], [30, 32], [28, 32],
];

export function drawPose(
  canvas: HTMLCanvasElement,
  landmarks: Landmark[] | null,
  videoWidth: number,
  videoHeight: number,
  mirrored: boolean,
  showSkeleton: boolean,
) {
  const context = canvas.getContext("2d");
  if (!context) return;
  const pixelWidth = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio));
  const pixelHeight = Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio));
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const width = canvas.width;
  const height = canvas.height;
  context.clearRect(0, 0, width, height);
  if (!landmarks?.length || !videoWidth || !videoHeight) return;

  const scale = Math.max(width / videoWidth, height / videoHeight);
  const offsetX = (width - videoWidth * scale) / 2;
  const offsetY = (height - videoHeight * scale) / 2;
  const project = (landmark: Landmark) => {
    const videoX = (mirrored ? 1 - landmark.x : landmark.x) * videoWidth;
    return {
      x: videoX * scale + offsetX,
      y: landmark.y * videoHeight * scale + offsetY,
    };
  };
  const projected = landmarks.map(project);
  if (showSkeleton) {
    context.lineWidth = Math.max(2, width / 260);
    context.lineCap = "round";
    context.strokeStyle = "rgba(116, 222, 175, 0.78)";
    for (const [start, end] of POSE_CONNECTIONS) {
      if ((landmarks[start]?.visibility ?? 1) < 0.35) continue;
      if ((landmarks[end]?.visibility ?? 1) < 0.35) continue;
      context.beginPath();
      context.moveTo(projected[start].x, projected[start].y);
      context.lineTo(projected[end].x, projected[end].y);
      context.stroke();
    }

    for (const [index, point] of projected.entries()) {
      if ((landmarks[index]?.visibility ?? 1) < 0.45) continue;
      context.beginPath();
      context.arc(point.x, point.y, Math.max(2.5, width / 190), 0, Math.PI * 2);
      context.fillStyle = "#f1af71";
      context.fill();
    }
  }
}
