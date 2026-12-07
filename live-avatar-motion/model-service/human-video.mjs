import { randomUUID } from "node:crypto";
import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import Busboy from "busboy";
import { probeVideoDuration, trimVideo } from "./video-transcode.mjs";

const API = "/api/human-video";
export const DEFAULT_WAN_ANIMATE_SPACE = "https://wan-ai-wan2-2-animate.ms.show";
const HUGGING_FACE_PROVIDER = "huggingface";
const MODELSCOPE_PROVIDER = "modelscope";
const HOSTED_PROVIDER = "hosted";
const LOCAL_PROVIDER = "local";
const LOCAL_API = "/api/v1/wan-animate";
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_JOBS = 32;
const MAX_ACTIVE_JOBS = 3;
const JOB_TTL_MS = 3 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;
const GENERATION_TIMEOUT_MS = 30 * 60_000;
const MAX_EVENT_LENGTH = 256 * 1024;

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
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function normalizeOrigin(value) {
  const url = new URL(value || DEFAULT_WAN_ANIMATE_SPACE);
  if (url.protocol !== "https:" || url.href !== `${url.origin}/`) {
    throw new Error("HUMAN_VIDEO_SPACE_URL must be an HTTPS origin.");
  }
  return url.origin;
}

function normalizeLocalOrigin(value) {
  const url = new URL(value || "http://192.168.30.70:18100");
  if (!["http:", "https:"].includes(url.protocol) || url.href !== `${url.origin}/`) {
    throw new Error("HUMAN_VIDEO_LOCAL_URL must be an HTTP(S) origin.");
  }
  return url.origin;
}

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return undefined;
}

function videoType(bytes) {
  if (bytes.subarray(4, 8).toString("ascii") === "ftyp") return "video/mp4";
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "video/webm";
  return undefined;
}

function safeFilename(value, fallback) {
  const filename = String(value || "").split(/[\\/]/).at(-1) || fallback;
  return filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(-80) || fallback;
}

function disconnected(res) {
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  return controller.signal;
}

async function readInputs(req, directory) {
  const contentType = req.headers["content-type"];
  if (!/^multipart\/form-data\s*;/i.test(contentType ?? "")) {
    throw new ApiError(415, "请通过表单上传人物照片和动作视频。");
  }
  const invalidForm = () => new ApiError(400, "照片和视频表单无法解析，或包含重复和无效字段。");
  let parser;
  try {
    parser = Busboy({ headers: req.headers, limits: { files: 2, fields: 2, fieldSize: 128 } });
  } catch {
    throw invalidForm();
  }
  const fields = new Map();
  const files = new Map();
  const writes = [];
  let failure;
  const fail = (error = invalidForm()) => { failure ??= error; };
  parser.on("filesLimit", () => fail());
  parser.on("fieldsLimit", () => fail());
  parser.on("field", (name, value, info) => {
    if (!["duration", "provider"].includes(name) || fields.has(name) || info.nameTruncated || info.valueTruncated) return fail();
    fields.set(name, value);
  });
  parser.on("file", (name, stream, { filename }) => {
    if (!["image", "video"].includes(name) || files.has(name)) {
      fail();
      stream.on("error", () => fail());
      stream.resume();
      return;
    }
    const file = { path: path.join(directory, name), name: filename };
    files.set(name, file);
    const contents = async function* () {
      let size = 0;
      for await (const chunk of stream) {
        size += chunk.length;
        if (name === "image" && size > MAX_IMAGE_BYTES) {
          fail(new ApiError(413, "请选择 10 MB 以内的有效人物照片。"));
        }
        if (!failure) yield chunk;
      }
    };
    writes.push(pipeline(contents(), createWriteStream(file.path, { flags: "wx" })).catch((error) => {
      parser.destroy(error);
    }));
  });

  const forwardError = (error) => parser.destroy(error);
  req.on("error", forwardError);
  const parsed = finished(parser, { cleanup: true });
  try {
    req.pipe(parser);
    await parsed;
  } catch (error) {
    if (error.code === "ENOSPC") throw new ApiError(507, "临时磁盘空间不足，无法暂存动作视频。");
    throw invalidForm();
  } finally {
    req.unpipe(parser);
    req.off("error", forwardError);
    req.resume();
    await Promise.all(writes);
  }
  if (failure) throw failure;

  const photo = files.get("image");
  const video = files.get("video");
  if (!photo) {
    throw new ApiError(400, "请选择 10 MB 以内的有效人物照片。");
  }
  if (!video) throw new ApiError(400, "请选择有效的动作视频。");
  const durationValue = fields.get("duration");
  const duration = durationValue === undefined ? undefined : Number(durationValue);
  if (duration !== undefined && (!Number.isFinite(duration) || duration <= 0)) {
    throw new ApiError(400, "视频片段时长须为大于 0 的秒数。");
  }
  const provider = fields.get("provider");
  if (provider !== undefined && provider !== HOSTED_PROVIDER && provider !== LOCAL_PROVIDER) {
    throw new ApiError(400, "视频生成服务选项无效。");
  }

  async function signature(file) {
    const handle = await open(file.path);
    try {
      const buffer = Buffer.alloc(12);
      const { bytesRead } = await handle.read(buffer);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }
  const photoMime = imageType(await signature(photo));
  const videoMime = videoType(await signature(video));
  if (!photoMime) throw new ApiError(415, "人物照片不是有效的 JPG、PNG 或 WebP 文件。");
  if (!videoMime) throw new ApiError(415, "动作视频必须是已转换的 MP4 或 WebM 文件。");

  return {
    photo: { path: photo.path, type: photoMime, name: safeFilename(photo.name, "person.png") },
    video: { path: video.path, type: videoMime, name: safeFilename(video.name, "motion.mp4") },
    duration,
    provider,
  };
}

function safeGradioPath(value) {
  if (typeof value !== "string" || !value.startsWith("/tmp/gradio/") || value.includes("..")) return undefined;
  return /^\/tmp\/gradio\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) ? value : undefined;
}

