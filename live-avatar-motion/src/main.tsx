import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  AlertTriangle,
  Check,
  CircleHelp,
  Cloud,
  Cpu,
  Download,
  ImagePlus,
  LoaderCircle,
  RotateCcw,
  ShieldCheck,
  Upload,
  Video,
  Waves,
} from "lucide-react";
import "@fontsource/dm-mono/400.css";
import "@fontsource/dm-mono/500.css";
import "@fontsource/dm-sans/400.css";
import "@fontsource/dm-sans/500.css";
import "@fontsource/dm-sans/600.css";
import "@fontsource/dm-sans/700.css";
import "@fontsource/manrope/500.css";
import "@fontsource/manrope/600.css";
import "@fontsource/manrope/700.css";
import "@fontsource/manrope/800.css";
import {
  checkVideoService,
  generateHumanVideo,
  type HumanVideoProvider,
  type HumanVideoService,
} from "./video-generation";
import "./styles.css";

const photoLimit = 10 * 1024 * 1024;
const videoAccept = "video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.wmv,video/x-ms-wmv,application/vnd.ms-asf";

type SelectedFile = { file: File; url: string };

function isWmvFile(file: File) {
  return file.name.toLowerCase().endsWith(".wmv")
    || file.type === "video/x-ms-wmv"
    || file.type === "application/vnd.ms-asf";
}

async function transcodeWmv(file: File, signal: AbortSignal) {
  const response = await fetch("/api/video/transcode", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-File-Name": file.name },
    body: file,
    signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || "WMV 转换失败，请确认文件完整后重试。");
  }
  const name = file.name.replace(/\.wmv$/i, ".mp4");
  return new File([await response.blob()], name, { type: "video/mp4" });
}

