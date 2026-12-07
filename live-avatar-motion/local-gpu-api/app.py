from __future__ import annotations

import asyncio
import json
import math
import os
import shutil
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse

from workflow_api import FRAME_ALIGNMENT_NODES, WorkflowError, _widget_definitions, align_wan_input_frames, workflow_to_api


COMFY_URL = os.getenv("COMFY_URL", "http://127.0.0.1:8188").rstrip("/")
COMFY_INPUT_DIR = os.getenv("COMFY_INPUT_DIR")
WORKFLOW_PATH = Path(__file__).with_name("wananimate-workflow.json")
MAX_IMAGE_BYTES = 10 * 1024 * 1024
JOB_TTL_SECONDS = 3 * 60 * 60
FRAME_RATE = 16
OUTPUT_SHORT_EDGE = int(os.getenv("WAN_OUTPUT_SHORT_EDGE", "816"))
OUTPUT_LONG_EDGE = int(os.getenv("WAN_OUTPUT_LONG_EDGE", "1088"))
DIMENSION_ALIGNMENT = 16
VIDEO_MAX_EDGE = max(
    DIMENSION_ALIGNMENT,
    round(int(os.getenv("WAN_INPUT_MAX_EDGE", "960")) / DIMENSION_ALIGNMENT) * DIMENSION_ALIGNMENT,
)
MAX_JOBS = 16

app = FastAPI(title="Wan 2.2 Animate GPU API", docs_url=None, redoc_url=None)
jobs: dict[str, dict[str, Any]] = {}
object_info_cache: dict[str, Any] | None = None
object_info_lock = asyncio.Lock()


def _image_media(data: bytes) -> tuple[str, str] | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", ".jpg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp", ".webp"
    return None


def _video_media(data: bytes) -> tuple[str, str] | None:
    if len(data) >= 8 and data[4:8] == b"ftyp":
        return "video/mp4", ".mp4"
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return "video/webm", ".webm"
    return None


