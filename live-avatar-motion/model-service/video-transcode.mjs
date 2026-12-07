import { createWriteStream, createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";

const API = "/api/video/transcode";

function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function runFfmpeg(ffmpegPath, input, output, duration, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      "-y", "-hide_banner", "-loglevel", "error",
      "-analyzeduration", "100M", "-probesize", "100M",
      "-i", input,
      ...(duration === undefined ? [] : ["-t", duration.toFixed(6)]),
      "-map", "0:v:0", "-map", "0:a:0?",
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-movflags", "+faststart", output,
    ], { windowsHide: true, signal, stdio: ["ignore", "ignore", "pipe"] });
    let diagnostics = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-2_000);
    });
    let processError;
    child.once("error", (error) => { processError = error; });
    child.once("close", (code, signal) => {
      if (processError) reject(processError);
      else if (code === 0) resolve();
      else reject(new Error(diagnostics.trim() || `ffmpeg exited with ${signal || code}`));
    });
  });
}

export function trimVideo(ffmpegPath = "ffmpeg", input, output, duration, signal) {
  return runFfmpeg(ffmpegPath, input, output, duration, signal);
}

export function probeVideoDuration(ffmpegPath = "ffmpeg", input, signal) {
  const ffprobePath = path.join(path.dirname(ffmpegPath), /^ffmpeg\.exe$/i.test(path.basename(ffmpegPath)) ? "ffprobe.exe" : "ffprobe");
  return new Promise((resolve, reject) => {
    const child = spawn(ffprobePath, [
      "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration:format=duration", "-of", "json", input,
    ], { windowsHide: true, signal, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      try {
        if (code !== 0) throw new Error("ffprobe failed");
        const metadata = JSON.parse(output);
        const duration = [metadata.streams?.[0]?.duration, metadata.format?.duration]
          .map(Number).find((value) => Number.isFinite(value) && value > 0);
        if (!metadata.streams?.length || duration === undefined) throw new Error("No video duration");
        resolve(duration);
      } catch (error) {
        reject(error);
      }
    });
  });
}

export function createVideoTranscodeMiddleware({ ffmpegPath = "ffmpeg" } = {}) {
  return async function videoTranscodeMiddleware(req, res, next) {
    const requestPath = req.url?.split("?", 1)[0];
    if (requestPath !== API) return next();
    if (req.method !== "POST") return sendJson(res, 405, { error: "只支持 POST WMV 转码请求。" });

    const controller = new AbortController();
    res.once("close", () => controller.abort());
    let directory;
    try {
      directory = await mkdtemp(path.join(os.tmpdir(), "live-avatar-wmv-"));
      const input = path.join(directory, "input.wmv");
      const output = path.join(directory, "output.mp4");
      await pipeline(req, createWriteStream(input, { flags: "wx" }), { signal: controller.signal });
      await runFfmpeg(ffmpegPath, input, output, undefined, controller.signal);
      const outputSize = (await stat(output)).size;
      if (!outputSize) throw new Error("ffmpeg 没有生成可播放的视频。");
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": outputSize,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      });
      await pipeline(createReadStream(output), res, { signal: controller.signal });
    } catch (error) {
      if (res.destroyed) return;
      if (!res.headersSent) {
        const detail = String(error?.message || "");
        const message = /ENOENT|spawn ffmpeg/i.test(detail)
          ? "WMV 播放需要 ffmpeg，请配置 FFMPEG_PATH 或把 ffmpeg 加入系统 PATH。"
          : "WMV 转换失败，请确认文件完整后重试。";
        sendJson(res, 422, { error: message });
      } else {
        res.destroy();
      }
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(console.error);
    }
  };
}
