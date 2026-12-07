import { randomUUID } from "node:crypto";

export const PUBLIC_HUNYUAN_SPACE = "https://tencent-hunyuan3d-2mv.hf.space";
const REQUEST_TIMEOUT = 30_000;
const GENERATION_TIMEOUT = 9 * 60_000;
const MAX_EVENT_LENGTH = 256 * 1024;
const MAX_MODEL_BYTES = 100 * 1024 * 1024;
const VIEW_FIELDS = ["front", "back", "left", "right"];

export function createHunyuanClient(fetcher, ApiError, {
  origin = PUBLIC_HUNYUAN_SPACE,
  token,
} = {}) {
  function generationError(detail = "") {
    const withDetail = (error) => {
      error.upstreamDetail = String(detail);
      return error;
    };
    if (/quota|runs limit|rate.?limit|429/i.test(String(detail))) {
      const service = origin === PUBLIC_HUNYUAN_SPACE ? "Hunyuan3D 公共服务" : "当前 Hunyuan3D 服务";
      return withDetail(new ApiError(429, `${service}的推理额度暂不可用。可以切换到单照生成，或导入已绑定骨骼的 GLB / VRM 试播。`));
    }
    if (/unknown format for load:\s*ply/i.test(String(detail))) {
      return withDetail(new ApiError(502, "Hunyuan3D 上游导出器当前无法读取 PLY 网格。"));
    }
    if (/input image is empty|no person|cannot detect/i.test(String(detail))) {
      return withDetail(new ApiError(422, "Hunyuan3D 未识别到完整人物。请上传同一人物、同一套服装的清晰全身四视角照片。"));
    }
    return withDetail(new ApiError(502, "Hunyuan3D 多视角重建失败，请确认四张照片拍摄清晰后重试。"));
  }

  async function request(path, options = {}, signal = AbortSignal.timeout(REQUEST_TIMEOUT)) {
    const headers = new Headers(options.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const response = await fetcher(`${origin}${path}`, {
      ...options,
      headers,
      redirect: "error",
      signal,
    }).catch(() => {
      throw new ApiError(502, "暂时无法连接 Hunyuan3D，请稍后重试。");
    });
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) throw generationError(429);
    if (response.status === 401 || response.status === 403) {
      throw new ApiError(502, "Hunyuan3D 拒绝访问，请检查托管服务的访问权限和服务端令牌。");
    }
    if (response.status === 503) {
      throw new ApiError(503, "Hunyuan3D 服务暂时离线，请稍后重试。");
    }
    throw generationError();
  }

  async function readJson(path, options, signal) {
    const response = await request(path, options, signal);
    return response.json().catch(() => { throw generationError(); });
  }

  async function uploadViews(views) {
    const form = new FormData();
    const names = VIEW_FIELDS.map((field) => {
      const { type, bytes } = views[field];
      const extension = type === "image/jpeg" ? "jpg" : type.split("/")[1];
      const name = `${field}.${extension}`;
      form.append("files", new Blob([bytes], { type }), name);
      return name;
    });
    const uploaded = await readJson("/upload", { method: "POST", body: form });
    if (!Array.isArray(uploaded) || uploaded.length !== VIEW_FIELDS.length) {
      throw generationError();
    }
    const paths = uploaded.map((path) => {
      if (typeof path !== "string" || !/^\/tmp\/gradio\/(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+$/i.test(path)) {
        throw generationError();
      }
      return path;
    });
    return paths.map((path, index) => ({
      path,
      orig_name: names[index],
      meta: { _type: "gradio.FileData" },
    }));
  }

  async function join(session, functionId, data, signal) {
    const result = await readJson("/queue/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fn_index: functionId, session_hash: session, data }),
    }, signal);
    if (typeof result?.event_id !== "string" || !/^[0-9a-f]{32}$/i.test(result.event_id)) {
      throw generationError(result?.error);
    }
    return result.event_id;
  }

  async function waitForEvent(job, session, eventId, signal) {
    const response = await request(`/queue/data?session_hash=${session}`, {
      headers: { Accept: "text/event-stream" },
    }, signal);
    if (!response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw generationError();
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
        pending = lines.pop() ?? "";
        if (pending.length > MAX_EVENT_LENGTH) throw generationError();
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          if (line.length > MAX_EVENT_LENGTH) throw generationError();
          const event = JSON.parse(line.slice(5));
          if (event?.event_id !== eventId) continue;
          if (event.msg === "process_starts") job.status = "running";
          if (event.msg !== "process_completed") continue;
          if (!event.success || !Array.isArray(event.output?.data)) {
            throw generationError(event.output?.error);
          }
          return event.output.data;
        }
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (signal.aborted) throw new ApiError(504, "Hunyuan3D 推理等待超时。");
    throw new ApiError(502, "Hunyuan3D 生成连接已中断，请重试。");
  }

  function gradioFilePath(value) {
    const file = (typeof value?.path === "string" || typeof value?.url === "string")
      ? value
      : value?.value;
    const path = typeof file?.path === "string" ? file.path : undefined;
    if (path && /^\/tmp\/gradio\/(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+$/i.test(path)) return path;
    const urlValue = typeof file?.url === "string" ? file.url : undefined;
    const url = urlValue && URL.canParse(urlValue) ? new URL(urlValue) : undefined;
    if (url?.origin !== origin || url.search || url.hash || url.username || url.password) return undefined;
    const match = /^\/(?:gradio_api\/)?file=(\/tmp\/gradio\/(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+)$/i.exec(url.pathname);
    return match?.[1];
  }

  async function readModel(file) {
    const path = gradioFilePath(file);
    if (!path) throw generationError();
    const response = await request(`/file=${encodeURI(path)}`, {}, AbortSignal.timeout(60_000));
    const expectedLength = Number(response.headers.get("content-length"));
    if (!response.body || expectedLength > MAX_MODEL_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw new ApiError(502, "Hunyuan3D 返回的模型超过下载限制。");
    }
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > MAX_MODEL_BYTES) {
          await reader.cancel();
          throw new ApiError(502, "Hunyuan3D 返回的模型超过下载限制。");
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    const model = Buffer.concat(chunks, length);
    if (
      model.length < 24 || model.length > MAX_MODEL_BYTES || model.toString("ascii", 0, 4) !== "glTF"
      || model.readUInt32LE(4) !== 2 || model.readUInt32LE(8) !== model.length
      || model.readUInt32LE(12) < 4 || model.readUInt32LE(12) > model.length - 20
      || model.toString("ascii", 16, 20) !== "JSON"
    ) {
      throw new ApiError(502, "Hunyuan3D 没有返回有效的 GLB 2.0 模型。");
    }
    return model;
  }

  async function submit(views) {
    const config = await readJson("/config");
    const generate = config?.dependencies?.find((item) => item.api_name === "generation_all");
    const shape = config?.dependencies?.find((item) => item.api_name === "shape_generation");
    const exportModel = config?.dependencies?.find((item) => item.api_name === "on_export_click");
    if (
      !Number.isInteger(generate?.id) || generate.inputs?.length !== 13
      || !Number.isInteger(exportModel?.id) || exportModel.inputs?.length !== 6
    ) {
      throw new ApiError(502, "Hunyuan3D 的在线接口已变更，请更新模型适配器。");
    }
    const [frontPath, backPath, leftPath, rightPath] = await uploadViews(views);
    const session = randomUUID().replaceAll("-", "");
    const generationInput = [
      "", frontPath, frontPath, backPath, leftPath, rightPath,
      5, 5, 1234, 256, true, 8000, true,
    ];
    const generateId = await join(session, generate.id, generationInput);
    return {
      session,
      generateId,
      shapeGenerationId: Number.isInteger(shape?.id) && shape.inputs?.length === 13 ? shape.id : undefined,
      generationInput,
      exportFunctionId: exportModel.id,
    };
  }

  async function follow(job, { session, generateId, shapeGenerationId, generationInput, exportFunctionId }) {
    const signal = AbortSignal.timeout(GENERATION_TIMEOUT);
    try {
      const generated = await waitForEvent(job, session, generateId, signal);
      if (!gradioFilePath(generated[0]) || !gradioFilePath(generated[1])) {
        throw new ApiError(502, "Hunyuan3D 未返回带纹理的网格，请重试四视角重建。");
      }
      const exportData = await join(session, exportFunctionId, [
        generated[0], generated[1], "glb", false, true, 10000,
      ], AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]));
      const exported = await waitForEvent(job, session, exportData, signal);
      job.model = await readModel(exported[1] ?? exported[0]);
      job.status = "succeeded";
    } catch (error) {
      if (!shapeGenerationId || !/unknown format for load:\s*ply/i.test(error?.upstreamDetail ?? "")) throw error;
      const shapeEventId = await join(session, shapeGenerationId, generationInput, signal);
      const shapeResult = await waitForEvent(job, session, shapeEventId, signal);
      const shapePath = gradioFilePath(shapeResult[0]);
      if (!shapePath) throw new ApiError(502, "Hunyuan3D 未返回可下载的多视角白模。");
      job.model = await readModel(shapeResult[0]);
      job.warning = "纹理导出失败，已回退为多视角白模。导入后绑定人形骨骼才能直播驱动。";
      job.status = "succeeded";
    }
  }

  return { submit, follow };
}
