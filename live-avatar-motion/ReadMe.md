# 形随 · 照片驱动真人视频

独立的浏览器工作台。上传一张人物照片和一段动作视频，Wan 2.2 Animate 会以照片作为人物外观参考，使用视频中的动作生成可预览、下载的真人风格视频。主流程不需要先生成静态 3D 模型，也不提供实时直播驱动。可切换 ModelScope Studio、Hugging Face Gradio Space 或 `192.168.30.70` 上的本地 GPU 推理服务。

## 本机运行

需要 Node.js 22 或更新版本、npm，以及支持 MP4 播放的浏览器。在工程目录运行：

```powershell
npm ci
npm run dev
```

默认地址为 `http://127.0.0.1:5173`。选择人物照片和动作视频后，生成时长默认为「原视频全长」。选择「自定义」可输入秒数，从视频开头生成指定长度的片段。每次更换动作视频都会恢复全长。完成后可在页面播放或下载 MP4。

照片接受 JPG、PNG、WebP，最大 10 MB。动作视频接受 MP4、WebM、MOV、WMV。上传代理和 WMV 转码会将视频流式写入临时磁盘，不设固定视频文件大小上限。大文件需要足够的临时磁盘空间，托管服务仍可能拒收超过其自身限制的文件。本机 ffmpeg 用于 WMV 转码和托管任务的片段截取，Hugging Face 全长任务使用 ffprobe 读取源视频时长。Windows 可将 ffmpeg、ffprobe 加入 `PATH`，或在 `.env.local` 设置 `FFMPEG_PATH` 并重启 Vite。

生成时，照片和视频会通过本机 Vite 服务上传至当前选择的 Wan 2.2 Animate 服务。不要上传未经授权的人物照片或视频。公共 GPU 可能排队、冷启动或暂时不可用。单次生成不是实时处理或直播。

## 服务配置

页面生成栏可以切换「托管 GPU」和「本地 RTX 5090」，选择会保存在当前浏览器，并在健康检查和任务提交时路由到对应服务。托管模式默认使用 ModelScope 官方 Studio，无需 API 密钥，也可通过 `.env.local` 改用 Hugging Face 或兼容的私有 Gradio 服务。`HUMAN_VIDEO_LOCAL_URL` 默认指向 `http://192.168.30.70:18100`，可在 `.env.local` 覆盖。`.env.local` 中的 `HUMAN_VIDEO_PROVIDER` 是未传 provider 的旧 API 请求所用默认值。ModelScope 自定义时长由本机先截取片段再上传，Hugging Face Space 另有其模型时长限制：

```dotenv
HUMAN_VIDEO_SPACE_URL=https://wan-ai-wan2-2-animate.ms.show
HUMAN_VIDEO_SPACE_TOKEN=
HUMAN_VIDEO_PROVIDER=hosted
HUMAN_VIDEO_LOCAL_URL=http://192.168.30.70:18100
HUMAN_VIDEO_LOCAL_TOKEN=
```

托管模式会读取 `/gradio_api/info` 自动识别接口。Hugging Face Wan Animate 使用 `/gradio_api/call/v2/animate_scene`，接收 `input_video`、`max_duration_s`、`edited_frame`、`rc_str`、`resolution_choice`，任务流为 `/gradio_api/call/animate_scene/{event_id}`。ModelScope Studio 使用 `/gradio_api/call/predict`，接收 `ref_img`、`video`、`model_id`、`model`，任务流为 `/gradio_api/call/predict/{event_id}`。同源健康接口支持 `GET /api/human-video/healthz?provider=hosted|local`，任务表单可选传入 `provider` 字段；不传时使用 `HUMAN_VIDEO_PROVIDER`。选择 `hosted` 后会按托管服务接口自动选择 ModelScope 或 Hugging Face，创建任务时确定的 provider 会用于后续状态轮询与结果下载。

本地模式由 Vite 服务端访问 `HUMAN_VIDEO_LOCAL_URL`，浏览器仍只调用同源 `/api/human-video`。`local-gpu-api/` 提供运行在 RTX 5090 主机 `18100` 端口的兼容 API，内部向 ComfyUI `8188` 提交 Kijai Wan Animate 工作流，处理照片和动作视频上传、任务状态以及 MP4 结果。工作流通过 ComfyUI `/object_info` 转成 API prompt，并按输入视频方向设置输出尺寸。转换器会把旧工作流的 Windows 模型路径转为 ComfyUI 使用的正斜杠路径，并兼容包含 `seed_behavior` 的旧版 WanVideoSampler 控件顺序；当前节点移除该控件后仍按 schema 正确映射。旧工作流中为空的数值控件会采用当前节点的 schema 默认值。Wan Animate 的人脸适配器使用单批条件输入，内置工作流将 `batched_cfg` 关闭以避免条件分支与 motion embedding 的 batch 维度冲突。服务通过 ffprobe 检测输入音轨，静音视频不连接可选音频输入，有音轨的视频正常保留声音。

