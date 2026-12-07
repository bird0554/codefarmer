import { randomUUID } from "node:crypto";

const SPACE = "https://edoruin-triposr-edoruin-truegpu.hf.space";
const FOREGROUND_RATIO = 0.85;
const REQUEST_TIMEOUT = 20_000;
const GENERATION_TIMEOUT = 8 * 60_000;
const MAX_EVENT_LENGTH = 256 * 1024;

export function createTripoSRClient(fetcher, ApiError) {
  function generationError(detail = "") {
    if (/quota|runs limit|rate.?limit|429/i.test(String(detail))) {
      return new ApiError(429, "TripoSR 公开服务的额度暂时用完，请稍后重试。");
    }
    return new ApiError(502, "TripoSR 暂时无法生成模型，请尝试更清晰的照片或稍后重试。");
  }

  async function request(path, options, signal = AbortSignal.timeout(REQUEST_TIMEOUT)) {
    const response = await fetcher(`${SPACE}${path}`, {
      ...options,
      redirect: "error",
      signal,
    }).catch(() => {
      throw new ApiError(502, "暂时无法连接 TripoSR，请稍后重试。");
    });
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) throw generationError(429);
    if (response.status === 503) {
      throw new ApiError(503, "TripoSR 公开服务暂时离线，请稍后重试。");
    }
    throw generationError();
  }

  async function readJson(path, options, signal) {
    const response = await request(path, options, signal);
    return response.json().catch(() => { throw generationError(); });
  }

  async function join(session, endpoint, data, signal) {
    const result = await readJson("/queue/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fn_index: endpoint, session_hash: session, data }),
    }, signal);
    if (typeof result?.event_id !== "string" || !/^[0-9a-f]{32}$/i.test(result.event_id)) {
      throw generationError(result?.error);
    }
    return result.event_id;
  }

  async function submit({ type, bytes }) {
    const config = await readJson("/config");
    const prepare = config?.dependencies?.find((item) => item.api_name === "preprocess");
    const generate = config?.dependencies?.find((item) => item.api_name === "generate");
    if (
      !Number.isInteger(prepare?.id) || prepare.inputs?.length !== 3 || prepare.outputs?.length !== 1
      || !Number.isInteger(generate?.id) || generate.inputs?.length !== 2 || generate.outputs?.length !== 5
    ) {
      throw new ApiError(502, "TripoSR 的生成接口已变更，请更新模型服务。");
    }

    const extension = type === "image/jpeg" ? "jpg" : type.split("/")[1];
    const filename = `avatar.${extension}`;
    const form = new FormData();
    form.set("files", new Blob([bytes], { type }), filename);
    const upload = await readJson("/upload", { method: "POST", body: form });
    const path = upload?.[0];
    if (typeof path !== "string" || !/^\/tmp\/gradio\/[0-9a-f]+\/avatar\.(jpg|png|webp)$/i.test(path)) {
      throw generationError();
    }
    const image = { path, orig_name: filename, meta: { _type: "gradio.FileData" } };
    const session = randomUUID().replaceAll("-", "");
    const eventId = await join(session, prepare.id, [image, true, FOREGROUND_RATIO]);
    return { session, eventId, generate: generate.id };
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
        pending = lines.pop();
        if (pending.length > MAX_EVENT_LENGTH) throw generationError();
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          if (line.length > MAX_EVENT_LENGTH) throw generationError();
          const event = JSON.parse(line.slice(5));
          if (event?.event_id !== eventId) continue;
          if (event.msg === "process_starts") job.status = "running";
          if (event.msg !== "process_completed") continue;
          if (!event.success || !Array.isArray(event.output?.data)) throw generationError(event.output?.error);
          return event.output.data;
        }
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (signal.aborted) throw new ApiError(504, "等待 TripoSR 生成模型已超时。");
    throw new ApiError(502, "TripoSR 的生成连接已中断，请重试。");
  }

  async function follow(job, { session, eventId, generate }) {
    const signal = AbortSignal.timeout(GENERATION_TIMEOUT);
    const prepare = await waitForEvent(job, session, eventId, signal);
    const path = prepare[0]?.path;
    if (typeof path !== "string" || !/^\/tmp\/gradio\/[0-9a-f]+\/[\w.-]+\.(png|webp)$/i.test(path)) {
      throw generationError();
    }
    const processedImage = { path, meta: { _type: "gradio.FileData" } };
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]);
    const generationId = await join(session, generate, [processedImage, 256], requestSignal);
    const result = await waitForEvent(job, session, generationId, signal);
    const value = result[1]?.url;
    const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined;
    if (
      url?.origin !== SPACE || url.username || url.password || url.search || url.hash
      || !/^\/file=\/tmp\/gradio\/[0-9a-f]+\/[\w.-]+\.glb$/i.test(url.pathname)
    ) {
      throw new ApiError(502, "TripoSR 返回了无法下载的 GLB 地址。");
    }
    job.assetUrl = url.href;
    job.status = "succeeded";
  }

  return { submit, follow };
}
