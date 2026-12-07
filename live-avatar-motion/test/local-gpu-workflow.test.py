import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "local-gpu-api"))

from app import _model_dimensions, _motion_dimensions, _set_dimension_nodes
from workflow_api import align_wan_input_frames, workflow_to_api


class WorkflowApiTests(unittest.TestCase):
    def test_motion_input_dimensions_preserve_source_aspect_ratio(self):
        self.assertEqual(_motion_dimensions(1920, 1080), (960, 544))
        self.assertEqual(_motion_dimensions(460, 794), (464, 800))
        self.assertEqual(_motion_dimensions(640, 640), (640, 640))

    def test_model_dimensions_follow_orientation_and_remain_separate(self):
        self.assertEqual(_model_dimensions(1920, 1080), (1088, 816))
        self.assertEqual(_model_dimensions(460, 794), (816, 1088))

        workflow = {
            "nodes": [
                {"id": 1, "type": "INTConstant", "title": "Width"},
                {"id": 2, "type": "INTConstant", "title": "Height"},
            ]
        }
        prompt = {
            "1": {"class_type": "INTConstant", "inputs": {"value": 832}},
            "2": {"class_type": "INTConstant", "inputs": {"value": 480}},
            "3": {"class_type": "VHS_LoadVideo", "inputs": {"custom_width": 464, "custom_height": 800}},
        }
        object_info = {"INTConstant": {"input": {"required": {"value": ["INT", {"default": 0}]}}}}

        _set_dimension_nodes(workflow, prompt, object_info, 816, 1088)

        self.assertEqual(prompt["1"]["inputs"]["value"], 816)
        self.assertEqual(prompt["2"]["inputs"]["value"], 1088)
        self.assertEqual(prompt["3"]["inputs"], {"custom_width": 464, "custom_height": 800})

    def test_wan_padding_preserves_source_count_and_audio(self):
        prompt = {
            "1": {"class_type": "VHS_LoadVideo", "inputs": {}},
            "2": {"class_type": "DWPreprocessor", "inputs": {"image": ["1", 0]}},
            "3": {"class_type": "ImageCropByMaskAndResize", "inputs": {"image": ["1", 0], "mask": ["2", 1]}},
            "4": {"class_type": "WanVideoAnimateEmbeds", "inputs": {"num_frames": ["1", 1], "face_images": ["3", 0]}},
            "5": {"class_type": "VHS_VideoCombine", "inputs": {"audio": ["1", 2]}},
        }
        align_wan_input_frames(prompt, "1")

        self.assertEqual(prompt["6"]["inputs"], {"image": ["1", 0], "batch_index": -1, "length": 1})
        self.assertEqual(prompt["7"]["inputs"], {"image": ["6", 0], "amount": 3})
        self.assertEqual(prompt["8"]["inputs"], {"image1": ["1", 0], "image2": ["7", 0]})
        self.assertEqual(prompt["9"]["inputs"], {"image": ["8", 0]})
        self.assertEqual(prompt["2"]["inputs"]["image"], ["8", 0])
        self.assertEqual(prompt["3"]["inputs"]["image"], ["8", 0])
        self.assertEqual(prompt["4"]["inputs"]["num_frames"], ["9", 2])
        self.assertEqual(prompt["5"]["inputs"]["audio"], ["1", 2])

    def test_wan_animate_runs_face_tracking_and_photorealistic_sampling(self):
        workflow_path = Path(__file__).parents[1] / "local-gpu-api" / "wananimate-workflow.json"
        workflow = json.loads(workflow_path.read_text(encoding="utf-8"))
        object_info = {node["type"]: {} for node in workflow["nodes"]}
        object_info["DWPreprocessor"] = {"input": {"optional": {
            "detect_hand": [["enable", "disable"]],
            "detect_body": [["enable", "disable"]],
            "detect_face": [["enable", "disable"]],
        }}}
        object_info["WanVideoSampler"] = {"input": {"required": {
            "steps": ["INT"],
            "scheduler": [["unipc", "dpm++_sde"]],
        }}}
        prompt = workflow_to_api(workflow, object_info)
        inputs = {node["class_type"]: node["inputs"] for node in prompt.values()}

        self.assertEqual(inputs["DWPreprocessor"]["detect_face"], "enable")
        self.assertEqual(inputs["DWPreprocessor"]["detect_hand"], "enable")
        self.assertEqual(inputs["ImageCropByMaskAndResize"]["mask"], ["120", 0])
        self.assertEqual(inputs["FaceMaskFromPoseKeypoints"]["pose_kps"], ["73", 1])
        self.assertEqual(inputs["WanVideoSampler"]["steps"], 6)
        self.assertEqual(inputs["WanVideoSampler"]["scheduler"], "dpm++_sde")
        nodes = {node["type"]: node["widgets_values"] for node in workflow["nodes"] if "widgets_values" in node}
        self.assertEqual(nodes["WanVideoLoraSelectMulti"][0:4:2], [
            "WanVideo/WanAnimate_relight_lora_fp16.safetensors",
            "WanVideo/Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors",
        ])
        self.assertTrue(nodes["WanVideoTextEncodeCached"][2].startswith("Photorealistic live-action"))
        self.assertEqual(nodes["WanVideoAnimateEmbeds"][7], 1)

    def test_wan_animate_exports_decoded_frames_without_example_masks(self):
        workflow_path = Path(__file__).parents[1] / "local-gpu-api" / "wananimate-workflow.json"
        workflow = json.loads(workflow_path.read_text(encoding="utf-8"))
        object_info = {node["type"]: {} for node in workflow["nodes"]}
        prompt = workflow_to_api(workflow, object_info)
        output = next(node for node in prompt.values() if node["class_type"] == "VHS_VideoCombine")
        frames_id, frames_slot = output["inputs"]["images"]
        self.assertEqual(frames_slot, 0)
        self.assertEqual(prompt[frames_id]["class_type"], "WanVideoDecode")
        self.assertIn("audio", output["inputs"])
        embeds = next(node for node in prompt.values() if node["class_type"] == "WanVideoAnimateEmbeds")
        self.assertTrue({"ref_images", "pose_images", "face_images", "num_frames"} <= embeds["inputs"].keys())
        self.assertFalse({"bg_images", "mask"} & embeds["inputs"].keys())
        self.assertTrue(
            {"ImageConcatMulti", "PointsEditor", "Sam2Segmentation"}.isdisjoint(
                node["class_type"] for node in prompt.values()
            )
        )

    def test_wan_animate_workflow_disables_batched_cfg_for_face_adapter(self):
        workflow_path = Path(__file__).parents[1] / "local-gpu-api" / "wananimate-workflow.json"
        workflow = json.loads(workflow_path.read_text(encoding="utf-8"))
        sampler = next(node for node in workflow["nodes"] if node.get("type") == "WanVideoSampler")
        self.assertFalse(sampler["widgets_values"][8])

    def test_resolves_set_get_nodes_and_limits_prompt_to_output_ancestry(self):
        workflow = {
            "nodes": [
                {"id": 1, "type": "LoadImage", "inputs": [], "widgets_values": ["person.png", "image"]},
                {"id": 2, "type": "SetNode", "inputs": [{"name": "IMAGE", "link": 10}], "widgets_values": ["person"]},
                {"id": 3, "type": "GetNode", "inputs": [], "widgets_values": ["person"]},
                {"id": 4, "type": "Scale", "inputs": [{"name": "image", "link": 11}, {"name": "width", "link": None}], "widgets_values": [512]},
                {"id": 5, "type": "VHS_VideoCombine", "inputs": [{"name": "images", "link": 12}], "widgets_values": {"filename_prefix": "Wanimate", "save_output": False}},
                {"id": 6, "type": "LoadImage", "inputs": [], "widgets_values": ["unused.png", "image"]},
            ],
            "links": [
                [10, 1, 0, 2, 0, "IMAGE"],
                [11, 3, 0, 4, 0, "IMAGE"],
                [12, 4, 0, 5, 0, "IMAGE"],
            ],
        }
        object_info = {
            "LoadImage": {"input": {"required": {"image": ["STRING", {"image_upload": True}]}}},
            "Scale": {"input": {"required": {"image": ["IMAGE", {}], "width": ["INT", {"default": 512}]}}},
            "VHS_VideoCombine": {"input": {"required": {"images": ["IMAGE", {}], "filename_prefix": ["STRING", {"default": "video"}], "save_output": ["BOOLEAN", {"default": False}]}}},
        }

        prompt = workflow_to_api(workflow, object_info)

        self.assertNotIn("2", prompt)
        self.assertNotIn("3", prompt)
        self.assertNotIn("6", prompt)
        self.assertEqual(prompt["1"]["inputs"], {"image": "person.png"})
        self.assertEqual(prompt["4"]["inputs"]["image"], ["1", 0])
        self.assertEqual(prompt["4"]["inputs"]["width"], 512)
        self.assertEqual(prompt["5"]["inputs"]["images"], ["4", 0])

    def test_normalizes_legacy_wan_paths_and_sampler_widget_order(self):
        workflow = {
            "nodes": [
                {
                    "id": 1,
                    "type": "WanVideoModelLoader",
                    "inputs": [{"name": "lora", "link": 12}],
                    "widgets_values": ["WanVideo\\model.safetensors", "fp16_fast", "disabled", "offload_device", "sdpa"],
                },
                {
                    "id": 2,
                    "type": "WanVideoSampler",
                    "inputs": [{"name": "model", "link": 10}],
                    "widgets_values": [6, 1, 5, 42, "fixed", True, "dpm++_sde", 0, 1, "", "comfy", 0, -1, False],
                },
                {
                    "id": 3,
                    "type": "VHS_VideoCombine",
                    "inputs": [{"name": "images", "link": 11}, {"name": "vae", "link": 13}],
                    "widgets_values": {"filename_prefix": "Wanimate"},
                },
                {
                    "id": 4,
                    "type": "WanVideoVAELoader",
                    "inputs": [],
                    "widgets_values": ["wanvideo\\Wan2_1_VAE_bf16.safetensors", "bf16"],
                },
                {
                    "id": 5,
                    "type": "WanVideoLoraSelectMulti",
                    "inputs": [],
                    "widgets_values": [
                        "WanVideo\\WanAnimate_relight_lora_fp16.safetensors", 1,
                        "WanVideo\\Lightx2v\\lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors", 1.2,
                        "none", 1, "none", 1, "none", 1, False, False,
                    ],
                },
            ],
            "links": [
                [10, 1, 0, 2, 0, "WANVIDEOMODEL"],
                [11, 2, 0, 3, 0, "IMAGE"],
                [12, 5, 0, 1, 0, "WANVIDLORA"],
                [13, 4, 0, 3, 1, "WANVAE"],
            ],
        }
        object_info = {
            "WanVideoModelLoader": {"input": {"required": {
                "model": [["WanVideo/model.safetensors"]],
                "base_precision": [["fp16_fast", "bf16"]],
                "quantization": [["disabled"]],
                "load_device": [["main_device", "offload_device"]],
            }, "optional": {
                "attention_mode": [["sdpa", "comfy"]],
                "lora": ["WANVIDLORA"],
            }}},
            "WanVideoVAELoader": {"input": {"required": {
                "model_name": [["wanvideo/Wan2_1_VAE_bf16.safetensors"]],
            }, "optional": {"precision": [["fp16", "bf16"]]}}},
            "WanVideoLoraSelectMulti": {"input": {"required": {
                "lora_0": [["none", "WanVideo/Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors", "WanVideo/WanAnimate_relight_lora_fp16.safetensors"], {"default": "none"}],
                "strength_0": ["FLOAT", {"default": 1}],
                "lora_1": [["none", "WanVideo/Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors", "WanVideo/WanAnimate_relight_lora_fp16.safetensors"], {"default": "none"}],
                "strength_1": ["FLOAT", {"default": 1}],
                "lora_2": [["none", "WanVideo/Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors", "WanVideo/WanAnimate_relight_lora_fp16.safetensors"], {"default": "none"}],
                "strength_2": ["FLOAT", {"default": 1}],
                "lora_3": [["none", "WanVideo/Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors", "WanVideo/WanAnimate_relight_lora_fp16.safetensors"], {"default": "none"}],
                "strength_3": ["FLOAT", {"default": 1}],
                "lora_4": [["none", "WanVideo/Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors", "WanVideo/WanAnimate_relight_lora_fp16.safetensors"], {"default": "none"}],
                "strength_4": ["FLOAT", {"default": 1}],
            }}},
            "WanVideoSampler": {"input": {"required": {
                "model": ["WANVIDEOMODEL"], "steps": ["INT", {"default": 30}],
                "cfg": ["FLOAT", {"default": 6}], "shift": ["FLOAT", {"default": 5}],
                "seed": ["INT", {"default": 0}], "force_offload": ["BOOLEAN", {"default": True}],
                "scheduler": [["unipc", "dpm++_sde"]], "riflex_freq_index": ["INT", {"default": 0}],
            }, "optional": {
                "denoise_strength": ["FLOAT", {"default": 1}], "batched_cfg": ["BOOLEAN", {"default": False}],
                "rope_function": [["default", "comfy"]], "start_step": ["INT", {"default": 0}],
                "end_step": ["INT", {"default": -1}], "add_noise_to_samples": ["BOOLEAN", {"default": False}],
            }}},
            "VHS_VideoCombine": {"input": {"required": {"images": ["IMAGE"], "filename_prefix": ["STRING", {"default": "video"}]}, "optional": {"vae": ["WANVAE"]}}},
        }

        prompt = workflow_to_api(workflow, object_info)

        self.assertEqual(prompt["1"]["inputs"]["model"], "WanVideo/model.safetensors")
        self.assertEqual(prompt["1"]["inputs"]["lora"], ["5", 0])
        self.assertEqual(prompt["4"]["inputs"]["model_name"], "wanvideo/Wan2_1_VAE_bf16.safetensors")
        self.assertEqual(prompt["5"]["inputs"]["lora_0"], "WanVideo/WanAnimate_relight_lora_fp16.safetensors")
        self.assertEqual(prompt["5"]["inputs"]["lora_1"], "WanVideo/Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors")
        sampler = prompt["2"]["inputs"]
        self.assertEqual(sampler["steps"], 6)
        self.assertEqual(sampler["force_offload"], True)
        self.assertEqual(sampler["scheduler"], "dpm++_sde")
        self.assertEqual(sampler["denoise_strength"], 1)
        self.assertEqual(sampler["rope_function"], "comfy")
        self.assertEqual(sampler["start_step"], 0)
        self.assertEqual(sampler["end_step"], -1)


if __name__ == "__main__":
    unittest.main()