远端测试部署使用 `/opt/wan22-animate/source/ComfyUI` 作为唯一 ComfyUI 根目录，模型目录位于其 `models/` 下。主模型使用 `Wan2_2-Animate-14B_fp8_scaled_e4m3fn_KJ_v2.safetensors`，下载后必须按仓库 SHA-256 校验再去掉临时后缀。辅助文件分别放在 `models/vae/wanvideo`、`models/text_encoders`、`models/loras/WanVideo`、`models/loras/WanVideo/Lightx2v`、`models/clip_vision` 和 `models/sam2`，工作流中的相对路径与这些目录保持一致。ComfyUI 只监听 `127.0.0.1:8188`，API 监听 `0.0.0.0:18100`。

启动前先确认所有模型文件大小和 SHA-256 均与公开仓库元数据一致，再启动 ComfyUI 和 API。远端 API 健康检查地址为 `http://192.168.30.70:18100/api/v1/wan-animate/healthz`。健康检查通过只代表节点、模型路径和 ComfyUI 已就绪，第一次真实生成仍需使用一张人物照片和一段动作视频验证。

远端部署目录为 `/opt/wan22-animate`。先启动 ComfyUI，再在 `local-gpu-api/` 安装依赖并运行 `uvicorn app:app --host 0.0.0.0 --port 18100`。同机部署时，给 GPU API 设置 `COMFY_INPUT_DIR=/opt/wan22-animate/source/ComfyUI/input`，并确保服务有写权限。这样视频直接写入 ComfyUI 输入目录，绕开 ComfyUI 的 HTTP 上传大小限制。未配置共享目录时仍使用 ComfyUI 上传接口，受其配置约束。ComfyUI 保持监听 `127.0.0.1:8188`，避免占用现有 SQLBot 的 `8000` 端口。

本地推理服务需要提供以下 HTTP API：

| 方法与路径 | 请求或响应 |
| --- | --- |
| `GET /api/v1/wan-animate/healthz` | 返回 `{ "ready": true, "supports_duration": true }` |
| `POST /api/v1/wan-animate/jobs` | multipart 必填字段 `image` 和 `video`，可选 `duration` 为大于 0 的秒数，省略时使用原视频全长。返回 `{ "job_id": "..." }` |
| `GET /api/v1/wan-animate/jobs/{job_id}` | 返回 `{ "status": "queued" }`、`{ "status": "running" }`、`{ "status": "failed", "error": "..." }` 或 `{ "status": "succeeded" }` |
| `GET /api/v1/wan-animate/jobs/{job_id}/result` | 返回生成的 MP4，支持 HTTP Range 可选 |

本地工作流直接导出 WanVideoDecode 生成的帧，参考图、骨架、原视频及其他调试画面不会拼入成片。照片提供人物外观，动作视频提供姿态、表情和音轨。工作流使用全画面生成，背景由模型生成；示例工作流中针对单个视频设置的 SAM2 固定取点不参与提交。

本地写实工作流启用身体、手部和脸部关键点，按脸部关键点裁取表情参考，并给裁剪保留边缘。人脸适配强度使用 Kijai 节点默认值 1.0，采样使用 6 步 `dpm++_sde`，并启用 Wan Animate 重打光 LoRA（强度 1.0）与 Lightx2v 蒸馏 LoRA（强度 1.2）。动作视频读取尺寸按源视频宽高比独立计算，最长边默认限制为 960 像素并对齐到 16 的倍数，小于限制的视频不会放大。Wan Animate 生成画布单独按输入方向设置，默认竖屏为 816×1088、横屏为 1088×816，不再用该画布比例覆盖动作视频读取比例。可通过 GPU API 的环境变量 `WAN_INPUT_MAX_EDGE`、`WAN_OUTPUT_SHORT_EDGE` 和 `WAN_OUTPUT_LONG_EDGE` 分别调整输入长边上限和生成画布尺寸。生成时间会随时长和画面尺寸增加。

本地任务按 16 fps 加载动作视频。生成时临时补齐尾帧，满足 Wan 的 `4n+1` 帧数要求，其生成画面在导出时按实际载入的原始帧数截取。源音轨仍直接来自视频加载节点。本地任务没有固定的 30 分钟轮询上限，较长的视频仍受 ComfyUI 工作流内存和主机容量影响。托管任务提交后最多轮询 30 分钟。`HUMAN_VIDEO_LOCAL_TOKEN` 非空时会以 Bearer Token 发送。令牌仅由 Vite 服务端读取，不传到浏览器。`.env.local` 不应提交到版本库。

