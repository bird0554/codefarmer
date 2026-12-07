import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createTripoSRClient } from "./hosted-triposr.mjs";
import { createHunyuanClient, PUBLIC_HUNYUAN_SPACE } from "./hosted-hunyuan.mjs";

const API = "/api/3d";
const FAL_QUEUE = "https://queue.fal.run/fal-ai/trellis";
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 5 * MAX_IMAGE_BYTES;
const MAX_MODEL_BYTES = 100 * 1024 * 1024;
const MAX_JOBS = 128;
const JOB_TTL_MS = 12 * 60 * 60 * 1000;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function readImages(req) {
  const bodyLimit = MAX_UPLOAD_BYTES + 64 * 1024;
  const contentType = req.headers["content-type"];
  if (!contentType?.startsWith("multipart/form-data;")) {
    throw new ApiError(415, "请通过表单上传照片。");
  }
  if (Number(req.headers["content-length"]) > bodyLimit) {
    throw new ApiError(413, "照片大小不能超过 10 MB。");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) {
      req.resume();
      throw new ApiError(413, "照片大小不能超过 10 MB。");
    }
    chunks.push(chunk);
  }
  const form = await new Response(Buffer.concat(chunks), {
    headers: { "Content-Type": contentType },
  }).formData().catch(() => {
    throw new ApiError(400, "照片表单无法解析。");
  });
  const images = new Map();
  for (const [name, value] of form.entries()) {
    if (!new Set(["image", "front", "back", "left", "right"]).has(name)) {
      throw new ApiError(400, "上传字段不受支持。");
    }
    if (!(value instanceof Blob) || value.size === 0) {
      throw new ApiError(400, "请选择有效的 JPG、PNG 或 WebP 照片。");
    }
    if (value.size > MAX_IMAGE_BYTES) {
      throw new ApiError(413, "每张照片大小不能超过 10 MB。");
    }
    if (images.has(name)) throw new ApiError(400, "每个视角只能上传一张照片。");

    const bytes = Buffer.from(await value.arrayBuffer());
    const header = bytes.toString("ascii", 0, 12);
    let type;
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      type = "image/png";
    } else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
      type = "image/jpeg";
    } else if (header.startsWith("RIFF") && header.endsWith("WEBP")) {
      type = "image/webp";
    } else {
      throw new ApiError(415, "请上传 JPG、PNG 或 WebP 照片。");
    }
    images.set(name, { type, bytes, name: value.name || `${name}.${type.split("/")[1]}` });
  }
  if (!images.has("image")) throw new ApiError(400, "请选择一张照片。");
  return images;
}

function publicJob(id, job) {
  return {
    id,
    status: job.status,
    ...(job.status === "succeeded" && { modelUrl: `${API}/jobs/${id}/model` }),
    ...(job.warning && { warning: job.warning }),
    ...(job.error && { error: job.error }),
  };
}

function safeFalModelUrl(value) {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined;
  if (
    url?.protocol !== "https:"
    || !(url.hostname === "fal.media" || url.hostname.endsWith(".fal.media"))
    || url.port || url.username || url.password
  ) {
    throw new ApiError(502, "托管服务返回了无法读取的模型地址。");
  }
  return url.href;
}

