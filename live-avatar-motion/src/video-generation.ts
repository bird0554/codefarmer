const API = "/api/human-video";
const messages = {
  queued: "已提交，正在等待 GPU 队列",
  running: "正在生成真人风格视频",
  succeeded: "正在准备生成结果",
} as const;

type Job = {
  id: string;
  status: keyof typeof messages | "failed";
  error?: string;
  resultUrl?: string;
  filename?: string;
};

export type HumanVideoService = {
  ready: boolean;
  destination: string;
  provider?: HumanVideoProvider;
  url?: string;
  supportsDuration?: boolean;
  message?: string;
};

export type HumanVideoProvider = "hosted" | "local";

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || `视频生成服务请求失败（${response.status}）。`);
  if (!body) throw new Error("视频生成服务返回了无法读取的响应。");
  return body as T;
}

export async function checkVideoService(signal: AbortSignal, provider: HumanVideoProvider) {
  const status = await readJson<HumanVideoService>(await fetch(`${API}/healthz?provider=${provider}`, {
    signal,
    cache: "no-store",
  }));
  if (typeof status.ready !== "boolean" || typeof status.destination !== "string") {
    throw new Error("视频生成服务没有返回有效状态。");
  }
  return status;
}

function waitToPoll(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 2_000);
    function abort() {
      window.clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function generateHumanVideo(
  image: File,
  video: File,
  durationSeconds: number | undefined,
  abortSignal: AbortSignal,
  report: (message: string) => void,
  provider: HumanVideoProvider,
) {
  let timeout: AbortSignal | undefined;
  try {
    const form = new FormData();
    form.set("image", image);
    form.set("video", video);
    if (durationSeconds !== undefined) form.set("duration", String(durationSeconds));
    form.set("provider", provider);
    report("正在上传照片和动作视频");
    let job = await readJson<Job>(await fetch(`${API}/jobs`, {
      method: "POST",
      body: form,
      signal: abortSignal,
    }));
    if (provider === "hosted") timeout = AbortSignal.timeout(30 * 60 * 1_000);
    const signal = timeout ? AbortSignal.any([abortSignal, timeout]) : abortSignal;
    if (typeof job.id !== "string" || !/^[\w-]{1,128}$/.test(job.id)) {
      throw new Error("视频生成服务未返回有效任务编号。");
    }
    const path = `${API}/jobs/${encodeURIComponent(job.id)}`;
    while (job.status === "queued" || job.status === "running") {
      report(messages[job.status]);
      await waitToPoll(signal);
      job = await readJson<Job>(await fetch(path, { signal, cache: "no-store" }));
    }
    if (job.status !== "succeeded" || typeof job.resultUrl !== "string") {
      throw new Error(job.error || "真人视频生成失败，请稍后重试。");
    }
    report(messages.succeeded);
    return { url: job.resultUrl, name: job.filename || "wan-animate.mp4" };
  } catch (error) {
    if (timeout?.aborted) throw new Error("等待视频生成超过 30 分钟，请稍后重试。");
    throw error;
  }
}