function LiveAvatarStudio() {
  const photoPickerRef = useRef<HTMLInputElement>(null);
  const videoPickerRef = useRef<HTMLInputElement>(null);
  const generationAbortRef = useRef<AbortController | null>(null);
  const transcodeAbortRef = useRef<AbortController | null>(null);
  const objectUrlsRef = useRef(new Set<string>());
  const [photo, setPhoto] = useState<SelectedFile | null>(null);
  const [motionVideo, setMotionVideo] = useState<SelectedFile | null>(null);
  const [provider, setProvider] = useState<HumanVideoProvider>(() => {
    try {
      return localStorage.getItem("human-video-provider") === "local" ? "local" : "hosted";
    } catch {
      return "hosted";
    }
  });
  const [service, setService] = useState<HumanVideoService | null>(null);
  const [serviceChecking, setServiceChecking] = useState(true);
  const [transcoding, setTranscoding] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [durationMode, setDurationMode] = useState<"full" | "custom">("full");
  const [durationInput, setDurationInput] = useState("");
  const [sourceDuration, setSourceDuration] = useState(0);
  const [resultUrl, setResultUrl] = useState("");
  const [resultName, setResultName] = useState("");

  useEffect(() => {
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]);
    setServiceChecking(true);
    void checkVideoService(signal, provider).then(setService).catch((error) => {
      if (!request.signal.aborted) {
        setService({
          ready: false,
          destination: provider === "local" ? "RTX 5090 本地 GPU" : "Wan 2.2 Animate 托管服务",
          message: error instanceof Error ? error.message : "暂时无法连接视频生成服务。",
        });
      }
    }).finally(() => {
      if (!request.signal.aborted) setServiceChecking(false);
    });
    return () => request.abort();
  }, [provider]);

  useEffect(() => {
    try {
      localStorage.setItem("human-video-provider", provider);
    } catch {
      // Storage can be unavailable in private browsing contexts.
    }
  }, [provider]);

  useEffect(() => () => {
    generationAbortRef.current?.abort();
    transcodeAbortRef.current?.abort();
    for (const url of objectUrlsRef.current) URL.revokeObjectURL(url);
  }, []);

  const createObjectUrl = (file: File) => {
    const url = URL.createObjectURL(file);
    objectUrlsRef.current.add(url);
    return url;
  };

  const releaseFile = (selection: SelectedFile | null) => {
    if (!selection) return;
    URL.revokeObjectURL(selection.url);
    objectUrlsRef.current.delete(selection.url);
  };

  const refreshService = async () => {
    const request = new AbortController();
    setServiceChecking(true);
    setErrorMessage("");
    try {
      setService(await checkVideoService(AbortSignal.any([
        request.signal,
        AbortSignal.timeout(8_000),
      ]), provider));
    } catch (error) {
      setService({
        ready: false,
        destination: provider === "local" ? "RTX 5090 本地 GPU" : "Wan 2.2 Animate 托管服务",
        message: error instanceof Error ? error.message : "暂时无法连接视频生成服务。",
      });
    } finally {
      setServiceChecking(false);
    }
  };

  const selectPhoto = (file?: File) => {
    if (!file) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || !file.size || file.size > photoLimit) {
      setErrorMessage("请选择 10 MB 以内的 JPG、PNG 或 WebP 照片。");
      return;
    }
    releaseFile(photo);
    setPhoto({ file, url: createObjectUrl(file) });
    setResultUrl("");
    setResultName("");
    setErrorMessage("");
    setStatusMessage("");
  };

  const selectMotionVideo = async (file?: File) => {
    if (!file) return;
    if (!file.type.startsWith("video/") && !isWmvFile(file)) {
      setErrorMessage("请选择 MP4、WebM、MOV 或 WMV 动作视频。");
      return;
    }
    if (!file.size) {
      setErrorMessage("动作视频文件为空。");
      return;
    }

    transcodeAbortRef.current?.abort();
    const controller = new AbortController();
    transcodeAbortRef.current = controller;
    setTranscoding(isWmvFile(file));
    setErrorMessage("");
    setStatusMessage(isWmvFile(file) ? "正在转换 WMV" : "");
    try {
      const playableFile = isWmvFile(file) ? await transcodeWmv(file, controller.signal) : file;
      releaseFile(motionVideo);
      setMotionVideo({ file: playableFile, url: createObjectUrl(playableFile) });
      setSourceDuration(0);
      setDurationMode("full");
      setDurationInput("");
      setResultUrl("");
      setResultName("");
      if (isWmvFile(file)) setStatusMessage("");
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorMessage(error instanceof Error ? error.message : "视频转换失败，请重试。");
        setStatusMessage("");
      }
    } finally {
      if (transcodeAbortRef.current === controller) transcodeAbortRef.current = null;
      setTranscoding(false);
    }
  };

  const generate = async () => {
    if (!photo || !motionVideo || !canGenerate) return;
    const controller = new AbortController();
    generationAbortRef.current = controller;
    setGenerating(true);
    setErrorMessage("");
    setResultUrl("");
    setResultName("");
    try {
      const result = await generateHumanVideo(
        photo.file,
        motionVideo.file,
        durationMode === "custom" ? customDuration : undefined,
        controller.signal,
        setStatusMessage,
        provider,
      );
      setResultUrl(result.url);
      setResultName(result.name);
      setStatusMessage("视频生成完成");
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorMessage(error instanceof Error ? error.message : "真人视频生成失败，请稍后重试。");
        setStatusMessage("");
      }
    } finally {
      if (generationAbortRef.current === controller) generationAbortRef.current = null;
      setGenerating(false);
    }
  };

  const clearInputs = () => {
    if (generating || transcoding) return;
    releaseFile(photo);
    releaseFile(motionVideo);
    setPhoto(null);
    setMotionVideo(null);
    setSourceDuration(0);
    setDurationMode("full");
    setDurationInput("");
    setResultUrl("");
    setResultName("");
    setStatusMessage("");
    setErrorMessage("");
  };

  const customDuration = Number(durationInput);
  const durationValid = Number.isFinite(customDuration) && customDuration > 0
    && (!sourceDuration || customDuration <= sourceDuration);
  const canGenerate = Boolean(photo && motionVideo && service?.ready && !generating && !transcoding
    && !serviceChecking && (durationMode === "full" || durationValid));
  const appStatus = serviceChecking
    ? `正在连接${provider === "local" ? "RTX 5090 本地 GPU" : "Wan 2.2 Animate 托管服务"}`
    : service?.ready ? `${service.destination} 已就绪` : `${provider === "local" ? "本地 GPU" : "托管服务"}暂不可用`;

  return (
    <div className="studio-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="形随首页">
          <span className="brand-mark"><Waves size={17} strokeWidth={2.2} /></span>
          <span className="brand-word">形随</span>
          <span className="brand-divider" />
          <span className="brand-caption">HUMAN MOTION</span>
        </a>
        <div className="runtime-status">
          <span className={`runtime-dot ${service?.ready ? "is-ready" : ""}`} />
          <Activity size={14} />
          <span>{appStatus}</span>
          {!serviceChecking && !service?.ready && (
            <button className="icon-button status-retry" type="button" title="重新检查服务" aria-label="重新检查服务" onClick={() => void refreshService()}>
              <RotateCcw size={14} />
            </button>
          )}
        </div>
        <a className="icon-button top-help" title="项目说明" aria-label="查看项目说明" href="/README.md" target="_blank" rel="noreferrer">
          <CircleHelp size={17} />
        </a>
      </header>

      <main id="top" className="main-workspace">
        <section className="titlebar">
          <div>
            <h1>照片驱动真人视频</h1>
            <p>上传人物照片和动作视频，生成同一人物的动作替换视频。</p>
          </div>
          <div className="privacy-note"><ShieldCheck size={15} /><span>{provider === "local" ? "素材发送到 192.168.30.70 本地 GPU" : "素材发送到所选托管 GPU 服务"}</span></div>
        </section>

        <section className="input-grid" aria-label="人物照片和动作视频">
          <article className="studio-panel input-panel">
            <div className="panel-heading">
              <div className="step-index">01</div>
              <div className="panel-title-wrap">
                <h2>人物照片</h2>
                <span>作为生成角色外观</span>
              </div>
            </div>
            <div className={`media-stage input-stage photo-stage ${photo ? "has-media" : ""}`}>
              {photo ? (
                <img src={photo.url} alt="已选择的人物照片" />
              ) : (
                <div className="stage-placeholder">
                  <span className="placeholder-icon"><ImagePlus size={21} /></span>
                  <strong>选择一张清晰人物照片</strong>
                  <span>建议正面、单人、上半身或全身入镜</span>
                </div>
              )}
              {photo && <span className="media-file-name" title={photo.file.name}>{photo.file.name}</span>}
            </div>
            <input ref={photoPickerRef} type="file" accept="image/jpeg,image/png,image/webp" hidden disabled={generating} onChange={(event) => { selectPhoto(event.target.files?.[0]); event.currentTarget.value = ""; }} />
            <div className="panel-actions">
              <button className="action-button action-secondary" type="button" onClick={() => photoPickerRef.current?.click()} disabled={generating}>
                <Upload size={15} />{photo ? "更换照片" : "上传人物照片"}
              </button>
              <span className="action-hint">JPG / PNG / WebP · 最大 10 MB</span>
            </div>
          </article>

          <article className="studio-panel input-panel">
            <div className="panel-heading">
              <div className="step-index">02</div>
              <div className="panel-title-wrap">
                <h2>动作视频</h2>
                <span>提供动作和镜头</span>
              </div>
            </div>
            <div className={`media-stage input-stage motion-stage ${motionVideo ? "has-media" : ""}`}>
              {motionVideo ? (
                <video
                  key={motionVideo.url}
                  src={motionVideo.url}
                  controls
                  playsInline
                  preload="metadata"
                  onDurationChange={(event) => {
                    const duration = event.currentTarget.duration;
                    setSourceDuration(Number.isFinite(duration) && duration > 0 ? duration : 0);
                  }}
                />
              ) : (
                <div className="stage-placeholder">
                  <span className="placeholder-icon"><Video size={21} /></span>
                  <strong>选择一段动作参考视频</strong>
                  <span>单人全身、动作连续且无遮挡时效果更稳定</span>
                </div>
              )}
              {transcoding && <div className="media-processing"><LoaderCircle className="spin" size={15} />正在转换 WMV</div>}
              {motionVideo && <span className="media-file-name" title={motionVideo.file.name}>{motionVideo.file.name}</span>}
            </div>
            <input ref={videoPickerRef} type="file" accept={videoAccept} hidden disabled={generating || transcoding} onChange={(event) => { void selectMotionVideo(event.target.files?.[0]); event.currentTarget.value = ""; }} />
            <div className="panel-actions">
              <button className="action-button action-secondary" type="button" onClick={() => videoPickerRef.current?.click()} disabled={generating || transcoding}>
                {transcoding ? <LoaderCircle className="spin" size={15} /> : <Upload size={15} />}
                {motionVideo ? "更换视频" : "上传动作视频"}
              </button>
              <span className="action-hint">MP4 / WebM / MOV / WMV</span>
            </div>
          </article>
        </section>

        <section className="generation-bar" aria-label="生成设置">
          <div className="provider-switch" role="group" aria-label="生成服务">
            <button
              className={provider === "hosted" ? "provider-option is-selected" : "provider-option"}
              type="button"
              aria-pressed={provider === "hosted"}
              disabled={generating || transcoding}
              onClick={() => { setProvider("hosted"); setErrorMessage(""); setStatusMessage(""); }}
            >
              <Cloud size={14} />托管 GPU
            </button>
            <button
              className={provider === "local" ? "provider-option is-selected" : "provider-option"}
              type="button"
              aria-pressed={provider === "local"}
              disabled={generating || transcoding}
              onClick={() => { setProvider("local"); setErrorMessage(""); setStatusMessage(""); }}
            >
              <Cpu size={14} />本地 RTX 5090
            </button>
          </div>
          <div className="duration-control">
            <label htmlFor="duration-mode">生成时长</label>
            <select
              id="duration-mode"
              value={durationMode}
              disabled={!motionVideo || generating || transcoding}
              onChange={(event) => setDurationMode(event.target.value === "custom" ? "custom" : "full")}
            >
              <option value="full">原视频全长</option>
              <option value="custom">自定义</option>
            </select>
            {durationMode === "custom" ? (
              <label className="duration-value">
                <input
                  type="number"
                  aria-label="自定义生成时长（秒）"
                  aria-invalid={durationInput !== "" && !durationValid}
                  min={0}
                  max={sourceDuration || undefined}
                  step="any"
                  value={durationInput}
                  disabled={generating || transcoding}
                  onChange={(event) => setDurationInput(event.target.value)}
                />
                秒
              </label>
            ) : sourceDuration > 0 && <output>{new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(sourceDuration)} 秒</output>}
          </div>
          <span className="generation-note">Wan 2.2 Animate · 异步生成</span>
          <button className="action-button action-primary generate-button" type="button" onClick={() => void generate()} disabled={!canGenerate}>
            {generating ? <LoaderCircle className="spin" size={16} /> : <Waves size={16} />}
            {generating ? "正在生成" : "生成真人视频"}
          </button>
          {(photo || motionVideo || resultUrl) && (
            <button className="icon-button clear-button" type="button" title="清空当前素材和结果" aria-label="清空当前素材和结果" disabled={generating || transcoding} onClick={clearInputs}>
              <RotateCcw size={15} />
            </button>
          )}
        </section>

        {(statusMessage || (!serviceChecking && !service?.ready)) && (
          <div className={`service-note ${service?.ready ? "" : "service-note-warning"}`} role="status">
            {service?.ready ? <Check size={14} /> : <AlertTriangle size={14} />}
            <span>{statusMessage || service?.message || "Wan 2.2 Animate 托管服务暂不可用。"}</span>
          </div>
        )}
        {(errorMessage || (durationMode === "custom" && durationInput && !durationValid)) && (
          <div className="error-banner" role="alert">{errorMessage || "请输入大于 0 且不超过原视频时长的秒数。"}</div>
        )}

        <section className="result-section" aria-label="生成结果">
          <div className="result-heading">
            <div>
              <div className="step-index">03</div>
              <h2>生成结果</h2>
            </div>
            {resultUrl && (
              <a className="action-button action-secondary" href={`${resultUrl}?download=1`}>
                <Download size={15} />下载视频
              </a>
            )}
          </div>
          <div className={`media-stage result-stage ${resultUrl ? "has-media" : ""}`}>
            {resultUrl ? (
              <video src={resultUrl} controls playsInline preload="metadata" />
            ) : (
              <div className="stage-placeholder result-placeholder">
                <span className="placeholder-icon"><Video size={21} /></span>
                <strong>{generating ? "模型正在处理视频" : "生成后在此预览"}</strong>
                <span>{generating ? statusMessage || "GPU 队列处理中" : "生成结果可在页面播放或下载"}</span>
              </div>
            )}
            {resultName && <span className="media-file-name">{resultName}</span>}
          </div>
        </section>

        <footer className="studio-footer">
          <span><ShieldCheck size={14} />{provider === "local" ? "照片和动作视频会发送至 192.168.30.70 的 RTX 5090。" : "照片和动作视频会发送至当前选择的 Wan 2.2 Animate 托管服务。"}</span>
          <span className="footer-separator" />
          <span>{provider === "local" ? "本地 GPU 队列处理，生成不是实时直播。" : "公共 GPU 排队和额度会影响等待时间，生成不是实时直播。"}</span>
          {provider === "hosted" && <a className="footer-link" href={service?.url || "https://wan-ai-wan2-2-animate.ms.show"} target="_blank" rel="noreferrer">托管模型 Space</a>}
        </footer>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<LiveAvatarStudio />);
