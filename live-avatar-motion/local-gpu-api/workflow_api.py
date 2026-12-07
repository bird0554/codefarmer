from __future__ import annotations

from typing import Any


WIDGET_TYPES = {"BOOLEAN", "COMBO", "FLOAT", "INT", "STRING"}
FRONTEND_ONLY_TYPES = {"GetNode", "MarkdownNote", "Note", "Reroute", "SetNode"}
CURRENT_WAN_VIDEO_SAMPLER_WIDGETS = [
    "steps",
    "cfg",
    "shift",
    "seed",
    "force_offload",
    "scheduler",
    "riflex_freq_index",
    "batched_cfg",
    "denoise_strength",
    "rope_function",
    "start_step",
    "end_step",
    "add_noise_to_samples",
]
LEGACY_WAN_VIDEO_SAMPLER_WIDGETS = [
    "steps",
    "cfg",
    "shift",
    "seed",
    "seed_behavior",
    "force_offload",
    "scheduler",
    "riflex_freq_index",
    "batched_cfg",
    "denoise_strength",
    "rope_function",
    "start_step",
    "end_step",
    "add_noise_to_samples",
]


class WorkflowError(ValueError):
    pass


FRAME_ALIGNMENT_NODES = frozenset({"ImageFromBatch", "RepeatImageBatch", "ImageBatch", "GetImageSize"})


def align_wan_input_frames(prompt: dict[str, dict[str, Any]], video_node_id: str) -> None:
    """Give Wan enough frames to round down to 4n+1 without dropping source motion."""
    first_id = max(map(int, prompt)) + 1
    last_frame, repeated, padded, size = (str(first_id + offset) for offset in range(4))
    source_frames = [video_node_id, 0]

    for node in prompt.values():
        inputs = node["inputs"]
        for name, value in inputs.items():
            if value == source_frames:
                inputs[name] = [padded, 0]
        if node["class_type"] == "WanVideoAnimateEmbeds":
            inputs["num_frames"] = [size, 2]

    prompt[last_frame] = {
        "class_type": "ImageFromBatch",
        "inputs": {"image": source_frames, "batch_index": -1, "length": 1},
    }
    prompt[repeated] = {
        "class_type": "RepeatImageBatch",
        "inputs": {"image": [last_frame, 0], "amount": 3},
    }
    prompt[padded] = {
        "class_type": "ImageBatch",
        "inputs": {"image1": source_frames, "image2": [repeated, 0]},
    }
    prompt[size] = {"class_type": "GetImageSize", "inputs": {"image": [padded, 0]}}


def _widget_values(node: dict[str, Any]) -> list[Any]:
    values = node.get("widgets_values")
    return values if isinstance(values, list) else []


def _widget_definitions(schema: dict[str, Any]) -> list[tuple[str, Any]]:
    result = []
    for section in ("required", "optional"):
        for name, definition in schema.get("input", {}).get(section, {}).items():
            if not isinstance(definition, list) or not definition:
                continue
            kind = definition[0]
            if (isinstance(kind, str) and kind in WIDGET_TYPES) or isinstance(kind, list):
                result.append((name, definition))
    return result


def _default_value(definition: Any) -> Any:
    if not isinstance(definition, list) or len(definition) < 2:
        return None
    kind, options = definition[0], definition[1]
    if isinstance(options, dict) and "default" in options:
        return options["default"]
    if isinstance(kind, list) and kind:
        return kind[0]
    if isinstance(options, dict) and options.get("options"):
        return options["options"][0]
    return None


def _widget_value(value: Any, definition: Any) -> Any:
    if isinstance(value, str) and isinstance(definition, list) and definition:
        options = definition[0]
        if isinstance(options, list):
            normalized = value.replace("\\", "/")
            if normalized in options:
                return normalized
        if value == "" and isinstance(options, str) and options in {"FLOAT", "INT"}:
            default = _default_value(definition)
            if default is not None:
                return default
    return value


def _widget_names(node_type: Any, values: list[Any], definitions: list[tuple[str, Any]]) -> list[str]:
    if node_type == "WanVideoSampler":
        # Older ComfyUI saved a seed_behavior control that current nodes no longer expose.
        if len(values) == len(LEGACY_WAN_VIDEO_SAMPLER_WIDGETS):
            return LEGACY_WAN_VIDEO_SAMPLER_WIDGETS
        return CURRENT_WAN_VIDEO_SAMPLER_WIDGETS
    return [name for name, _ in definitions]


