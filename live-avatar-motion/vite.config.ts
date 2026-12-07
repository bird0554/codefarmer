import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { createHostedModelMiddleware } from "./model-service/hosted.mjs";
import { createHumanVideoMiddleware } from "./model-service/human-video.mjs";
import { createVideoTranscodeMiddleware } from "./model-service/video-transcode.mjs";

function internalModelStatus(origin: string): Plugin {
  const setup: NonNullable<Plugin["configureServer"]> = (server) => {
    server.middlewares.use("/api/3d/healthz", async (req, res, next) => {
      if (req.method !== "GET") return next();
      let ready = false;
      try {
        const upstream = await fetch(`${origin}/api/3d/healthz`, {
          redirect: "error",
          signal: AbortSignal.timeout(3_000),
        });
        if (upstream.ok) ready = (await upstream.json())?.ready === true;
        else await upstream.body?.cancel();
      } catch {
        // Local avatars remain available when the GPU service is offline.
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ ready, mode: "internal", destination: origin }));
    });
  };
  return {
    name: "internal-avatar-model-status",
    configureServer: setup,
    configurePreviewServer: setup,
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), [
    "FAL_KEY",
    "AVATAR_MODEL_SERVICE_URL",
    "HUNYUAN_MODEL_SERVICE_URL",
    "HUNYUAN_MODEL_SERVICE_TOKEN",
    "HUMAN_VIDEO_SPACE_URL",
    "HUMAN_VIDEO_SPACE_TOKEN",
    "HUMAN_VIDEO_PROVIDER",
    "HUMAN_VIDEO_LOCAL_URL",
    "HUMAN_VIDEO_LOCAL_TOKEN",
    "FFMPEG_PATH",
  ]);
  const videoTranscode: Plugin = {
    name: "wmv-video-transcode",
    configureServer(server) {
      server.middlewares.use(createVideoTranscodeMiddleware({ ffmpegPath: env.FFMPEG_PATH || "ffmpeg" }));
    },
    configurePreviewServer(server) {
      server.middlewares.use(createVideoTranscodeMiddleware({ ffmpegPath: env.FFMPEG_PATH || "ffmpeg" }));
    },
  };
  const localGpuUrl = env.HUMAN_VIDEO_LOCAL_URL || "http://192.168.30.70:18100";
  const humanVideo: Plugin = {
    name: "hosted-human-video-generation",
    configureServer(server) {
      if (server.httpServer) server.httpServer.requestTimeout = 0;
      server.middlewares.use(createHumanVideoMiddleware({
        provider: env.HUMAN_VIDEO_PROVIDER || "hosted",
        spaceUrl: env.HUMAN_VIDEO_SPACE_URL,
        spaceToken: env.HUMAN_VIDEO_SPACE_TOKEN,
        localUrl: localGpuUrl,
        localToken: env.HUMAN_VIDEO_LOCAL_TOKEN,
        ffmpegPath: env.FFMPEG_PATH,
      }));
    },
    configurePreviewServer(server) {
      if (server.httpServer) server.httpServer.requestTimeout = 0;
      server.middlewares.use(createHumanVideoMiddleware({
        provider: env.HUMAN_VIDEO_PROVIDER || "hosted",
        spaceUrl: env.HUMAN_VIDEO_SPACE_URL,
        spaceToken: env.HUMAN_VIDEO_SPACE_TOKEN,
        localUrl: localGpuUrl,
        localToken: env.HUMAN_VIDEO_LOCAL_TOKEN,
        ffmpegPath: env.FFMPEG_PATH,
      }));
    },
  };
  const target = env.AVATAR_MODEL_SERVICE_URL?.trim();
  if (target) {
    const url = new URL(target);
    if (!["http:", "https:"].includes(url.protocol) || url.href !== `${url.origin}/`) {
      throw new Error("AVATAR_MODEL_SERVICE_URL must be an HTTP(S) origin.");
    }
    const proxy = { "/api/3d": { target: url.origin, changeOrigin: true } };
    return {
      plugins: [react(), videoTranscode, humanVideo, internalModelStatus(url.origin)],
      server: { proxy },
      preview: { proxy },
    };
  }

  const modelService: Plugin = {
    name: "avatar-model-service",
    configureServer(server) {
    server.middlewares.use(createHostedModelMiddleware({
      apiKey: env.FAL_KEY,
      hunyuanServiceUrl: env.HUNYUAN_MODEL_SERVICE_URL,
      hunyuanServiceToken: env.HUNYUAN_MODEL_SERVICE_TOKEN,
    }));
    },
    configurePreviewServer(server) {
      server.middlewares.use(createHostedModelMiddleware({
        apiKey: env.FAL_KEY,
        hunyuanServiceUrl: env.HUNYUAN_MODEL_SERVICE_URL,
        hunyuanServiceToken: env.HUNYUAN_MODEL_SERVICE_TOKEN,
      }));
    },
  };
  return {
    plugins: [react(), videoTranscode, humanVideo, modelService],
  };
});