function resultFile(value, origin) {
  const candidate = value?.video ?? value?.value ?? value;
  if (typeof candidate === "string") {
    const path = safeGradioPath(candidate);
    if (!path) return undefined;
    return {
      url: `${origin}/gradio_api/file=${encodeURI(path)}`,
      filename: "wan-animate.mp4",
    };
  }
  if (!candidate || typeof candidate !== "object") return undefined;
  let path = safeGradioPath(candidate.path);
  if (!path && typeof candidate.url === "string") {
    try {
      const url = new URL(candidate.url, origin);
      if (url.origin !== origin || url.search || url.hash || url.username || url.password) return undefined;
      const match = /\/file=(\/tmp\/gradio\/[A-Za-z0-9][A-Za-z0-9._/-]*)$/.exec(url.pathname);
      path = safeGradioPath(match?.[1]);
    } catch {
      return undefined;
    }
  }
  if (!path) return undefined;
  return {
    url: `${origin}/gradio_api/file=${encodeURI(path)}`,
    filename: "wan-animate.mp4",
  };
}

function isTrustedRedirect(value, origin) {
  let target;
  try {
    target = new URL(value, origin);
  } catch {
    return false;
  }
  const hostname = target.hostname.toLowerCase();
  return target.protocol === "https:" && (
    target.origin === origin
    || hostname === "huggingface.co"
    || hostname.endsWith(".huggingface.co")
    || hostname.endsWith(".hf.space")
    || hostname.endsWith(".hf.co")
    || hostname === "modelscope.cn"
    || hostname.endsWith(".modelscope.cn")
    || hostname.endsWith(".ms.show")
  );
}

