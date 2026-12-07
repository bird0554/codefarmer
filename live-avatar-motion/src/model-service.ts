const API = "/api/3d";
const messages = {
  queued: "模型正在排队",
  running: "正在生成 3D 网格",
  succeeded: "正在下载 GLB",
} as const;

type Job = {
  id: string;
  status: keyof typeof messages | "failed";
  error?: string;
  warning?: string;
};

export type GeneratedAvatar = { url: string; temporary?: boolean; download?: boolean };
export type ModelService = { ready: boolean; mode: "hosted" | "internal"; destination: string };

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.error || `模型服务请求失败（${response.status}）。`);
  }
  if (!body) throw new Error("模型服务返回了无法读取的响应。");
  return body as T;
}

export async function getModelService(signal: AbortSignal) {
  const response = await fetch(`${API}/healthz`, { signal, cache: "no-store" });
  const status = await readJson<ModelService>(response);
  if (typeof status.ready !== "boolean" || !["hosted", "internal"].includes(status.mode) ||
      typeof status.destination !== "string") {
    throw new Error("模型服务没有返回就绪状态。");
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

async function generateFromForm(
  form: FormData,
  abortSignal: AbortSignal,
  report: (message: string) => void,
): Promise<GeneratedAvatar> {
  const timeout = AbortSignal.timeout(10 * 60 * 1_000);
  const signal = AbortSignal.any([abortSignal, timeout]);
  try {
    report("正在上传照片");
    let job = await readJson<Job>(await fetch(`${API}/jobs`, { method: "POST", body: form, signal }));
    if (typeof job.id !== "string" || !/^[\w-]{1,128}$/.test(job.id)) {
      throw new Error("模型服务未返回有效任务编号。");
    }
    const path = `${API}/jobs/${encodeURIComponent(job.id)}`;
    while (job.status === "queued" || job.status === "running") {
      report(messages[job.status]);
      await waitToPoll(signal);
      job = await readJson<Job>(await fetch(path, { signal, cache: "no-store" }));
    }
    if (job.status !== "succeeded") throw new Error(job.error || "模型生成失败。");
    report(messages.succeeded);
    if (job.warning) report(job.warning);
    const response = await fetch(`${path}/model`, { signal });
    if (!response.ok) await readJson(response);
    const model = await response.blob();
    const header = new DataView(await model.slice(0, 12).arrayBuffer());
    if (
      header.byteLength !== 12 || header.getUint32(0, true) !== 0x46546c67 ||
      header.getUint32(4, true) !== 2 || header.getUint32(8, true) !== model.size
    ) throw new Error("模型服务没有返回完整的 GLB 2.0 文件。");
    return { url: URL.createObjectURL(model), temporary: true, download: true };
  } catch (error) {
    if (timeout.aborted) throw new Error("等待模型生成已超时。");
    throw error;
  }
}

export function generateAvatar(
  photo: File,
  abortSignal: AbortSignal,
  report: (message: string) => void,
) {
  const form = new FormData();
  form.append("image", photo);
  return generateFromForm(form, abortSignal, report);
}