## 工程结构

| 路径 | 用途 |
| --- | --- |
| `src/main.tsx` | 照片与动作视频上传、生成状态、视频预览和下载界面 |
| `src/video-generation.ts` | 服务健康检查、任务提交和状态轮询 |
| `src/styles.css` | 工作台布局、响应式样式和状态反馈 |
| `model-service/human-video.mjs` | 动作视频流式暂存、托管 Gradio 与本地 GPU 接口适配、任务状态和视频结果代理 |
| `model-service/video-transcode.mjs` | WMV 转 MP4、托管任务片段截取和视频时长读取 |
| `local-gpu-api/app.py` | RTX 5090 本地 GPU 任务 API，与 ComfyUI 队列和结果文件衔接 |
| `local-gpu-api/workflow_api.py` | Kijai 前端工作流到 ComfyUI API prompt 的转换 |
| `local-gpu-api/wananimate-workflow.json` | Kijai Wan Animate 动作驱动工作流，主输出为独立成片 |
| `local-gpu-api/requirements.txt` | 本地 GPU API Python 依赖 |
| `vite.config.ts` | 注册生成、转码和兼容旧 3D 工具的本地接口 |
| `scripts/stage-mediapipe.mjs` | 同步旧 3D 工具资源及本说明到 `public/` |
| `test/human-video.test.mjs` | Hugging Face 与 ModelScope 真人视频任务接口的本地模拟集成测试 |
| `test/` | 旧 3D 驱动和 GPU Worker 的测试及资源 |

仓库还保留之前实验的 3D 数字人模块和接口，当前页面主流程不调用照片转静态 3D 模型。相关代码位于 `src/avatar-3d.ts`、`src/avatar-engine.ts`、`src/live-output.ts`、`src/model-service.ts` 和 `model-service/gpu/`。

## 检查

## RTX 5090 画质迭代记录（2026-12-07）

使用同一张参考照片、同一段动作视频和固定 seed 完成 3 秒实测。当前远端默认工作流为 6 步 `dpm++_sde`，启用 Wan Animate 重打光 LoRA（1.0）和 Lightx2v 蒸馏 LoRA（1.2），`face_strength=1.0`，输出为 `816×1088`、16 fps。1.31 倍中心裁切改善了人物在画面中的占比，头部、抬手和侧身动作仍在画面内，但下半身服装仍可能漂移。

为验证采样步数，曾临时使用 10 步生成并在任务提交后恢复默认 6 步。10 步结果已成功生成，任务为 `575bd7b8-82b7-4e9e-89b8-a55a465e400f`，成片为 `test/wan22-validation/pose-ab-20261207-time-aligned/local-center-zoom-1p31-10step.mp4`。逐帧对照显示 10 步只有轻微清晰度提升，面部漂移、嘴型变化和服装变化仍存在，因此没有替换默认 6 步配置。

为验证人脸适配强度，曾临时将 `face_strength` 从 1.0 调为 1.5，使用相同输入、seed 和 6 步采样，随后恢复 1.0。结果为 `test/wan22-validation/pose-ab-20261207-time-aligned/local-center-zoom-1p31-face-1p5-6step.mp4`。抽帧对照显示 1.0 的脸部细节明显比 1.5 清晰，1.5 还加重了面部柔化和表情变形，且没有解决服装漂移，因此保留 `face_strength=1.0`。

当前主要限制是参考照片只覆盖到大腿上部，动作视频包含完整下肢动作，模型需要补全参考图未展示的腿部和下装信息，因此成片下装轮廓可能变化。现有素材中没有同一人物的清晰全身照片，不能用动作视频里其他人物的全身画面代替身份参考。下一轮有效实验需要补充同一人物、全身和服装清晰的参考图，并保持裁切、seed、采样器和步数不变。缺少该素材前，不继续盲调采样步数或 `face_strength`。

既有托管样例为 25 fps，现有记录不能确认它使用了完全相同的输入，因此不能据此量化两种服务的差异。验证素材和生成结果保留在本地，不纳入源码发布。

```powershell
npm run build
node --test test/human-video.test.mjs test/live-output.test.mjs test/phone-tracking.test.mjs
python test/gpu_worker.test.py -v
python test/local-gpu-workflow.test.py
```

`npm ci` 的 `postinstall` 会将本说明同步到 `public/README.md`。仅更新说明时，可运行 `npm run postinstall`。`npm run preview` 可在构建后本机预览页面及同源接口。