def workflow_to_api(workflow: dict[str, Any], object_info: dict[str, Any]) -> dict[str, dict[str, Any]]:
    nodes = {str(node["id"]): node for node in workflow.get("nodes", [])}
    links = {str(link[0]): link for link in workflow.get("links", [])}
    aliases: dict[str, str] = {}

    for node in nodes.values():
        if node.get("type") != "SetNode":
            continue
        values = _widget_values(node)
        input_link = next((item.get("link") for item in node.get("inputs", []) if item.get("link")), None)
        if values and isinstance(values[0], str) and input_link is not None:
            aliases[values[0]] = str(input_link)

    def resolve_link(link_id: str, seen: set[str] | None = None) -> tuple[str, int]:
        seen = set() if seen is None else seen
        if link_id in seen:
            raise WorkflowError("Workflow contains a cyclic reroute or variable reference.")
        seen.add(link_id)
        link = links.get(link_id)
        if link is None:
            raise WorkflowError(f"Workflow link {link_id} is missing.")
        source_id, source_slot = str(link[1]), int(link[2])
        source = nodes.get(source_id)
        if source is None:
            raise WorkflowError(f"Workflow node {source_id} is missing.")
        source_type = source.get("type")
        if source_type in {"GetNode", "SetNode"}:
            values = _widget_values(source)
            name = values[0] if values else None
            target_link = aliases.get(name) if isinstance(name, str) else None
            if target_link is None:
                raise WorkflowError(f"Workflow variable {name!r} has no value.")
            return resolve_link(target_link, seen)
        if source_type == "Reroute":
            input_link = next((item.get("link") for item in source.get("inputs", []) if item.get("link")), None)
            if input_link is None:
                raise WorkflowError("Workflow contains an unconnected reroute.")
            return resolve_link(str(input_link), seen)
        return source_id, source_slot

    output_ids = []
    for node_id, node in nodes.items():
        values = node.get("widgets_values", {})
        prefix = values.get("filename_prefix") if isinstance(values, dict) else None
        if node.get("type") == "VHS_VideoCombine" and prefix == "Wanimate":
            output_ids.append(node_id)
    if len(output_ids) != 1:
        raise WorkflowError("Workflow must have exactly one Wan Animate video output.")

    needed: set[str] = set()

    def include_upstream(node_id: str) -> None:
        if node_id in needed:
            return
        node = nodes.get(node_id)
        if node is None:
            raise WorkflowError(f"Workflow node {node_id} is missing.")
        needed.add(node_id)
        for item in node.get("inputs", []):
            link_id = item.get("link")
            if link_id is not None:
                source_id, _ = resolve_link(str(link_id))
                include_upstream(source_id)

    include_upstream(output_ids[0])

    prompt: dict[str, dict[str, Any]] = {}
    for node_id in needed:
        node = nodes[node_id]
        node_type = node.get("type")
        if node_type in FRONTEND_ONLY_TYPES:
            continue
        schema = object_info.get(node_type)
        if schema is None:
            raise WorkflowError(f"ComfyUI node {node_type} is not installed.")

        node_inputs: dict[str, Any] = {}
        definitions = _widget_definitions(schema)
        widget_values = node.get("widgets_values")
        if isinstance(widget_values, dict):
            for name, definition in definitions:
                if name in widget_values:
                    node_inputs[name] = _widget_value(widget_values[name], definition)
                else:
                    default = _default_value(definition)
                    if default is not None:
                        node_inputs[name] = default
        else:
            values = _widget_values(node)
            widget_names = _widget_names(node_type, values, definitions)
            definition_by_name = dict(definitions)
            for name, value in zip(widget_names, values):
                definition = definition_by_name.get(name)
                if definition is not None:
                    node_inputs[name] = _widget_value(value, definition)
            for name, definition in definitions:
                default = _default_value(definition)
                if name not in node_inputs and default is not None:
                    node_inputs[name] = default

        for item in node.get("inputs", []):
            link_id = item.get("link")
            name = item.get("name")
            if link_id is None or not name:
                continue
            source_id, source_slot = resolve_link(str(link_id))
            node_inputs[name] = [source_id, source_slot]

        prompt[node_id] = {"class_type": node_type, "inputs": node_inputs}

    return prompt
