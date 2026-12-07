import json
import re
import struct


MAX_MODEL = 100 * 1024 * 1024

# Names supported by the browser's full-body pose retargeting.
BONE_ALIASES = {
    "hips": ("pelvis", "hip"),
    "spine": ("spine01", "spine1", "lowerback", "abdomen"),
    "head": (),
    "leftUpperArm": ("leftarm", "upperarml", "arml", "lupperarm", "larm"),
    "rightUpperArm": ("rightarm", "upperarmr", "armr", "rupperarm", "rarm"),
    "leftLowerArm": ("leftforearm", "forearml", "lowerarml", "lforearm", "llowerarm"),
    "rightLowerArm": ("rightforearm", "forearmr", "lowerarmr", "rforearm", "rlowerarm"),
    "leftHand": ("handl", "lhand", "leftwrist", "wristl", "lwrist"),
    "rightHand": ("handr", "rhand", "rightwrist", "wristr", "rwrist"),
    "leftUpperLeg": ("leftupleg", "leftthigh", "thighl", "upperlegl", "lthigh"),
    "rightUpperLeg": ("rightupleg", "rightthigh", "thighr", "upperlegr", "rthigh"),
    "leftLowerLeg": ("leftleg", "leftcalf", "leftshin", "calfl", "shinl", "lowerlegl", "lcalf"),
    "rightLowerLeg": ("rightleg", "rightcalf", "rightshin", "calfr", "shinr", "lowerlegr", "rcalf"),
    "leftFoot": ("footl", "lfoot", "leftankle", "anklel"),
    "rightFoot": ("footr", "rfoot", "rightankle", "ankler"),
}
CHAINS = (
    ("hips", "spine", "head"),
    ("spine", "leftUpperArm", "leftLowerArm", "leftHand"),
    ("spine", "rightUpperArm", "rightLowerArm", "rightHand"),
    ("hips", "leftUpperLeg", "leftLowerLeg", "leftFoot"),
    ("hips", "rightUpperLeg", "rightLowerLeg", "rightFoot"),
)


class InvalidHumanoid(ValueError):
    pass


def normalize_name(name):
    return re.sub(r"^(mixamorig\d*|armature)", "", re.sub(r"[^a-z0-9]", "", name.lower()))


def glb_document(path):
    size = path.stat().st_size
    if size < 24 or size > MAX_MODEL:
        raise InvalidHumanoid("GLB length is out of bounds")
    with path.open("rb") as model:
        header = model.read(20)
        magic, version, total_size, json_size, chunk_type = struct.unpack("<4sII I4s", header)
        if (magic, version, total_size, chunk_type) != (b"glTF", 2, size, b"JSON"):
            raise InvalidHumanoid("Invalid GLB 2.0 header")
        if not 0 < json_size <= size - 20:
            raise InvalidHumanoid("Invalid GLB JSON length")
        return json.loads(model.read(json_size))


def has_humanoid_skin(document):
    nodes = document.get("nodes", [])
    meshes = document.get("meshes", [])
    skins = document.get("skins", [])
    parents = {child: index for index, node in enumerate(nodes) for child in node.get("children", [])}
    extensions = document.get("extensions", {})
    vrm = extensions.get("VRMC_vrm", {}).get("humanoid", {}).get("humanBones", {})
    vrm_legacy = extensions.get("VRM", {}).get("humanoid", {}).get("humanBones", [])
    mapped = {bone["bone"]: bone["node"] for bone in vrm_legacy}
    mapped.update({name: bone["node"] for name, bone in vrm.items()})

    def is_descendant(descendant, ancestor):
        seen = set()
        parent = parents.get(descendant)
        while parent is not None and parent not in seen:
            if parent == ancestor:
                return True
            seen.add(parent)
            parent = parents.get(parent)
        return False

    for node in nodes:
        if "skin" not in node or "mesh" not in node:
            continue
        primitives = meshes[node["mesh"]]["primitives"]
        if not any({"JOINTS_0", "WEIGHTS_0"} <= primitive["attributes"].keys() for primitive in primitives):
            continue
        joints = set(skins[node["skin"]]["joints"])
        by_name = {normalize_name(nodes[index].get("name", "")): index for index in joints}
        rig = {}
        for name, aliases in BONE_ALIASES.items():
            if mapped.get(name) in joints:
                rig[name] = mapped[name]
                continue
            index = next((by_name[alias] for alias in (name.lower(), *aliases) if alias in by_name), None)
            if index is not None:
                rig[name] = index
        if len(set(rig.values())) != len(BONE_ALIASES):
            continue
        if all(is_descendant(rig[child], rig[parent]) for chain in CHAINS for parent, child in zip(chain, chain[1:])):
            return True
    return False


def validate_humanoid(path):
    try:
        if has_humanoid_skin(glb_document(path)):
            return
    except (OSError, ValueError, TypeError, AttributeError, KeyError, IndexError, struct.error) as error:
        raise InvalidHumanoid("Unreadable or invalid GLB") from error
    raise InvalidHumanoid("GLB does not have a recognizable full-body humanoid skin")
