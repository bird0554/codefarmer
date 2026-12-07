import logging
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path
from threading import Lock
from uuid import uuid4

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from PIL import Image, ImageOps, UnidentifiedImageError

from humanoid import InvalidHumanoid, validate_humanoid


MAX_IMAGE = 10 * 1024 * 1024
MAX_PIXELS = 24_000_000
MIN_GPU_FREE_MIB = 14 * 1024
JOB_TTL = 12 * 3600
QUEUE_SIZE = 4
MAX_RECORDS = 24
API = "/api/3d"
app = FastAPI()
logger = logging.getLogger("uvicorn.error")
executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="avatar-gpu")
lock = Lock()
jobs = {}


class GpuUnavailable(RuntimeError):
    pass


@lru_cache(maxsize=4)
def validated_sample(path, size, modified):
    validate_humanoid(path)


def bpy_server_is_local_and_ready(path):
    try:
        source = path.read_text(encoding="utf-8")
        match = re.search(r"^\s*BPY_PORT\s*=\s*(\d+)\s*$", source, re.MULTILINE)
        if "host='127.0.0.1', port=BPY_PORT" not in source or not match:
            return False
        port = int(match.group(1))
        if not 1 <= port <= 65535:
            return False
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except (OSError, ValueError):
        return False


def model_setup():
    model_paths = (os.environ.get("TRIPOSR_DIR"), os.environ.get("TOKENRIG_DIR"),
                   os.environ.get("AVATAR_RIG_VALIDATION_GLB"))
    if not all(model_paths):
        return None
    tripo, tokenrig, sample = (Path(path).expanduser().resolve() for path in model_paths)
    bpy_server = tokenrig / "src/server/bpy_server.py"
    try:
        if not (tripo / "run.py").is_file() or not (tokenrig / "demo.py").is_file():
            return None
        if not bpy_server_is_local_and_ready(bpy_server):
            return None
        sample_stat = sample.stat()
        validated_sample(sample, sample_stat.st_size, sample_stat.st_mtime_ns)
    except (OSError, InvalidHumanoid):
        return None
    return tripo, tokenrig


def available_gpu():
    try:
        result = subprocess.run(
            ["nvidia-smi", "--query-gpu=uuid,memory.free", "--format=csv,noheader,nounits",
             "--id=" + os.environ.get("AVATAR_GPU_DEVICE", "0")],
            capture_output=True, text=True, check=True, timeout=3,
        )
        gpu, free = map(str.strip, result.stdout.strip().split(","))
        if gpu.startswith("GPU-") and int(free) >= MIN_GPU_FREE_MIB:
            return gpu
    except (ValueError, OSError, subprocess.SubprocessError):
        pass
    raise GpuUnavailable("需要至少 14 GiB 空闲显存，请等 GPU 有足够余量后重试。")


def run_stage(python, script_dir, *args, gpu):
    environment = {**os.environ, "CUDA_VISIBLE_DEVICES": gpu}
    process_group = os.name == "posix"
    with subprocess.Popen(
        [python, *map(str, args)],
        cwd=script_dir,
        env=environment,
        start_new_session=process_group,
    ) as process:
        try:
            exit_code = process.wait(timeout=240)
        except subprocess.TimeoutExpired:
            if process_group:
                os.killpg(process.pid, signal.SIGKILL)
            else:
                process.kill()
            raise
        if exit_code:
            raise subprocess.CalledProcessError(exit_code, process.args)


def create_model(setup, workspace):
    tripo, tokenrig = setup
    gpu = available_gpu()
    mesh_dir = workspace / "mesh"
    model = workspace / "avatar.glb"
    run_stage(os.environ.get("TRIPOSR_PYTHON", sys.executable), tripo,
              "run.py", workspace / "input.png", "--device", "cuda:0",
              "--output-dir", mesh_dir, "--model-save-format", "glb", gpu=gpu)
    mesh = mesh_dir / "0" / "mesh.glb"
    if not mesh.is_file():
        raise RuntimeError("TripoSR did not create mesh.glb")
    if available_gpu() != gpu:
        raise GpuUnavailable("GPU 配置已变化，请重新提交任务。")
    run_stage(os.environ.get("TOKENRIG_PYTHON", sys.executable), tokenrig,
              "demo.py", "--input", mesh, "--output", model, "--use_transfer", gpu=gpu)
    validate_humanoid(model)
    return model


