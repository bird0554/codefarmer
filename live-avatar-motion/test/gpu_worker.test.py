import io
import json
import os
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image
from starlette.datastructures import UploadFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "model-service" / "gpu"))
import humanoid
import service


def make_glb():
    names = [
        "hips", "spine", "head", "leftUpperArm", "leftLowerArm", "leftHand",
        "rightUpperArm", "rightLowerArm", "rightHand", "leftUpperLeg",
        "leftLowerLeg", "leftFoot", "rightUpperLeg", "rightLowerLeg", "rightFoot",
    ]
    children = {
        0: [1, 9, 12], 1: [2, 3, 6], 3: [4], 4: [5], 6: [7], 7: [8],
        9: [10], 10: [11], 12: [13], 13: [14],
    }
    nodes = [{"name": name, "children": children.get(index, [])} for index, name in enumerate(names)]
    nodes.append({"name": "skin", "mesh": 0, "skin": 0})
    document = {
        "asset": {"version": "2.0"},
        "nodes": nodes,
        "meshes": [{"primitives": [{"attributes": {"JOINTS_0": 0, "WEIGHTS_0": 1}}]}],
        "skins": [{"joints": list(range(len(names)))}],
    }
    chunk = json.dumps(document, separators=(",", ":")).encode()
    chunk += b" " * (-len(chunk) % 4)
    return struct.pack("<4sIII4s", b"glTF", 2, 20 + len(chunk), len(chunk), b"JSON") + chunk


class HumanoidValidationTests(unittest.TestCase):
    def test_accepts_a_skinned_bilateral_humanoid(self):
        with tempfile.TemporaryDirectory() as directory:
            sample = Path(directory) / "humanoid.glb"
            sample.write_bytes(make_glb())
            humanoid.validate_humanoid(sample)

    def test_rejects_static_and_malformed_models(self):
        with tempfile.TemporaryDirectory() as directory:
            sample = Path(directory) / "static.glb"
            sample.write_bytes(make_glb().replace(b'"skin":0', b'"skin":1'))
            with self.assertRaises(humanoid.InvalidHumanoid):
                humanoid.validate_humanoid(sample)
            sample.write_bytes(b"not a glb")
            with self.assertRaises(humanoid.InvalidHumanoid):
                humanoid.validate_humanoid(sample)


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.tripo = self.root / "tripo"
        self.tokenrig = self.root / "tokenrig"
        self.tripo.mkdir()
        (self.tripo / "run.py").touch()
        (self.tokenrig / "src" / "server").mkdir(parents=True)
        (self.tokenrig / "demo.py").touch()
        (self.tokenrig / "src" / "server" / "bpy_server.py").write_text(
            "BPY_PORT = 8765\nhost='127.0.0.1', port=BPY_PORT", encoding="utf-8"
        )
        self.sample = self.root / "sample.glb"
        self.sample.write_bytes(make_glb())
        self.environment = patch.dict(os.environ, {
            "TRIPOSR_DIR": str(self.tripo),
            "TOKENRIG_DIR": str(self.tokenrig),
            "AVATAR_RIG_VALIDATION_GLB": str(self.sample),
        })
        self.environment.start()
        service.jobs.clear()

    def tearDown(self):
        for job in service.jobs.values():
            service.shutil.rmtree(job["workspace"], ignore_errors=True)
        self.environment.stop()
        service.jobs.clear()
        self.temporary.cleanup()

    def test_readiness_requires_a_valid_rig_and_free_gpu(self):
        with patch.object(service, "available_gpu", return_value="GPU-test"), \
                patch.object(service, "bpy_server_is_local_and_ready", return_value=True):
            self.assertEqual(service.health(), {"ready": True})
        with patch.object(service, "available_gpu", side_effect=service.GpuUnavailable("busy")), \
                patch.object(service, "bpy_server_is_local_and_ready", return_value=True):
            self.assertEqual(service.health(), {"ready": False})
        self.sample.write_bytes(b"invalid")
        with patch.object(service, "bpy_server_is_local_and_ready", return_value=True):
            self.assertIsNone(service.model_setup())

    def test_bpy_probe_rejects_missing_ports_and_non_loopback_binds(self):
        server = self.tokenrig / "src" / "server" / "bpy_server.py"
        server.write_text("BPY_PORT = 8765\nhost='0.0.0.0', port=BPY_PORT", encoding="utf-8")
        self.assertFalse(service.bpy_server_is_local_and_ready(server))
        server.write_text("BPY_PORT = 8765\nhost='127.0.0.1', port=BPY_PORT", encoding="utf-8")
        self.assertFalse(service.bpy_server_is_local_and_ready(server))

    def test_upload_requires_a_configured_worker(self):
        self.tokenrig.joinpath("src/server/bpy_server.py").write_text("host='0.0.0.0'", encoding="utf-8")
        with self.assertRaises(service.HTTPException) as failure:
            service.submit(UploadFile(file=io.BytesIO(b"image"), filename="photo.png"))
        self.assertEqual(failure.exception.status_code, 503)

    def test_upload_normalizes_photo_and_enqueues_without_running_gpu(self):
        photo = io.BytesIO()
        Image.new("RGB", (32, 48), "white").save(photo, format="PNG")
        photo.seek(0)
        with patch.object(service, "available_gpu", return_value="GPU-test"), \
                patch.object(service, "bpy_server_is_local_and_ready", return_value=True), \
                patch.object(service.executor, "submit") as submit_job:
            result = service.submit(UploadFile(file=photo, filename="photo.png"))
        self.assertEqual(result["status"], "queued")
        submit_job.assert_called_once()
        job = service.jobs[result["id"]]
        self.assertEqual(job["status"], "queued")
        self.assertGreater((job["workspace"] / "input.png").stat().st_size, 0)

    def test_gpu_gate_rejects_insufficient_memory_without_fallback(self):
        result = type("Result", (), {"stdout": "GPU-test, 13000\n"})()
        with patch.object(service.subprocess, "run", return_value=result):
            with self.assertRaises(service.GpuUnavailable):
                service.available_gpu()


if __name__ == "__main__":
    unittest.main()
