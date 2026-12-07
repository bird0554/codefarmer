import { createHash, randomUUID } from "node:crypto";
import { setDefaultResultOrder } from "node:dns";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

setDefaultResultOrder("ipv4first");

const root = fileURLToPath(new URL("../", import.meta.url));
const googleSources = [
  "https://storage-download.googleapis.com/mediapipe-models/",
  "https://storage.googleapis.com/mediapipe-models/",
];
const models = [
  {
    name: "face_landmarker.task",
    key: "face_landmarker/face_landmarker/float16/1/face_landmarker.task",
    mirror: "https://raw.githubusercontent.com/Zam-Imam/Gaze-Tracking-MediaPipe/2449c9167029cad73bd8d53505f0b4d879d4448b/face_landmarker.task",
    blob: "https://api.github.com/repos/Zam-Imam/Gaze-Tracking-MediaPipe/git/blobs/c50c845d113e02ac6e3627b8121db7fb9a35bb4b",
    bytes: 3_758_596,
    sha256: "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff",
  },
  {
    name: "efficientdet_lite0.tflite",
    key: "object_detector/efficientdet_lite0/float32/1/efficientdet_lite0.tflite",
    mirror: "https://raw.githubusercontent.com/anushaisawesome/unibots-mp-demo/ac1f65c0004971d499aaa2ae0f6c0d56588c3076/efficientdet_lite0.tflite",
    blob: "https://api.github.com/repos/anushaisawesome/unibots-mp-demo/git/blobs/74fa351dc32ddbac5545ca2ed2284f49ec6a7b7e",
    bytes: 13_836_895,
    sha256: "40338edf5ec70d43e318b0a716a84d4564cd1802759a7a07170c7e43796dbf58",
  },
];

const directory = path.join(root, "public", "models");
await mkdir(directory, { recursive: true });

function matchesModel(model, data) {
  return data.length === model.bytes && createHash("sha256").update(data).digest("hex") === model.sha256;
}

async function installModel(model) {
  const destination = path.join(directory, model.name);
  const current = await readFile(destination).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (current) {
    if (!matchesModel(model, current)) {
      throw new Error(`${destination} has an unexpected SHA-256. Move the existing file before retrying.`);
    }
    process.stdout.write(`Verified public/models/${model.name}\n`);
    return;
  }

  const errors = [];
  const sources = [...googleSources.map((base) => base + model.key), model.mirror, model.blob];
  for (const source of sources) {
    let data;
    try {
      const isBlobApi = source === model.blob;
      const response = await fetch(source, {
        signal: AbortSignal.timeout(isBlobApi ? 50_000 : 20_000),
        headers: isBlobApi ? { Accept: "application/vnd.github+json" } : undefined,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      const contentLength = response.headers.get("content-length");
      if (!isBlobApi && contentLength !== null && Number(contentLength) !== model.bytes) {
        await response.body?.cancel();
        throw new Error("unexpected Content-Length");
      }
      if (isBlobApi) {
        const blob = await response.json();
        if (blob.encoding !== "base64" || blob.size !== model.bytes || typeof blob.content !== "string") {
          throw new Error("unexpected GitHub blob");
        }
        data = Buffer.from(blob.content, "base64");
      } else {
        data = Buffer.from(await response.arrayBuffer());
      }
      if (!matchesModel(model, data)) throw new Error("unexpected file size or SHA-256");
    } catch (error) {
      errors.push(`${new URL(source).hostname} (${error.message})`);
      continue;
    }

    const temporary = `${destination}.${randomUUID()}.part`;
    try {
      await writeFile(temporary, data, { flag: "wx" });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
    process.stdout.write(`Installed public/models/${model.name} from ${new URL(source).hostname}\n`);
    return;
  }

  throw new Error(`Unable to install ${model.name}: ${errors.join(", ")}`);
}

for (const result of await Promise.allSettled(models.map(installModel))) {
  if (result.status === "rejected") {
    process.stderr.write(`${result.reason.message}\n`);
    process.exitCode = 1;
  }
}