def process_job(job_id, setup, workspace):
    with lock:
        jobs[job_id]["status"] = "running"
    model = None
    failure = "角色生成或骨骼绑定失败，请查看模型服务日志。"
    try:
        model = create_model(setup, workspace)
    except GpuUnavailable as error:
        failure = str(error)
    except InvalidHumanoid as error:
        logger.warning("Generated avatar rejected: %s", error)
        failure = "生成结果缺少可驱动的全身人体骨骼，请尝试另一张照片或导入已绑定的 GLB。"
    except Exception:
        logger.exception("Avatar model generation failed")
    finally:
        try:
            (workspace / "input.png").unlink(missing_ok=True)
        except OSError:
            logger.exception("Avatar input cleanup failed")
        shutil.rmtree(workspace / "mesh", ignore_errors=True)
        with lock:
            job = jobs[job_id]
            if model:
                job.update(status="succeeded", model=model, finished=time.monotonic())
            else:
                shutil.rmtree(workspace, ignore_errors=True)
                job.update(
                    status="failed", error=failure,
                    finished=time.monotonic(),
                )


def prune_jobs():
    now = time.monotonic()
    for job_id, job in list(jobs.items()):
        if "finished" in job and now - job["finished"] > JOB_TTL:
            shutil.rmtree(job["workspace"], ignore_errors=True)
            del jobs[job_id]


def job_response(job_id, job):
    result = {"id": job_id, "status": job["status"]}
    if "error" in job:
        result["error"] = job["error"]
    return result


@app.exception_handler(HTTPException)
async def http_error(_request, error):
    return JSONResponse({"error": error.detail}, status_code=error.status_code)


@app.get(f"{API}/healthz")
def health():
    if model_setup() is None:
        return {"ready": False}
    try:
        available_gpu()
    except GpuUnavailable:
        return {"ready": False}
    return {"ready": True}


@app.post(f"{API}/jobs", status_code=202)
def submit(image: UploadFile = File(...)):
    setup = model_setup()
    if setup is None:
        raise HTTPException(503, "图生 3D 服务尚未配置或完成骨骼验证。")
    try:
        available_gpu()
    except GpuUnavailable as error:
        raise HTTPException(503, str(error)) from error
    if image.size is not None and image.size > MAX_IMAGE:
        raise HTTPException(413, "照片大小不能超过 10 MB。")

    with lock:
        prune_jobs()
        if len(jobs) >= MAX_RECORDS or sum(
            job["status"] in {"queued", "running", "uploading"} for job in jobs.values()
        ) >= QUEUE_SIZE:
            raise HTTPException(429, "生成任务已满，请稍后重试。")
        job_id = uuid4().hex
        workspace = Path(tempfile.mkdtemp(prefix="live-avatar-"))
        jobs[job_id] = {"status": "uploading", "workspace": workspace}
    try:
        with Image.open(image.file, formats=["PNG", "JPEG", "WEBP"]) as photo:
            if photo.width * photo.height > MAX_PIXELS:
                raise HTTPException(413, "照片分辨率过高。")
            normalized = ImageOps.exif_transpose(photo).convert("RGBA")
            normalized.thumbnail((1600, 1600))
            normalized.save(workspace / "input.png")
        with lock:
            jobs[job_id]["status"] = "queued"
        executor.submit(process_job, job_id, setup, workspace)
        return {"id": job_id, "status": "queued"}
    except Exception as error:
        with lock:
            jobs.pop(job_id, None)
        shutil.rmtree(workspace, ignore_errors=True)
        if isinstance(error, (UnidentifiedImageError, Image.DecompressionBombError, OSError)):
            raise HTTPException(415, "请上传有效的 JPG、PNG 或 WebP 照片。") from error
        raise


@app.get(f"{API}/jobs/{{job_id}}")
def status(job_id: str):
    with lock:
        prune_jobs()
        job = jobs.get(job_id)
        if job is None:
            raise HTTPException(404, "任务不存在或已过期。")
        return job_response(job_id, job)


@app.get(f"{API}/jobs/{{job_id}}/model")
def download(job_id: str):
    with lock:
        job = jobs.get(job_id)
        if job is None:
            raise HTTPException(404, "任务不存在或已过期。")
        if job["status"] != "succeeded":
            raise HTTPException(409, "GLB 模型尚未生成。")
        if time.monotonic() - job["finished"] > JOB_TTL:
            raise HTTPException(404, "任务不存在或已过期。")
        job["finished"] = time.monotonic()
        return FileResponse(job["model"], media_type="model/gltf-binary",
                            headers={"Cache-Control": "private, no-store"})