export function createWanAnimateClient(fetcher = fetch, { origin = DEFAULT_WAN_ANIMATE_SPACE, token, ffmpegPath } = {}) {
  const base = normalizeOrigin(origin);
  let provider;

  async function request(path, options = {}, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)) {
    const headers = new Headers(options.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const response = await fetcher(`${base}${path}`, {
      ...options,
      headers,
      redirect: "error",
      signal,
    }).catch(() => {
      throw new ApiError(502, "暂时无法连接 Wan 2.2 Animate 托管服务。");
    });
    if (response.ok) return response;
    const detail = await response.text().catch(() => "");
    if (response.status === 413) {
      throw new ApiError(413, "托管服务拒收了这个大小的视频。可切换到本地 GPU 处理。");
    }
    if (response.status === 429) {
      throw new ApiError(429, "Wan 2.2 Animate 公共 GPU 队列或额度暂不可用，请稍后重试。");
    }
    if (response.status === 503) {
      throw new ApiError(503, "Wan 2.2 Animate Space 暂时离线或正在冷启动，请稍后重试。");
    }
    if (response.status === 401 || response.status === 403) {
      throw new ApiError(response.status, "Wan 2.2 Animate Space 拒绝访问，请检查服务权限。");
    }
    if (response.status === 422) {
      throw new ApiError(422, "Wan 2.2 Animate 拒绝了上传内容或请求参数，请使用清晰单人视频和 JPG、PNG 或 WebP 照片。");
    }
    if (response.status >= 500 && detail) {
      throw new ApiError(502, "Wan 2.2 Animate 当前处理失败，请稍后重试。");
    }
    throw new ApiError(502, "Wan 2.2 Animate 未能处理该请求，请稍后重试。");
  }

  async function getInfo() {
    return (await request("/gradio_api/info")).json();
  }

  function endpointProvider(body) {
    const animate = body?.named_endpoints?.["/animate_scene"];
    const animateNames = animate?.parameters?.map((parameter) => parameter.parameter_name) ?? [];
    if (["input_video", "edited_frame", "max_duration_s", "rc_str", "resolution_choice"]
      .every((name) => animateNames.includes(name))
      && animate?.returns?.some((result) => result.label === "Edited Video")) {
      return HUGGING_FACE_PROVIDER;
    }

    const predict = body?.named_endpoints?.["/predict"];
    const predictNames = predict?.parameters?.map((parameter) => parameter.parameter_name) ?? [];
    if (["ref_img", "video", "model_id", "model"].every((name) => predictNames.includes(name))
      && predict?.returns?.some((result) => result.component === "Video" || result.label === "Output Video")) {
      return MODELSCOPE_PROVIDER;
    }
    return undefined;
  }

  async function detectProvider() {
    if (provider) return provider;
    provider = endpointProvider(await getInfo());
    if (!provider) throw new ApiError(503, "Wan 2.2 Animate 托管服务接口不兼容。");
    return provider;
  }

  async function health() {
    try {
      provider = endpointProvider(await getInfo());
      const ready = Boolean(provider);
      return {
        ready,
        destination: provider === MODELSCOPE_PROVIDER
          ? "Wan 2.2 Animate · ModelScope Studio"
          : provider === HUGGING_FACE_PROVIDER
            ? "Wan 2.2 Animate · Hugging Face ZeroGPU"
            : "Wan 2.2 Animate 托管服务",
        url: base,
        supportsDuration: ready,
        ...(!ready && { message: "托管服务接口已变化，暂时不能生成视频。" }),
      };
    } catch (error) {
      return {
        ready: false,
        destination: "Wan 2.2 Animate 托管服务",
        url: base,
        message: error instanceof Error ? error.message : "暂时无法连接视频生成服务。",
      };
    }
  }

  async function upload(file, signal) {
    const form = new FormData();
    form.set("files", await openAsBlob(file.path, { type: file.type }), file.name);
    const response = await request("/gradio_api/upload", { method: "POST", body: form }, signal);
    const paths = await response.json().catch(() => null);
    const path = Array.isArray(paths) && paths.length === 1 ? safeGradioPath(paths[0]) : undefined;
    if (!path) throw new ApiError(502, "Wan 2.2 Animate 未能接收上传文件。");
    return { path, orig_name: file.name, meta: { _type: "gradio.FileData" } };
  }

  async function submit({ photo, video, duration }, signal) {
    const selectedProvider = await detectProvider();
    let durationLimit = duration;
    if (duration !== undefined && (selectedProvider === MODELSCOPE_PROVIDER || !Number.isInteger(duration))) {
      const trimmedPath = path.join(path.dirname(video.path), "trimmed.mp4");
      try {
        await trimVideo(ffmpegPath, video.path, trimmedPath, duration, signal);
      } catch {
        throw new ApiError(422, "无法截取动作视频，请确认文件可以播放且已安装 ffmpeg。");
      }
      video = { path: trimmedPath, name: video.name.replace(/(?:\.[^.]+)?$/, ".mp4"), type: "video/mp4" };
    } else if (selectedProvider === HUGGING_FACE_PROVIDER && duration === undefined) {
      try {
        durationLimit = await probeVideoDuration(ffmpegPath, video.path, signal);
      } catch {
        throw new ApiError(422, "无法读取原视频时长，请确认文件可以播放且已安装 ffprobe。");
      }
    }
    const image = await upload(photo, signal);
    const inputVideo = await upload(video, signal);
    const submitPath = selectedProvider === MODELSCOPE_PROVIDER
      ? "/gradio_api/call/predict"
      : "/gradio_api/call/v2/animate_scene";
    const data = selectedProvider === MODELSCOPE_PROVIDER
      ? [image, { video: inputVideo, subtitles: null }, "wan2.2-animate-move", "wan-pro"]
      : [inputVideo, Math.ceil(durationLimit), image, "Character Swap", "Medium Res"];
    const response = await request(submitPath, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data }),
    }, signal);
    const body = await response.json().catch(() => null);
    if (typeof body?.event_id !== "string" || !/^[\w-]{8,128}$/.test(body.event_id)) {
      throw new ApiError(502, "Wan 2.2 Animate 未返回有效任务编号。");
    }
    return body.event_id;
  }

  async function follow(job, eventId) {
    const signal = AbortSignal.timeout(GENERATION_TIMEOUT_MS);
    const eventPath = provider === MODELSCOPE_PROVIDER
      ? "/gradio_api/call/predict"
      : "/gradio_api/call/animate_scene";
    const response = await request(`${eventPath}/${encodeURIComponent(eventId)}`, {
      headers: { Accept: "text/event-stream" },
    }, signal);
    if (!response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new ApiError(502, "Wan 2.2 Animate 返回了无法读取的任务流。");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let completed = false;
    let failure;
    let eventName = "message";
    let eventData = [];
    const processEvent = (eventName, dataText) => {
      if (!dataText) return;
      let event;
      try {
        event = JSON.parse(dataText);
      } catch {
        return;
      }
      if (provider === MODELSCOPE_PROVIDER) {
        if (eventName === "generating") job.status = "running";
        if (eventName === "error") {
          failure = new ApiError(502, "ModelScope Wan 2.2 Animate 生成失败，请稍后重试。");
          return;
        }
        if (eventName === "complete") {
          const result = resultFile(Array.isArray(event) ? event[0] : undefined, base);
          if (!result) {
            const detail = Array.isArray(event) && typeof event[1] === "string" ? event[1].slice(0, 160) : "";
            failure = new ApiError(502, detail
              ? `ModelScope Wan 2.2 Animate 生成失败：${detail}`
              : "ModelScope Wan 2.2 Animate 没有返回可播放的视频。");
            return;
          }
          job.result = result;
          job.status = "succeeded";
          completed = true;
        }
        return;
      }
      if (event.msg === "estimation" || event.msg === "process_starts" || event.msg === "process_generating") {
        job.status = "running";
      }
      if (event.msg === "process_completed") {
        if (!event.success || !Array.isArray(event.output?.data)) {
          failure = new ApiError(502, "Wan 2.2 Animate 生成失败，请换用清晰单人照片和连续动作视频。" );
          return;
        }
        const result = resultFile(event.output.data[0], base);
        if (!result) {
          failure = new ApiError(502, "Wan 2.2 Animate 没有返回可播放的视频。");
          return;
        }
        job.result = result;
        job.status = "succeeded";
        completed = true;
      }
      if (event.msg === "error") failure = new ApiError(502, "Wan 2.2 Animate 生成失败，请稍后重试。");
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        pending += decoder.decode(value, { stream: !done });
        if (pending.length > MAX_EVENT_LENGTH) throw new ApiError(502, "Wan 2.2 Animate 任务消息超出读取限制。");
        const lines = pending.split("\n");
        pending = done ? "" : lines.pop() ?? "";
        for (const line of lines) {
          const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
          if (!normalized) {
            processEvent(eventName, eventData.join("\n"));
            eventName = "message";
            eventData = [];
          } else if (normalized.startsWith("event:")) {
            eventName = normalized.slice(6).trim() || "message";
          } else if (normalized.startsWith("data:")) {
            eventData.push(normalized.slice(5).trimStart());
          }
        }
        if (done && pending) {
          const normalized = pending.endsWith("\r") ? pending.slice(0, -1) : pending;
          if (normalized.startsWith("event:")) eventName = normalized.slice(6).trim() || "message";
          else if (normalized.startsWith("data:")) eventData.push(normalized.slice(5).trimStart());
        }
        if (done) processEvent(eventName, eventData.join("\n"));
        if (failure) throw failure;
        if (completed || done) break;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (!completed) throw new ApiError(502, "Wan 2.2 Animate 任务流意外结束，请重试。");
  }

  async function streamResult(url, range, res, download) {
    const signal = disconnected(res);
    const headers = new Headers();
    if (range) headers.set("Range", range);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    let response = await fetcher(url, {
      headers,
      redirect: "manual",
      signal,
    }).catch(() => {
      throw new ApiError(502, "生成视频暂时无法下载。");
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location || !isTrustedRedirect(location, base)) throw new ApiError(502, "视频服务返回了无效的下载地址。");
      const target = new URL(location, base);
      const redirectHeaders = new Headers();
      if (range) redirectHeaders.set("Range", range);
      response = await fetcher(target, {
        headers: redirectHeaders,
        redirect: "error",
        signal,
      }).catch(() => {
        throw new ApiError(502, "生成视频暂时无法下载。");
      });
    }
    if (![200, 206, 416].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      throw new ApiError(response.status === 429 ? 429 : 502, "生成视频暂时无法下载。");
    }
    const headersOut = {
      "Content-Type": "video/mp4",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Accept-Ranges": response.headers.get("accept-ranges") || "bytes",
      ...(response.headers.get("content-length") && { "Content-Length": response.headers.get("content-length") }),
      ...(response.headers.get("content-range") && { "Content-Range": response.headers.get("content-range") }),
      ...(download && { "Content-Disposition": "attachment; filename=wan-animate.mp4" }),
    };
    res.writeHead(response.status, headersOut);
    if (response.status === 416 || !response.body) return res.end();

    await pipeline(Readable.fromWeb(response.body), res).catch(() => {
      res.destroy();
    });
  }

  return { health, submit, follow, streamResult };
}

export function createLocalWanAnimateClient(fetcher = fetch, {
  origin = "http://192.168.30.70:18100",
  token,
} = {}) {
  const base = normalizeLocalOrigin(origin);

  async function request(path, options = {}, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)) {
    const headers = new Headers(options.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const response = await fetcher(`${base}${path}`, {
      ...options,
      headers,
      redirect: "error",
      signal,
    }).catch(() => {
      throw new ApiError(502, "暂时无法连接 192.168.30.70 本地 GPU 服务。");
    });
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new ApiError(429, "本地 GPU 队列已满，请稍后重试。");
    if (response.status === 503) throw new ApiError(503, "192.168.30.70 本地 GPU 服务尚未就绪。");
    if (response.status === 413) throw new ApiError(413, "本地 GPU 服务拒收了这个大小的视频，请检查远端版本和上传配置。");
    if (response.status === 401 || response.status === 403) {
      throw new ApiError(response.status, "本地 GPU 服务拒绝访问，请检查服务权限配置。");
    }
    if (response.status === 422) throw new ApiError(422, "本地 Wan 2.2 Animate 服务拒绝了输入文件或时长参数，请确认远端 API 已更新。");
    throw new ApiError(502, "本地 Wan 2.2 Animate 服务处理请求失败。");
  }

  async function readJson(path, options, signal) {
    const response = await request(path, options, signal);
    return response.json().catch(() => {
      throw new ApiError(502, "本地 Wan 2.2 Animate 服务返回了无法读取的响应。");
    });
  }

  async function health() {
    try {
      const body = await readJson(`${LOCAL_API}/healthz`);
      const ready = body?.ready === true;
      return {
        ready,
        destination: "Wan 2.2 Animate · RTX 5090 本地 GPU",
        url: base,
        supportsDuration: body?.supports_duration !== false,
        ...(!ready && { message: body?.message || "192.168.30.70 本地 GPU 服务未就绪。" }),
      };
    } catch (error) {
      return {
        ready: false,
        destination: "Wan 2.2 Animate · RTX 5090 本地 GPU",
        url: base,
        message: error instanceof Error ? error.message : "暂时无法连接本地 GPU 服务。",
      };
    }
  }

  async function submit({ photo, video, duration }, signal) {
    const form = new FormData();
    form.set("image", await openAsBlob(photo.path, { type: photo.type }), photo.name);
    form.set("video", await openAsBlob(video.path, { type: video.type }), video.name);
    if (duration !== undefined) form.set("duration", String(duration));
    const body = await readJson(`${LOCAL_API}/jobs`, { method: "POST", body: form }, signal);
    const jobId = body?.job_id ?? body?.id;
    if (typeof jobId !== "string" || !/^[\w-]{8,128}$/.test(jobId)) {
      throw new ApiError(502, "本地 Wan 2.2 Animate 服务未返回有效任务编号。");
    }
    return jobId;
  }

  async function follow(job, jobId) {
    const path = `${LOCAL_API}/jobs/${encodeURIComponent(jobId)}`;
    for (;;) {
      const body = await readJson(path);
      if (body?.status === "queued" || body?.status === "running") {
        job.status = body.status;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        continue;
      }
      if (body?.status === "failed") {
        const detail = typeof body.error === "string" ? body.error.slice(0, 160) : "";
        throw new ApiError(502, detail ? `本地 Wan 2.2 Animate 生成失败：${detail}` : "本地 Wan 2.2 Animate 生成失败。");
      }
      if (body?.status !== "succeeded") {
        throw new ApiError(502, "本地 Wan 2.2 Animate 返回了未知任务状态。");
      }
      job.result = {
        url: `${base}${LOCAL_API}/jobs/${encodeURIComponent(jobId)}/result`,
        filename: "wan-animate.mp4",
      };
      job.status = "succeeded";
      return;
    }
  }

  async function streamResult(url, range, res, download) {
    const headers = new Headers();
    if (range) headers.set("Range", range);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const target = new URL(url);
    if (target.origin !== base || !target.pathname.startsWith(`${LOCAL_API}/jobs/`) || target.search || target.hash) {
      throw new ApiError(502, "本地 GPU 服务返回了无效的结果地址。");
    }
    const response = await fetcher(target, {
      headers,
      redirect: "error",
      signal: disconnected(res),
    }).catch(() => {
      throw new ApiError(502, "生成视频暂时无法从本地 GPU 服务下载。");
    });
    if (![200, 206, 416].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      throw new ApiError(response.status === 429 ? 429 : 502, "生成视频暂时无法从本地 GPU 服务下载。");
    }
    res.writeHead(response.status, {
      "Content-Type": "video/mp4",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Accept-Ranges": response.headers.get("accept-ranges") || "bytes",
      ...(response.headers.get("content-length") && { "Content-Length": response.headers.get("content-length") }),
      ...(response.headers.get("content-range") && { "Content-Range": response.headers.get("content-range") }),
      ...(download && { "Content-Disposition": "attachment; filename=wan-animate.mp4" }),
    });
    if (response.status === 416 || !response.body) return res.end();

    await pipeline(Readable.fromWeb(response.body), res).catch(() => {
      res.destroy();
    });
  }

  return { health, submit, follow, streamResult };
}

export function createHumanVideoMiddleware({
  provider = HOSTED_PROVIDER,
  spaceUrl,
  spaceToken,
  localUrl,
  localToken,
  ffmpegPath,
  fetcher = fetch,
} = {}) {
  if (![HOSTED_PROVIDER, LOCAL_PROVIDER].includes(provider)) {
    throw new Error("HUMAN_VIDEO_PROVIDER must be hosted or local.");
  }
  const defaultProvider = provider;
  const clients = {
    [HOSTED_PROVIDER]: createWanAnimateClient(fetcher, { origin: spaceUrl, token: spaceToken?.trim(), ffmpegPath }),
    [LOCAL_PROVIDER]: createLocalWanAnimateClient(fetcher, { origin: localUrl, token: localToken?.trim() }),
  };
  const jobs = new Map();
  let pendingUploads = 0;

  function resolveProvider(value) {
    const selected = value || defaultProvider;
    if (![HOSTED_PROVIDER, LOCAL_PROVIDER].includes(selected)) {
      throw new ApiError(400, "视频生成服务选项无效。");
    }
    return selected;
  }

  function pruneJobs() {
    for (const [id, job] of jobs) {
      if (job.completedAt && Date.now() - job.completedAt > JOB_TTL_MS) jobs.delete(id);
    }
  }

  function publicJob(id, job) {
    return {
      id,
      status: job.status,
      provider: job.provider,
      ...(job.status === "succeeded" && {
        resultUrl: `${API}/jobs/${id}/result`,
        filename: job.result.filename,
      }),
      ...(job.error && { error: job.error }),
    };
  }

  return async function humanVideoMiddleware(req, res, next) {
    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      return next();
    }
    const route = url.pathname;
    if (route !== API && !route.startsWith(`${API}/`)) return next();

    try {
      if (route === `${API}/healthz` && req.method === "GET") {
        const selectedProvider = resolveProvider(url.searchParams.get("provider"));
        const status = await clients[selectedProvider].health();
        return sendJson(res, 200, { ...status, provider: selectedProvider });
      }

      pruneJobs();
      if (route === `${API}/jobs` && req.method === "POST") {
        const requestOrigin = req.headers.origin;
        if (requestOrigin && ![`http://${req.headers.host}`, `https://${req.headers.host}`].includes(requestOrigin)) {
          throw new ApiError(403, "请从当前项目页面发起视频生成。");
        }
        if (jobs.size + pendingUploads >= MAX_JOBS) throw new ApiError(429, "本地任务记录已满，请稍后重试。");
        const active = pendingUploads + Array.from(jobs.values()).filter(({ status }) => status === "queued" || status === "running").length;
        if (active >= MAX_ACTIVE_JOBS) throw new ApiError(429, "当前已有多个视频生成任务，请稍后重试。");
        const signal = disconnected(res);
        pendingUploads += 1;
        let directory;
        try {
          directory = await mkdtemp(path.join(tmpdir(), "live-avatar-upload-"));
          signal.throwIfAborted();
          const { provider, ...input } = await readInputs(req, directory);
          const selectedProvider = resolveProvider(provider);
          const client = clients[selectedProvider];
          const eventId = await client.submit(input, signal);
          const id = randomUUID();
          const job = { status: "queued", provider: selectedProvider, client };
          jobs.set(id, job);
          void client.follow(job, eventId).catch((error) => {
            job.status = "failed";
            job.error = error instanceof ApiError ? error.message : "真人视频生成失败，请稍后重试。";
          }).finally(() => { job.completedAt = Date.now(); });
          return sendJson(res, 202, publicJob(id, job));
        } finally {
          pendingUploads -= 1;
          if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(console.error);
        }
      }

      const match = new RegExp(`^${API.replaceAll("/", "\\/")}/jobs/([0-9a-f-]{36})(/result)?$`).exec(route);
      if (!match || !["GET", "HEAD"].includes(req.method)) throw new ApiError(404, "接口不存在。");
      const [, id, resultPath] = match;
      const job = jobs.get(id);
      if (!job) throw new ApiError(404, "任务不存在或已过期。");
      if (!resultPath) return sendJson(res, 200, publicJob(id, job));
      if (job.status !== "succeeded" || !job.result) throw new ApiError(409, "视频尚未生成完成。");
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Type": "video/mp4", "Cache-Control": "private, no-store" });
        return res.end();
      }
      return await job.client.streamResult(job.result.url, req.headers.range, res, url.searchParams.has("download"));
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      const status = error instanceof ApiError ? error.status : 500;
      const message = error instanceof ApiError ? error.message : "真人视频生成请求失败，请检查输入文件后重试。";
      return sendJson(res, status, { error: message });
    }
  };
}
