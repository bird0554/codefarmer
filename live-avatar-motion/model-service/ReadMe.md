# 托管图生 3D

## 托管服务

Vite 的开发和预览模式通过 `hosted.mjs` 接收 JPG、PNG 或 WebP 照片并转发给托管服务。单张照片默认使用 Hugging Face 上由 edoruin 托管的 TripoSR。`hosted-triposr.mjs` 在同一个 Gradio 会话中去除照片背景并生成带顶点颜色的 GLB。 [TripoSR Space](https://huggingface.co/spaces/edoruin/TripoSR-Edoruin-TrueGPU) · [TripoSR 源码](https://github.com/VAST-AI-Research/TripoSR)

同时提交 `image`、`front`、`back`、`left` 和 `right` 五个表单字段时，`hosted.mjs` 会调用 Hunyuan3D-2MV 的 `generation_all` 和 `on_export_click`，并将纹理网格导出为 GLB。公共 Space 的纹理导出器出现 PLY 兼容错误时，会改用 `shape_generation` 返回的多视角白模，并在任务中附带回退提示。`image` 与 `front` 必须是同一张正面照。公共 Space 配额由平台控制，也可通过 `HUNYUAN_MODEL_SERVICE_URL` 选择兼容的托管实例。私人实例的可选 Bearer 令牌使用 `HUNYUAN_MODEL_SERVICE_TOKEN`，两项都由 Vite 服务端读取。结果作为静态 GLB 下载并由工作台检查，网格不自动声明为可实时驱动角色。 [Hunyuan3D-2MV Space](https://huggingface.co/spaces/tencent/Hunyuan3D-2mv)

配置 `FAL_KEY` 后使用 fal 托管的 Microsoft TRELLIS。所选照片会发送至 fal，调用按 fal 账户计费，可生成带纹理的静态网格。任务记录在本地服务进程中保留最多 12 小时，文件还受托管平台的保留期限约束。单份 GLB 下载上限为 100 MB。 [fal TRELLIS API](https://fal.ai/models/fal-ai/trellis/api)

| 方法 | 地址 | 用途 |
| --- | --- | --- |
| GET | `/api/3d/healthz` | 返回 `ready`、`mode` 和 `destination`。托管模式的 `ready` 表示本机可以提交任务，模型上游状态和额度在实际提交时检查 |
| POST | `/api/3d/jobs` | 通过 `multipart/form-data` 的 `image` 字段上传单照，或同时上传 `image`、`front`、`back`、`left`、`right` 五张不超过 10 MB 的图片。返回任务 `id` 和 `status` |
| GET | `/api/3d/jobs/{id}` | 返回任务 `id` 和 `status`。状态有 `queued`、`running`、`succeeded`、`failed`，失败时可返回 `error` |
| GET | `/api/3d/jobs/{id}/model` | 下载已生成的 GLB 2.0 文件 |

`AVATAR_MODEL_SERVICE_URL` 优先于托管服务，Vite 使用相同的接口约定转发给内网服务。任务 ID 由字母、数字、下划线或连字符组成，长度为 1 到 128 字符。模型若带纹理，纹理须内嵌在 GLB 中。要实时跟随动作，返回的 GLB 须带蒙皮和工作台可识别的人形骨骼。

## 本机 GPU 服务源码

`gpu/` 包含 TripoSR 单图网格生成和 TokenRig 人体绑骨 worker。当前没有在 RTX 5090 上安装、运行或部署这套模型。TripoSR、TokenRig 和 Blender 属于各自独立的上游运行时，需按其固定版本说明另行准备 Python 3.11、兼容的 PyTorch CUDA、模型权重和 TokenRig 使用的 Blender 后台服务。TokenRig 文档要求至少约 14 GiB 显存。这个 worker 在每个任务开始前检查空闲显存是否达到 14 GiB，并为子进程指定被选中的 GPU UUID，不允许 TripoSR 安静退回 CPU。

TokenRig 的 Blender 后台服务必须运行并仅绑定 127.0.0.1。worker 会从上游 `bpy_server.py` 读取 `BPY_PORT`，探测本机对应的监听端口，并拒绝外网监听或未运行的服务配置。服务就绪还要求提供一个已验证的人形 GLB 样本，用于检查全身左右肢体、蒙皮、祖先关系和工作台支持的骨骼名称。样本验证通过不能代替每个生成结果的检查。若 TokenRig 输出 `bone_0` 一类通用名称，worker 会将任务判为失败，避免把静态网格或未知骨架报告为可实时驱动角色。

准备好两个源码目录、本地绑定验证样本和依赖后，在 GPU 主机配置以下服务进程变量：

| 变量 | 内容 |
| --- | --- |
| `TRIPOSR_DIR` | TripoSR 的固定版本源码目录，需含 `run.py` |
| `TOKENRIG_DIR` | TokenRig 的固定版本源码目录，需含 `demo.py` 和 loopback Blender 服务 |
| `AVATAR_RIG_VALIDATION_GLB` | 已由工作台检查过骨骼名称的 GLB 样本 |
| `AVATAR_GPU_DEVICE` | `nvidia-smi` 中单个目标 GPU 的索引，默认 0 |
| `TRIPOSR_PYTHON` | 可选的 TripoSR Python 解释器 |
| `TOKENRIG_PYTHON` | 可选的 TokenRig Python 解释器 |

安装 `gpu/requirements.txt` 并确认两个上游环境都能独立运行后，可在项目目录启动服务：

```powershell
python -m uvicorn service:app --app-dir model-service/gpu --host 127.0.0.1 --port 8091
```

开发时可让 Vite 同源代理转发到 `http://127.0.0.1:8091`。部署时应将模型 worker 和调用页面放在可访问的专用网络入口后，并另外设置认证、访问控制、磁盘配额和进程守护。它不会自行启动 Blender，也不包含 CUDA、TripoSR、TokenRig 或其权重。