def _workflow() -> dict[str, Any]:
    try:
        return json.loads(WORKFLOW_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise HTTPException(503, "Wan Animate 工作流文件无法读取。") from error


async def _object_info() -> dict[str, Any]:
    global object_info_cache
    if object_info_cache is not None:
        return object_info_cache
    async with object_info_lock:
        if object_info_cache is not None:
            return object_info_cache
        try:
            async with httpx.AsyncClient(timeout=60) as client:
                response = await client.get(f"{COMFY_URL}/object_info")
                response.raise_for_status()
                object_info_cache = response.json()
        except (httpx.HTTPError, ValueError) as error:
            raise HTTPException(503, "ComfyUI 尚未就绪。") from error
    return object_info_cache


async def _comfy_json(path: str, method: str = "GET", **kwargs: Any) -> Any:
    try:
        async with httpx.AsyncClient(timeout=120) as client:
            response = await client.request(method, f"{COMFY_URL}{path}", **kwargs)
            response.raise_for_status()
            return response.json()
    except (httpx.HTTPError, ValueError) as error:
        raise HTTPException(502, "ComfyUI 请求失败。") from error


async def _read_upload(file: UploadFile, limit: int, label: str) -> bytes:
    data = await file.read(limit + 1)
    await file.close()
    if not data or len(data) > limit:
        raise HTTPException(413, f"{label}文件大小无效或超出限制。")
    return data


async def _upload_comfy(path: Path, content_type: str) -> str:
    try:
        with path.open("rb") as file:
            async with httpx.AsyncClient(timeout=180) as client:
                response = await client.post(
                    f"{COMFY_URL}/upload/image",
                    data={"type": "input", "overwrite": "true"},
                    files={"image": (path.name, file, content_type)},
                )
                if response.status_code == 413:
                    raise HTTPException(413, "ComfyUI 上传超过服务配置，请设置 COMFY_INPUT_DIR。")
                response.raise_for_status()
                result = response.json()
    except (httpx.HTTPError, ValueError) as error:
        raise HTTPException(502, "ComfyUI 未能接收上传文件。") from error
    name = result.get("name") if isinstance(result, dict) else None
    if not isinstance(name, str) or "/" in name or "\\" in name:
        raise HTTPException(502, "ComfyUI 未返回有效的输入文件名。")
    return name


def _write_inputs(directory: Path, photo: Path, image: bytes, video: Path, upload: Any) -> None:
    created = []
    try:
        with (directory / photo).open("xb") as destination:
            created.append(directory / photo)
            destination.write(image)
        with (directory / video).open("xb") as destination:
            created.append(directory / video)
            shutil.copyfileobj(upload, destination, length=1024 * 1024)
    except OSError:
        _remove_inputs(created)
        raise


def _remove_inputs(paths: list[Path]) -> None:
    for path in paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass


async def _stage_inputs(image: bytes, image_info: tuple[str, str], video: UploadFile, video_info: tuple[str, str], job_id: str) -> tuple[str, str, int, int, bool, list[Path]]:
    photo_file = Path(f"wan_{job_id}{image_info[1]}")
    video_file = Path(f"wan_{job_id}{video_info[1]}")
    await video.seek(0)
    if COMFY_INPUT_DIR:
        directory = Path(COMFY_INPUT_DIR)
        await run_in_threadpool(_write_inputs, directory, photo_file, image, video_file, video.file)
        width, height, has_audio = await _video_metadata(directory / video_file)
        return photo_file.name, video_file.name, width, height, has_audio, [directory / photo_file, directory / video_file]

    with tempfile.TemporaryDirectory(prefix="wan-inputs-") as temp:
        directory = Path(temp)
        await run_in_threadpool(_write_inputs, directory, photo_file, image, video_file, video.file)
        width, height, has_audio = await _video_metadata(directory / video_file)
        photo_name = await _upload_comfy(directory / photo_file, image_info[0])
        video_name = await _upload_comfy(directory / video_file, video_info[0])
        return photo_name, video_name, width, height, has_audio, []


def _align_dimension(value: float) -> int:
    """Keep video dimensions on the model's 16-pixel latent grid."""
    return max(DIMENSION_ALIGNMENT, int(round(value / DIMENSION_ALIGNMENT)) * DIMENSION_ALIGNMENT)


def _motion_dimensions(source_width: int, source_height: int) -> tuple[int, int]:
    """Scale the motion input to the configured edge without changing its aspect ratio."""
    if source_width < 1 or source_height < 1:
        raise ValueError("Video dimensions must be positive.")
    scale = min(1.0, VIDEO_MAX_EDGE / max(source_width, source_height))
    width = _align_dimension(source_width * scale)
    height = _align_dimension(source_height * scale)
    return width, height


def _model_dimensions(source_width: int, source_height: int) -> tuple[int, int]:
    """Return the fixed Wan generation canvas for the source orientation."""
    if source_width < 1 or source_height < 1:
        raise ValueError("Video dimensions must be positive.")
    if source_width >= source_height:
        return OUTPUT_LONG_EDGE, OUTPUT_SHORT_EDGE
    return OUTPUT_SHORT_EDGE, OUTPUT_LONG_EDGE


async def _video_metadata(path: Path) -> tuple[int, int, bool]:
    try:
        process = await asyncio.create_subprocess_exec(
            "ffprobe", "-v", "error",
            "-show_entries", "stream=codec_type,width,height", "-of", "json", str(path),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        stdout, _ = await asyncio.wait_for(process.communicate(), timeout=15)
        if process.returncode == 0:
            streams = json.loads(stdout).get("streams", [])
            video_stream = next((stream for stream in streams if stream.get("codec_type") == "video"), None)
            if video_stream is None:
                return OUTPUT_LONG_EDGE, OUTPUT_SHORT_EDGE, False
            has_audio = any(stream.get("codec_type") == "audio" for stream in streams)
            source_width, source_height = int(video_stream["width"]), int(video_stream["height"])
            if source_width < 1 or source_height < 1:
                return OUTPUT_LONG_EDGE, OUTPUT_SHORT_EDGE, has_audio
            return source_width, source_height, has_audio
    except (OSError, asyncio.TimeoutError, IndexError, KeyError, TypeError, ValueError):
        pass
    return OUTPUT_LONG_EDGE, OUTPUT_SHORT_EDGE, False


def _set_dimension_nodes(workflow: dict[str, Any], prompt: dict[str, dict[str, Any]], object_info: dict[str, Any], width: int, height: int) -> None:
    for node in workflow.get("nodes", []):
        if node.get("type") != "INTConstant":
            continue
        title = node.get("title")
        if title not in {"Width", "Height"}:
            continue
        node_id = str(node["id"])
        definitions = _widget_definitions(object_info["INTConstant"])
        if definitions:
            prompt[node_id]["inputs"][definitions[0][0]] = width if title == "Width" else height


def _extract_video(value: Any) -> dict[str, str] | None:
    if isinstance(value, dict):
        filename = value.get("filename")
        subfolder = value.get("subfolder", "")
        kind = value.get("type", "output")
        if isinstance(filename, str) and filename.lower().endswith(".mp4"):
            if isinstance(subfolder, str) and isinstance(kind, str):
                return {"filename": filename, "subfolder": subfolder, "type": kind}
        for child in value.values():
            found = _extract_video(child)
            if found:
                return found
    elif isinstance(value, list):
        for child in value:
            found = _extract_video(child)
            if found:
                return found
    return None


async def _prune_jobs() -> None:
    now = time.time()
    expired = [job_id for job_id, item in jobs.items() if item.get("completed_at") and now - item["completed_at"] > JOB_TTL_SECONDS]
    for job_id in expired:
        jobs.pop(job_id, None)


@app.get("/api/v1/wan-animate/healthz")
async def health() -> dict[str, Any]:
    try:
        info = await _object_info()
        workflow_to_api(_workflow(), info)
        missing = FRAME_ALIGNMENT_NODES.difference(info)
        if missing:
            raise HTTPException(503, "ComfyUI 缺少视频帧数对齐节点：" + ", ".join(sorted(missing)))
        if COMFY_INPUT_DIR and not os.access(COMFY_INPUT_DIR, os.W_OK | os.X_OK):
            raise HTTPException(503, "Wan API 无法写入 COMFY_INPUT_DIR。")
        await _comfy_json("/system_stats")
        return {"ready": True, "supports_duration": True}
    except (HTTPException, WorkflowError) as error:
        message = error.detail if isinstance(error, HTTPException) else str(error)
        return {"ready": False, "supports_duration": True, "message": message}


@app.post("/api/v1/wan-animate/jobs", status_code=202)
async def create_job(
    image: UploadFile = File(...),
    video: UploadFile = File(...),
    duration: float | None = Form(None),
) -> dict[str, str]:
    await _prune_jobs()
    if len(jobs) >= MAX_JOBS:
        raise HTTPException(429, "Wan Animate 任务记录已满，请稍后重试。")
    if duration is not None and (not math.isfinite(duration) or duration <= 0 or duration > 2_147_483_647 / FRAME_RATE):
        raise HTTPException(422, "请提供有效的生成时长（秒）。")

    image_bytes = await _read_upload(image, MAX_IMAGE_BYTES, "人物照片")
    image_info = _image_media(image_bytes)
    video_info = _video_media(await video.read(12))
    if image_info is None:
        raise HTTPException(415, "人物照片格式无效。")
    if video_info is None:
        raise HTTPException(415, "动作视频必须为 MP4 或 WebM。")

    workflow = _workflow()
    info = await _object_info()
    try:
        prompt = workflow_to_api(workflow, info)
    except WorkflowError as error:
        raise HTTPException(503, str(error)) from error

    photo_nodes = [node for node in prompt.values() if node["class_type"] == "LoadImage"]
    video_nodes = [(node_id, node) for node_id, node in prompt.items() if node["class_type"] == "VHS_LoadVideo"]
    output_nodes = [node for node in prompt.values() if node["class_type"] == "VHS_VideoCombine"]
    if len(photo_nodes) != 1 or len(video_nodes) != 1 or len(output_nodes) != 1 or FRAME_ALIGNMENT_NODES.difference(info):
        raise HTTPException(503, "Wan Animate 工作流输入或视频输出节点不匹配。")

    job_id = str(uuid.uuid4())
    try:
        photo_name, video_name, source_width, source_height, has_audio, input_paths = await _stage_inputs(image_bytes, image_info, video, video_info, job_id)
    except OSError as error:
        raise HTTPException(507, "无法暂存动作视频，请检查磁盘空间和 ComfyUI 输入目录。") from error
    video_width, video_height = _motion_dimensions(source_width, source_height)
    output_width, output_height = _model_dimensions(source_width, source_height)

    photo_node = photo_nodes[0]
    photo_input = next(iter(photo_node["inputs"]))
    photo_node["inputs"][photo_input] = photo_name
    video_node_id, video_node = video_nodes[0]
    video_inputs = video_node["inputs"]
    video_inputs["video"] = video_name
    video_inputs["frame_load_cap"] = 0 if duration is None else max(1, round(duration * FRAME_RATE))
    if "format" in video_inputs:
        video_inputs["format"] = "None"
    if "force_rate" in video_inputs:
        video_inputs["force_rate"] = FRAME_RATE
    if "custom_width" in video_inputs:
        video_inputs["custom_width"] = video_width
    if "custom_height" in video_inputs:
        video_inputs["custom_height"] = video_height
    align_wan_input_frames(prompt, video_node_id)
    output = output_nodes[0]["inputs"]
    trim_node_id = str(max(map(int, prompt)) + 1)
    prompt[trim_node_id] = {
        "class_type": "ImageFromBatch",
        "inputs": {"image": output["images"], "batch_index": 0, "length": [video_node_id, 1]},
    }
    output["images"] = [trim_node_id, 0]
    output["filename_prefix"] = f"WanAnimate/{job_id}"
    if not has_audio:
        output.pop("audio", None)
    if "save_output" in output:
        output["save_output"] = True
    _set_dimension_nodes(workflow, prompt, info, output_width, output_height)

    try:
        result = await _comfy_json("/prompt", "POST", json={"prompt": prompt, "client_id": job_id})
        prompt_id = result.get("prompt_id") if isinstance(result, dict) else None
        if not isinstance(prompt_id, str):
            raise HTTPException(502, "ComfyUI 没有返回有效任务编号。")
    except HTTPException:
        _remove_inputs(input_paths)
        raise
    jobs[job_id] = {"prompt_id": prompt_id, "status": "queued", "result": None, "input_paths": input_paths}
    return {"job_id": job_id}


@app.get("/api/v1/wan-animate/jobs/{job_id}")
async def get_job(job_id: str) -> dict[str, str]:
    item = jobs.get(job_id)
    if item is None:
        raise HTTPException(404, "任务不存在或已过期。")
    if item["status"] in {"queued", "running"}:
        try:
            history = await _comfy_json(f"/history/{item['prompt_id']}")
            entry = history.get(item["prompt_id"]) if isinstance(history, dict) else None
            if entry is not None:
                status = entry.get("status", {}).get("status_str")
                result = _extract_video(entry.get("outputs", {}))
                if result:
                    item["result"] = result
                    item["status"] = "succeeded"
                elif status == "error":
                    item["status"] = "failed"
                    item["error"] = "Wan Animate 推理失败，请检查服务端日志或更换输入。"
                else:
                    item["status"] = "running"
                if item["status"] in {"succeeded", "failed"}:
                    item["completed_at"] = time.time()
                    _remove_inputs(item.pop("input_paths", []))
            else:
                item["status"] = "running"
        except HTTPException:
            item["status"] = "running"
    response = {"status": item["status"]}
    if item["status"] == "failed":
        response["error"] = item.get("error", "Wan Animate 推理失败。")
    return response


@app.get("/api/v1/wan-animate/jobs/{job_id}/result")
async def get_result(job_id: str, request: Request) -> StreamingResponse:
    item = jobs.get(job_id)
    result = item.get("result") if item else None
    if not result:
        raise HTTPException(409, "视频尚未生成完成。")
    params = {key: result[key] for key in ("filename", "subfolder", "type")}
    headers = {"Range": request.headers["range"]} if request.headers.get("range") else {}
    try:
        client = httpx.AsyncClient(timeout=120)
        request_upstream = client.build_request("GET", f"{COMFY_URL}/view", params=params, headers=headers)
        response = await client.send(request_upstream, stream=True)
        if response.status_code not in {200, 206, 416}:
            await response.aclose()
            await client.aclose()
            raise HTTPException(502, "ComfyUI 视频结果读取失败。")
    except httpx.HTTPError as error:
        raise HTTPException(502, "ComfyUI 视频结果读取失败。") from error

    async def body():
        try:
            async for chunk in response.aiter_bytes():
                yield chunk
        finally:
            await response.aclose()
            await client.aclose()

    response_headers = {key: response.headers[key] for key in ("content-length", "content-range", "accept-ranges") if key in response.headers}
    return StreamingResponse(body(), status_code=response.status_code, media_type="video/mp4", headers=response_headers)