export function createHostedModelMiddleware({
  apiKey,
  hunyuanServiceUrl,
  hunyuanServiceToken,
  fetcher = fetch,
}) {
  const key = apiKey?.trim();
  const hunyuanOrigin = hunyuanServiceUrl?.trim() || PUBLIC_HUNYUAN_SPACE;
  const hunyuanToken = hunyuanServiceToken?.trim();
  let hunyuanUrl;
  try {
    hunyuanUrl = new URL(hunyuanOrigin);
  } catch {
    throw new Error("HUNYUAN_MODEL_SERVICE_URL must be an HTTP(S) origin.");
  }
  if (!["http:", "https:"].includes(hunyuanUrl.protocol) || hunyuanUrl.href !== `${hunyuanUrl.origin}/`) {
    throw new Error("HUNYUAN_MODEL_SERVICE_URL must be an HTTP(S) origin.");
  }
  const hunyuan = createHunyuanClient(fetcher, ApiError, {
    origin: hunyuanUrl.origin,
    token: hunyuanToken,
  });
  const triposr = key ? null : createTripoSRClient(fetcher, ApiError);
  const hunyuanDestination = hunyuanUrl.origin === PUBLIC_HUNYUAN_SPACE
    ? "Hunyuan3D-2MV 公共推理服务"
    : `Hunyuan3D-2MV 托管实例 ${hunyuanUrl.host}`;
  const destination = key
    ? `fal 托管的 Microsoft TRELLIS（静态模型）和 ${hunyuanDestination}（四视角网格）`
    : `TripoSR 单照预览和 ${hunyuanDestination}（四视角网格）`;
  const jobs = new Map();
  let submissions = 0;

  async function requestFal(path, options) {
    const response = await fetcher(`${FAL_QUEUE}${path}`, {
      ...options,
      redirect: "error",
      headers: { Authorization: `Key ${key}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {
      throw new ApiError(502, "暂时无法连接 fal，请稍后重试。");
    });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new ApiError(502, "fal 未接受当前密钥，请检查服务端 FAL_KEY。");
    }
    if (response.status === 429) {
      await response.body?.cancel();
      throw new ApiError(429, "fal 当前请求过多，请稍后重试。");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ApiError(502, "fal 未能处理该请求，请尝试其他照片或稍后重试。");
    }
    return response.json().catch(() => {
      throw new ApiError(502, "fal 返回的数据无法读取。");
    });
  }

  async function updateJob(job) {
    const path = `/requests/${job.requestId}`;
    const body = await requestFal(`${path}/status`);
    if (body?.status === "COMPLETED") {
      try {
        const result = await requestFal(path);
        job.assetUrl = safeFalModelUrl(result?.model_mesh?.url);
        job.status = "succeeded";
      } catch (error) {
        job.status = "failed";
        job.error = error.message;
      }
    } else if (body?.status === "IN_QUEUE") {
      job.status = "queued";
    } else if (body?.status === "IN_PROGRESS") {
      job.status = "running";
    } else {
      job.status = "failed";
      job.error = "fal 返回了未知任务状态。";
    }
  }

  async function sendModel(res, url) {
    const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(60_000) })
      .catch(() => {
        throw new ApiError(502, "模型暂时无法下载，请稍后重试。");
      });
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_MODEL_BYTES) {
      await response.body?.cancel();
      throw new ApiError(502, "托管服务未返回可下载的 GLB 模型。");
    }

    const body = Readable.fromWeb(response.body);
    // GLB 2.0 starts with a file header followed by the JSON chunk header.
    const chunks = body[Symbol.asyncIterator]();
    let prefix = Buffer.alloc(0);
    try {
      while (prefix.length < 20) {
        const { done, value } = await chunks.next();
        if (done) break;
        prefix = Buffer.concat([prefix, value]);
      }
      if (
        prefix.length < 20 || prefix.toString("ascii", 0, 4) !== "glTF"
        || prefix.readUInt32LE(4) !== 2 || prefix.toString("ascii", 16, 20) !== "JSON"
      ) {
        throw new ApiError(502, "托管服务返回的文件不是 GLB 2.0 模型。");
      }
      const modelLength = prefix.readUInt32LE(8);
      const jsonLength = prefix.readUInt32LE(12);
      if (modelLength < prefix.length || modelLength > MAX_MODEL_BYTES || jsonLength < 4 || jsonLength > modelLength - 20) {
        throw new ApiError(502, "GLB 模型长度超出下载限制或文件已损坏。");
      }
      res.writeHead(200, {
        "Content-Type": "model/gltf-binary",
        "Content-Length": modelLength,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      });
      await pipeline(Readable.from((async function* () {
        let size = prefix.length;
        yield prefix;
        for await (const chunk of { [Symbol.asyncIterator]: () => chunks }) {
          size += chunk.length;
          if (size > modelLength) throw new Error("GLB has trailing bytes");
          yield chunk;
        }
        if (size !== modelLength) throw new Error("GLB is incomplete");
      })()), res);
    } finally {
      body.destroy();
    }
  }

  return async function hostedModelMiddleware(req, res, next) {
    const path = req.url?.split("?", 1)[0];
    if (path !== API && !path?.startsWith(`${API}/`)) return next();

    try {
      if (path === `${API}/healthz` && req.method === "GET") {
        return sendJson(res, 200, {
          ready: true, mode: "hosted", destination,
        });
      }

      for (const [id, job] of jobs) {
        if (Date.now() - job.createdAt > JOB_TTL_MS) jobs.delete(id);
      }
      if (path === `${API}/jobs` && req.method === "POST") {
        const origin = req.headers.origin;
        if (origin && ![`http://${req.headers.host}`, `https://${req.headers.host}`].includes(origin)) {
          throw new ApiError(403, "请从当前项目页面发起生成。");
        }
        if (jobs.size + submissions >= MAX_JOBS) {
          throw new ApiError(429, "本地任务记录已满，请稍后重试。");
        }
        submissions += 1;
        try {
          const images = await readImages(req);
          const id = randomUUID();
          const job = { createdAt: Date.now(), status: "queued" };
          const hasViews = ["front", "back", "left", "right"].some((name) => images.has(name));
          if (hasViews) {
            if (!["front", "back", "left", "right"].every((name) => images.has(name))) {
              throw new ApiError(400, "多视角重建需要正面、背面、左侧和右侧四张照片。");
            }
            const views = Object.fromEntries(["front", "back", "left", "right"].map((name) => [name, images.get(name)]));
            if (images.get("image").bytes.compare(views.front.bytes) !== 0) {
              throw new ApiError(400, "正面照与主照片不一致，请重新选择四个视角。");
            }
            const task = await hunyuan.submit(views);
            jobs.set(id, job);
            void hunyuan.follow(job, task).catch((error) => {
              job.status = "failed";
              job.error = error instanceof ApiError ? error.message : "Hunyuan3D 的生成连接已中断，请重试。";
            });
          } else if (triposr) {
            const task = await triposr.submit(images.get("image"));
            void triposr.follow(job, task).catch((error) => {
              job.status = "failed";
              job.error = error instanceof ApiError ? error.message : "TripoSR 的生成连接已中断，请重试。";
            });
          } else {
            const image = images.get("image");
            const imageUrl = `data:${image.type};base64,${image.bytes.toString("base64")}`;
            const result = await requestFal("", {
              method: "POST",
              body: JSON.stringify({ image_url: imageUrl }),
            });
            if (typeof result?.request_id !== "string" || !/^[\w-]{1,128}$/.test(result.request_id)) {
              throw new ApiError(502, "fal 未返回有效任务编号。");
            }
            job.requestId = result.request_id;
          }
          jobs.set(id, job);
          return sendJson(res, 202, publicJob(id, job));
        } finally {
          submissions -= 1;
        }
      }

      const match = /^\/api\/3d\/jobs\/([0-9a-f-]{36})(\/model)?$/.exec(path);
      if (!match || req.method !== "GET") throw new ApiError(404, "接口不存在。");
      const [, id, modelPath] = match;
      const job = jobs.get(id);
      if (!job) throw new ApiError(404, "任务不存在或已过期。");
      if (modelPath) {
        if (job.model) {
          res.writeHead(200, {
            "Content-Type": "model/gltf-binary",
            "Content-Length": job.model.length,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          });
          return res.end(job.model);
        }
        if (!job.assetUrl) throw new ApiError(409, "GLB 模型尚未生成。");
        return await sendModel(res, job.assetUrl);
      }
      if (job.requestId && (job.status === "queued" || job.status === "running")) {
        job.refresh ??= updateJob(job).finally(() => { job.refresh = undefined; });
        await job.refresh;
      }
      return sendJson(res, 200, publicJob(id, job));
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const known = error instanceof ApiError;
      sendJson(res, known ? error.status : 500, { error: known ? error.message : "图生 3D 服务暂时不可用。" });
    }
  };
}
