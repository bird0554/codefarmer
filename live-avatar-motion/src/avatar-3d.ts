import {
  Bone,
  Box3,
  BoxGeometry,
  DirectionalLight,
  Group,
  HemisphereLight,
  LoadingManager,
  Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  Quaternion,
  Scene,
  Skeleton,
  SkinnedMesh,
  Texture,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import type { VRM } from "@pixiv/three-vrm";
import type { FaceLandmarkerResult } from "@mediapipe/tasks-vision";

export type WorldLandmark = { x: number; y: number; z: number; visibility?: number };

const boneAliases = {
  hips: ["pelvis", "hip"],
  spine: ["spine01", "spine1", "lowerback", "abdomen"],
  chest: ["spine02", "spine2", "upperchest", "upperback", "thorax"],
  neck: ["neck01", "neck1"],
  head: [],
  leftUpperArm: ["leftarm", "upperarml", "arml", "lupperarm", "larm"],
  rightUpperArm: ["rightarm", "upperarmr", "armr", "rupperarm", "rarm"],
  leftLowerArm: ["leftforearm", "forearml", "lowerarml", "lforearm", "llowerarm"],
  rightLowerArm: ["rightforearm", "forearmr", "lowerarmr", "rforearm", "rlowerarm"],
  leftHand: ["handl", "lhand", "leftwrist", "wristl", "lwrist"],
  rightHand: ["handr", "rhand", "rightwrist", "wristr", "rwrist"],
  leftUpperLeg: ["leftupleg", "leftthigh", "thighl", "upperlegl", "lthigh"],
  rightUpperLeg: ["rightupleg", "rightthigh", "thighr", "upperlegr", "rthigh"],
  leftLowerLeg: ["leftleg", "leftcalf", "leftshin", "calfl", "shinl", "lowerlegl", "lcalf"],
  rightLowerLeg: ["rightleg", "rightcalf", "rightshin", "calfr", "shinr", "lowerlegr", "rcalf"],
  leftFoot: ["footl", "lfoot", "leftankle", "anklel"],
  rightFoot: ["footr", "rfoot", "rightankle", "ankler"],
  leftToes: ["lefttoe", "lefttoebase", "toel", "toesl", "balll"],
  rightToes: ["righttoe", "righttoebase", "toer", "toesr", "ballr"],
} as const;

type BoneName = keyof typeof boneAliases;
type Rig = Partial<Record<BoneName, Bone>>;

type BoneAim = {
  bone: Bone;
  restRotation: Quaternion;
  restDirectionInParent: Vector3;
  start: number[];
  end: number[];
};

const aimDefinitions: [BoneName, BoneName[], number[], number[]][] = [
  ["spine", ["chest", "neck", "head"], [23, 24], [11, 12]],
  ["neck", ["head"], [11, 12], [7, 8]],
  ["leftUpperArm", ["leftLowerArm"], [11], [13]],
  ["rightUpperArm", ["rightLowerArm"], [12], [14]],
  ["leftLowerArm", ["leftHand"], [13], [15]],
  ["rightLowerArm", ["rightHand"], [14], [16]],
  ["leftUpperLeg", ["leftLowerLeg"], [23], [25]],
  ["rightUpperLeg", ["rightLowerLeg"], [24], [26]],
  ["leftLowerLeg", ["leftFoot"], [25], [27]],
  ["rightLowerLeg", ["rightFoot"], [26], [28]],
  ["leftFoot", ["leftToes"], [29], [31]],
  ["rightFoot", ["rightToes"], [30], [32]],
];

const mirrorIndex = [
  0, 4, 5, 6, 1, 2, 3, 8, 7, 10, 9, 12, 11, 14, 13, 16, 15,
  18, 17, 20, 19, 22, 21, 24, 23, 26, 25, 28, 27, 30, 29, 32, 31,
];

const up = new Vector3(0, 1, 0);
const previewFlip = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI);
const minimumVisibility = 0.45;
const motionResponse = 14;
const faceResponse = 11;
const broadcastAspect = 720 / 480;

function responseAlpha(response: number, deltaSeconds: number) {
  const delta = Math.max(0, Math.min(deltaSeconds, 0.1));
  return 1 - Math.exp(-response * delta);
}

function normalizeBoneName(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^(mixamorig\d*|armature)/, "");
}

function collectRig(gltf: GLTF) {
  const bones = new Set<Bone>();
  gltf.scene.traverse((node) => {
    if (node instanceof SkinnedMesh) {
      node.frustumCulled = false;
      node.skeleton.bones.forEach((bone) => bones.add(bone));
    }
  });
  const byName = new Map(Array.from(bones, (bone) => [normalizeBoneName(bone.name), bone]));
  const byNode = new Map<number, Bone>();
  for (const bone of bones) {
    const nodeIndex = gltf.parser.associations.get(bone)?.nodes;
    if (nodeIndex !== undefined) byNode.set(nodeIndex, bone);
  }

  const vrm = gltf.parser.json.extensions?.VRMC_vrm?.humanoid?.humanBones as
    Record<string, { node: number }> | undefined;
  const legacyVrm = gltf.parser.json.extensions?.VRM?.humanoid?.humanBones as
    Array<{ bone: string; node: number }> | undefined;
  const legacyByName = new Map(legacyVrm?.map(({ bone, node }) => [bone, node]));
  const rig: Rig = {};

  for (const name of Object.keys(boneAliases) as BoneName[]) {
    const nodeIndex = vrm?.[name]?.node ?? legacyByName.get(name);
    const named = [name.toLowerCase(), ...boneAliases[name]]
      .map((candidate) => byName.get(candidate))
      .find((bone) => bone !== undefined);
    rig[name] = (nodeIndex === undefined ? undefined : byNode.get(nodeIndex)) ?? named;
  }
  return rig;
}

function isDescendant(node: Object3D, parent: Object3D) {
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor === parent) return true;
  }
  return false;
}

function captureAims(rig: Rig) {
  const aims: BoneAim[] = [];
  for (const [name, tips, start, end] of aimDefinitions) {
    const bone = rig[name];
    if (!bone?.parent) continue;
    const tip = tips
      .map((candidate) => rig[candidate])
      .find((candidate) => candidate && isDescendant(candidate, bone));
    if (!tip) continue;

    const restDirectionInParent = tip.getWorldPosition(new Vector3())
      .sub(bone.getWorldPosition(new Vector3()))
      .applyQuaternion(bone.parent.getWorldQuaternion(new Quaternion()).invert());
    if (restDirectionInParent.lengthSq() < 1e-8) continue;
    aims.push({
      bone,
      restRotation: bone.quaternion.clone(),
      restDirectionInParent: restDirectionInParent.normalize(),
      start,
      end,
    });
  }
  return aims;
}

function modelFrontYaw(rig: Rig) {
  const left = rig.leftUpperLeg ?? rig.leftUpperArm;
  const right = rig.rightUpperLeg ?? rig.rightUpperArm;
  if (!left || !right) return 0;
  const across = left.getWorldPosition(new Vector3()).sub(right.getWorldPosition(new Vector3()));
  return Math.atan2(-across.z, across.x);
}

function disposeModel(root: Object3D) {
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const skeletons = new Set<Skeleton>();
  root.traverse((node) => {
    if (node instanceof SkinnedMesh) skeletons.add(node.skeleton);
    if (!(node instanceof Mesh)) return;
    node.geometry.dispose();
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      materials.add(material);
      for (const value of Object.values(material)) {
        if (value instanceof Texture) textures.add(value);
      }
    }
  });
  const bitmaps = new Set<ImageBitmap>();
  for (const texture of textures) {
    if (typeof ImageBitmap !== "undefined" && texture.image instanceof ImageBitmap) {
      bitmaps.add(texture.image);
    }
    texture.dispose();
  }
  bitmaps.forEach((bitmap) => bitmap.close());
  materials.forEach((material) => material.dispose());
  skeletons.forEach((skeleton) => skeleton.dispose());
}

export class Avatar3DRenderer {
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(33, 1, 0.05, 80);
  private readonly broadcastCamera = new OrthographicCamera(-1.8, 1.8, 1.2, -1.2, 0.05, 80);
  private readonly points = Array.from({ length: 33 }, () => new Vector3());
  private readonly visible = Array<boolean>(33).fill(false);
  private readonly start = new Vector3();
  private readonly end = new Vector3();
  private readonly across = new Vector3();
  private readonly shoulders = new Vector3();
  private readonly lastVertical = new Vector3(0, 1, 0);
  private readonly vertical = new Vector3();
  private readonly forward = new Vector3();
  private readonly basis = new Matrix4();
  private readonly parentInverse = new Quaternion();
  private readonly rotation = new Quaternion();
  private readonly rootRotation = new Quaternion();
  private readonly facingRotation = new Quaternion();
  private readonly faceMatrix = new Matrix4();
  private readonly faceRotation = new Quaternion();
  private readonly headRest = new Quaternion();
  private readonly headForward = new Quaternion();
  private readonly broadcastHip = new Vector3();
  private readonly phone = new Mesh(
    new BoxGeometry(0.073, 0.148, 0.010),
    new MeshStandardMaterial({ color: 0x202329, roughness: 0.48 }),
  );
  private readonly broadcastTarget = new WebGLRenderTarget(720, 480);
  private readonly broadcastPixels = new Uint8Array(720 * 480 * 4);
  private renderer: WebGLRenderer | null = null;
  private controls: OrbitControls | null = null;
  private observer: ResizeObserver | null = null;
  private container: HTMLElement | null = null;
  private model: Group | null = null;
  private canFlipPreview = false;
  private previewFlipped = false;
  private modelWidth = 1.8;
  private modelHeight = 1.8;
  private modelDepth = 0;
  private hips: Bone | null = null;
  private hipsRestRotation = new Quaternion();
  private hipsRestWorldRotation = new Quaternion();
  private aims: BoneAim[] = [];
  private alignmentYaw = 0;
  private loadVersion = 0;
  private broadcastFrame: HTMLCanvasElement | null = null;
  private broadcastHeight = 2.4;
  private broadcastAnchor = { x: 0.5, y: 0.5 };
  private broadcastTorsoHeight = 0;
  private vrm: VRM | null = null;
  private head: Bone | null = null;
  private hands: Partial<Record<"left" | "right", Bone>> = {};

  setBroadcastFrame(frame: HTMLCanvasElement | null) {
    this.broadcastFrame = frame;
    this.broadcastHeight = 2.4;
    this.broadcastAnchor = { x: 0.5, y: 0.5 };
    if (frame) this.draw();
  }

  setBroadcastPose(hip: { x: number; y: number }, shoulder: { x: number; y: number }) {
    if (!this.broadcastFrame || !this.hips || !this.broadcastTorsoHeight) return;
    const torso = Math.hypot(hip.x - shoulder.x, hip.y - shoulder.y);
    if (!Number.isFinite(torso) || torso < 0.07) return;
    const height = Math.min(8, Math.max(0.9, this.broadcastTorsoHeight / torso));
    this.broadcastHeight += (height - this.broadcastHeight) * 0.35;
    this.broadcastAnchor.x += (hip.x - this.broadcastAnchor.x) * 0.4;
    this.broadcastAnchor.y += (hip.y - this.broadcastAnchor.y) * 0.4;
  }

  init(container: HTMLElement) {
    if (this.renderer) return;
    const renderer = new WebGLRenderer({ alpha: true, antialias: true });
    this.renderer = renderer;
    this.container = container;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.domElement.style.display = "block";
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.setAttribute("aria-label", "可旋转查看的 3D 数字人");
    container.appendChild(renderer.domElement);

    const fill = new HemisphereLight(0xf4f7ff, 0x79727a, 1.9);
    const key = new DirectionalLight(0xfff0dd, 1.9);
    key.position.set(3, 4, 5);
    const back = new DirectionalLight(0xa5c5ff, 0.8);
    back.position.set(-2, 2, -4);
    this.scene.add(fill, key, back);

    this.camera.position.set(0, 0.12, 4);
    this.controls = new OrbitControls(this.camera, renderer.domElement);
    this.controls.enablePan = false;
    this.controls.minDistance = 1.3;
    this.controls.maxDistance = 12;
    this.controls.minPolarAngle = Math.PI * 0.15;
    this.controls.maxPolarAngle = Math.PI * 0.85;
    this.controls.addEventListener("change", this.draw);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(container);
    this.resize();
  }

  async loadModel(url: string, requireRig = false, flipPreview = false) {
    if (!this.renderer) throw new Error("3D 预览尚未初始化。");
    const loadVersion = ++this.loadVersion;
    const resources = new LoadingManager();
    resources.setURLModifier((resource) => {
      if (resource === url || resource.startsWith("blob:") || resource.startsWith("data:")) {
        return resource;
      }
      throw new Error("模型引用了外部资源，请导出内嵌纹理的 GLB 或 VRM。");
    });
    const [{ VRMLoaderPlugin }, { MeshoptDecoder }] = await Promise.all([
      import("@pixiv/three-vrm"),
      import("three/addons/libs/meshopt_decoder.module.js"),
    ]);
    const gltf = await new GLTFLoader(resources)
      .setMeshoptDecoder(MeshoptDecoder)
      .register((parser) => new VRMLoaderPlugin(parser, { autoUpdateHumanBones: false }))
      .loadAsync(url);
    const model = new Group();
    model.add(gltf.scene);
    if (loadVersion !== this.loadVersion) {
      disposeModel(model);
      throw new DOMException("模型加载已取消。", "AbortError");
    }

    try {
      const rig = collectRig(gltf);
      model.updateMatrixWorld(true);
      model.rotation.y = -modelFrontYaw(rig);
      model.updateMatrixWorld(true);
      let bounds = new Box3().setFromObject(model);
      let size = bounds.getSize(new Vector3());
      let hasSkin = false;
      const reconstructedMeshes: Mesh[] = [];
      model.traverse((node) => {
        if (node instanceof SkinnedMesh) hasSkin = true;
        else if (node instanceof Mesh && node.geometry.index && node.geometry.hasAttribute("color")
          && !node.geometry.hasAttribute("normal")) reconstructedMeshes.push(node);
      });
      const isStaticModel = !hasSkin;
      const isReconstruction = isStaticModel && reconstructedMeshes.length > 0;
      // Static exports do not carry a humanoid front axis. Use the longest dimension to fix Z-up exports,
      // then turn a clearly side-on portrait so its broad side faces the preview camera.
      const needsAxisCorrection = isStaticModel && size.z > size.y * 1.25 && size.z > size.x * 1.15;
      const flipped = !hasSkin && flipPreview;
      let orientationChanged = needsAxisCorrection;
      if (needsAxisCorrection) model.rotation.x = -Math.PI / 2;
      model.updateMatrixWorld(true);
      bounds = new Box3().setFromObject(model);
      size = bounds.getSize(new Vector3());
      if (isStaticModel && size.z > size.x * 1.7) {
        const before = model.quaternion.clone();
        const beforeSize = size.clone();
        model.quaternion.premultiply(new Quaternion().setFromAxisAngle(up, Math.PI / 2));
        model.updateMatrixWorld(true);
        const sideTurnSize = new Box3().setFromObject(model).getSize(new Vector3());
        if (sideTurnSize.x >= beforeSize.x) {
          size = sideTurnSize;
          orientationChanged = true;
        }
        else model.quaternion.copy(before);
      }
      if (flipped) {
        model.quaternion.premultiply(previewFlip);
        orientationChanged = true;
      }
      if (orientationChanged) {
        model.updateMatrixWorld(true);
        bounds = new Box3().setFromObject(model);
        size = bounds.getSize(new Vector3());
      }
      if (isReconstruction) {
        const materials = new Set<Material>();
        for (const mesh of reconstructedMeshes) {
          mesh.geometry.computeVertexNormals();
          for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) materials.add(material);
        }
        for (const material of materials) {
          if (material instanceof MeshStandardMaterial) {
            material.flatShading = false;
            // A material-less export inherits glTF's metallic default. Vertex colors already carry the photo's lighting.
            if (!gltf.parser.json.materials?.length) material.metalness = 0;
            material.needsUpdate = true;
          }
        }
      }
      if (!Number.isFinite(size.y) || size.y < 1e-5) throw new Error("无法读取模型尺寸。");
      const scale = 1.8 / size.y;
      model.scale.setScalar(scale);
      model.position.copy(bounds.getCenter(new Vector3())).multiplyScalar(-scale);
      model.updateMatrixWorld(true);
      const broadSize = Math.max(size.x, size.z);
      const qualityWarning = isStaticModel && broadSize / size.y < 0.14
        ? "模型横向比例异常，可能只重建出了局部肢体。请换清晰全身照并补齐四视角。"
        : undefined;
      const aims = captureAims(rig);
      const hasHumanoidLimbs = aims.some(({ start }) => start.length === 1);
      if (requireRig && !hasHumanoidLimbs) {
        throw new Error("直播分屏需要带人形骨骼的角色。关闭分屏后可载入静态模型。");
      }

      const alignmentYaw = this.alignmentYaw;
      this.removeModel();
      this.alignmentYaw = alignmentYaw;
      this.model = model;
      this.canFlipPreview = !hasSkin;
      this.previewFlipped = flipped;
      this.vrm = gltf.userData.vrm ?? null;
      this.hips = hasHumanoidLimbs ? rig.hips ?? null : null;
      this.hipsRestRotation = this.hips?.quaternion.clone() ?? new Quaternion();
      this.hipsRestWorldRotation = this.hips?.getWorldQuaternion(new Quaternion()) ?? new Quaternion();
      this.head = hasHumanoidLimbs ? rig.head ?? null : null;
      this.headRest.copy(this.head?.quaternion ?? new Quaternion());
      this.head?.getWorldQuaternion(this.headForward);
      this.hands = hasHumanoidLimbs ? { left: rig.leftHand, right: rig.rightHand } : {};
      this.broadcastTorsoHeight = 0;
      if (this.hips && rig.leftUpperArm && rig.rightUpperArm) {
        const shoulder = rig.leftUpperArm.getWorldPosition(this.start)
          .add(rig.rightUpperArm.getWorldPosition(this.end)).multiplyScalar(0.5);
        this.broadcastTorsoHeight = shoulder.distanceTo(this.hips.getWorldPosition(this.broadcastHip));
      }
      this.aims = hasHumanoidLimbs ? aims : [];
      this.modelWidth = size.x * scale;
      this.modelHeight = size.y * scale;
      this.modelDepth = size.z * scale;
      this.scene.add(model);
      this.resetPreviewView();
      return {
        drivenBones: this.aims.length + Number(Boolean(this.hips)),
        canFlipPreview: this.canFlipPreview,
        qualityWarning,
      };
    } catch (error) {
      if (this.model === model) this.removeModel();
      else disposeModel(model);
      throw error;
    }
  }

  updatePose(
    points: readonly WorldLandmark[],
    strength = 1,
    mirrored = false,
    pointsForVisibility?: readonly { visibility?: number }[],
    face?: FaceLandmarkerResult | null,
    phoneHand?: "left" | "right",
    deltaSeconds = 1 / 24,
  ) {
    if (!this.model) return false;
    this.readPoints(points, mirrored, pointsForVisibility);
    const weight = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 1;
    const motionAlpha = responseAlpha(motionResponse, deltaSeconds);
    const faceAlpha = responseAlpha(faceResponse, deltaSeconds);
    let tracked = false;
    if (this.hips?.parent && this.setTorsoBasis(true)) {
      this.hips.parent.getWorldQuaternion(this.parentInverse).invert();
      // Keep complete turns continuous at ±180°. The strength blends limb motion,
      // while the root follows the source directly so the whole body does not lag.
      this.facingRotation.setFromAxisAngle(up, Math.atan2(this.forward.x, this.forward.z));
      this.rootRotation.copy(this.facingRotation);
      this.rotation.copy(this.parentInverse)
        .multiply(this.rootRotation)
        .multiply(this.hipsRestWorldRotation);
      if (weight < 1) this.rotation.slerp(this.hipsRestRotation, 1 - weight);
      this.hips.quaternion.slerp(weight ? this.rotation : this.hipsRestRotation, motionAlpha);
      tracked = true;
    }

    for (const aim of this.aims) {
      if (!this.center(aim.start, this.start) || !this.center(aim.end, this.end)) continue;
      this.end.sub(this.start);
      if (this.end.lengthSq() < 1e-8) continue;
      aim.bone.parent!.getWorldQuaternion(this.parentInverse).invert();
      this.end.applyQuaternion(this.parentInverse).normalize();
      this.rotation.setFromUnitVectors(aim.restDirectionInParent, this.end)
        .multiply(aim.restRotation)
        .slerp(aim.restRotation, 1 - weight);
      aim.bone.quaternion.slerp(this.rotation, motionAlpha);
      tracked = true;
    }
    if (!tracked) {
      const recoveryAlpha = motionAlpha * 0.65;
      this.hips?.quaternion.slerp(this.hipsRestRotation, recoveryAlpha);
      for (const aim of this.aims) aim.bone.quaternion.slerp(aim.restRotation, recoveryAlpha);
    }
    this.updateFace(face, mirrored, weight, faceAlpha);
    this.updatePhone(phoneHand, mirrored);
    this.vrm?.update(deltaSeconds);
    this.draw();
    return tracked;
  }

  alignPose(
    points: readonly WorldLandmark[],
    mirrored = false,
    pointsForVisibility?: readonly { visibility?: number }[],
  ) {
    this.readPoints(points, mirrored, pointsForVisibility, 0);
    if (!this.setTorsoBasis()) return false;
    this.alignmentYaw = -Math.atan2(this.forward.x, this.forward.z);
    this.restoreRotations();
    this.draw();
    return true;
  }

  resetPose() {
    this.alignmentYaw = 0;
    this.lastVertical.set(0, 1, 0);
    this.restoreRotations();
    this.updatePhone(undefined, false);
    this.updateFace(null, false, 0, 1);
    this.head?.quaternion.copy(this.headRest);
    this.vrm?.springBoneManager?.reset();
    this.vrm?.update(0);
    this.draw();
  }

  clearModel() {
    this.loadVersion += 1;
    this.removeModel();
    this.draw();
  }

  resetPreviewView() {
    if (!this.model) return;
    this.camera.position.set(0, 0, this.fitDistance(this.camera.aspect));
    this.camera.lookAt(0, 0, 0);
    if (this.controls) {
      this.controls.maxDistance = Math.max(12, this.camera.position.z * 2);
      this.controls.update();
    }
    this.draw();
  }

  setPreviewFlipped(flipped: boolean) {
    if (!this.model || !this.canFlipPreview || flipped === this.previewFlipped) return;
    this.model.quaternion.premultiply(previewFlip);
    this.previewFlipped = flipped;
    this.resetPreviewView();
  }

  resize() {
    if (!this.container || !this.renderer) return;
    const { clientWidth, clientHeight } = this.container;
    if (!clientWidth || !clientHeight) return;
    const aspect = clientWidth / clientHeight;
    if (this.model && this.camera.aspect !== aspect) {
      this.camera.position.setLength(this.camera.position.length()
        * this.fitDistance(aspect) / this.fitDistance(this.camera.aspect));
    }
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(clientWidth, clientHeight, false);
    this.draw();
  }

  dispose() {
    this.loadVersion += 1;
    this.removeModel();
    this.observer?.disconnect();
    this.controls?.dispose();
    this.renderer?.dispose();
    this.renderer?.domElement.remove();
    this.scene.clear();
    this.observer = null;
    this.controls = null;
    this.renderer = null;
    this.container = null;
    this.broadcastFrame = null;
    this.broadcastTarget.dispose();
    this.phone.geometry.dispose();
    this.phone.material.dispose();
  }

  private draw = () => {
    const renderer = this.renderer;
    if (!renderer) return;
    const frame = this.broadcastFrame;
    if (frame) {
      const height = this.broadcastHeight;
      const width = height * broadcastAspect;
      const hip = this.hips?.getWorldPosition(this.broadcastHip) ?? this.broadcastHip.set(0, 0, 0);
      const centerX = this.broadcastTorsoHeight ? hip.x - (this.broadcastAnchor.x - 0.5) * width : 0;
      const centerY = this.broadcastTorsoHeight ? hip.y + (this.broadcastAnchor.y - 0.5) * height : 0;
      this.broadcastCamera.position.set(centerX, centerY, 5);
      this.broadcastCamera.left = -width / 2;
      this.broadcastCamera.right = width / 2;
      this.broadcastCamera.top = height / 2;
      this.broadcastCamera.bottom = -height / 2;
      this.broadcastCamera.updateProjectionMatrix();
      renderer.setRenderTarget(this.broadcastTarget);
      renderer.clear();
      renderer.render(this.scene, this.broadcastCamera);
      renderer.readRenderTargetPixels(
        this.broadcastTarget, 0, 0, 720, 480, this.broadcastPixels,
      );
      renderer.setRenderTarget(null);
      if (frame.width !== 720 || frame.height !== 480) {
        frame.width = 720;
        frame.height = 480;
      }
      const ctx = frame.getContext("2d");
      if (ctx) {
        const pixels = ctx.createImageData(720, 480);
        for (let row = 0; row < 480; row += 1) {
          const sourceStart = (479 - row) * 720 * 4;
          pixels.data.set(this.broadcastPixels.subarray(sourceStart, sourceStart + 720 * 4), row * 720 * 4);
        }
        ctx.putImageData(pixels, 0, 0);
      }
    }
    renderer.render(this.scene, this.camera);
  };

  private updateFace(
    face: FaceLandmarkerResult | null | undefined,
    mirrored: boolean,
    weight: number,
    smoothing: number,
  ) {
    const matrix = face?.facialTransformationMatrixes[0];
    const head = this.head;
    if (head?.parent) {
      if (matrix?.data.length === 16 && matrix.data.every(Number.isFinite) && weight > 0) {
        this.faceMatrix.fromArray(matrix.data);
        this.faceRotation.setFromRotationMatrix(this.basis.extractRotation(this.faceMatrix));
        if (mirrored) {
          this.faceRotation.y *= -1;
          this.faceRotation.z *= -1;
        }
        head.parent.getWorldQuaternion(this.parentInverse).invert();
        this.rotation.copy(this.parentInverse)
          .multiply(this.faceRotation)
          .multiply(this.headForward)
          .slerp(this.headRest, 1 - weight);
      } else {
        this.rotation.copy(this.headRest);
      }
      head.quaternion.slerp(this.rotation, smoothing);
    }
    const expressions = this.vrm?.expressionManager;
    if (!expressions) return;
    const scores = face?.faceBlendshapes[0]?.categories;
    const score = (name: string) => (scores?.find((category) => category.categoryName === name)?.score ?? 0) * weight;
    expressions.setValue("blinkLeft", score(mirrored ? "eyeBlinkRight" : "eyeBlinkLeft"));
    expressions.setValue("blinkRight", score(mirrored ? "eyeBlinkLeft" : "eyeBlinkRight"));
    expressions.setValue("aa", score("jawOpen"));
    expressions.setValue("happy", (score("mouthSmileLeft") + score("mouthSmileRight")) / 2);
  }

  private updatePhone(hand: "left" | "right" | undefined, mirrored: boolean) {
    const side = hand && mirrored ? (hand === "left" ? "right" : "left") : hand;
    const wrist = side && this.hands[side];
    if (!wrist) {
      this.phone.removeFromParent();
      return;
    }
    if (this.phone.parent === wrist) return;
    this.phone.removeFromParent();
    wrist.updateWorldMatrix(true, false);
    const position = wrist.getWorldPosition(this.start);
    position.add(this.end.set(side === "left" ? 0.025 : -0.025, -0.025, 0.035));
    wrist.worldToLocal(this.phone.position.copy(position));
    const scale = wrist.getWorldScale(this.end);
    this.phone.scale.set(1 / scale.x, 1 / scale.y, 1 / scale.z);
    wrist.getWorldQuaternion(this.phone.quaternion).invert();
    wrist.add(this.phone);
  }

  private fitDistance(aspect: number) {
    const verticalHalfAngle = this.camera.fov * Math.PI / 360;
    const halfSpan = Math.max(this.modelHeight, this.modelWidth / aspect) / 2;
    return 1.2 * halfSpan / Math.tan(verticalHalfAngle) + this.modelDepth / 2;
  }

  private removeModel() {
    this.phone.removeFromParent();
    if (this.model) {
      this.model.removeFromParent();
      disposeModel(this.model);
    }
    this.model = null;
    this.canFlipPreview = false;
    this.previewFlipped = false;
    this.hips = null;
    this.head = null;
    this.hands = {};
    this.vrm = null;
    this.broadcastTorsoHeight = 0;
    this.aims = [];
    this.alignmentYaw = 0;
  }

  private restoreRotations() {
    this.hips?.quaternion.copy(this.hipsRestRotation);
    for (const aim of this.aims) aim.bone.quaternion.copy(aim.restRotation);
  }

  private readPoints(
    points: readonly WorldLandmark[],
    mirrored: boolean,
    pointsForVisibility?: readonly { visibility?: number }[],
    yaw = this.alignmentYaw,
  ) {
    for (let index = 0; index < this.points.length; index += 1) {
      const sourceIndex = mirrored ? mirrorIndex[index] : index;
      const point = points[sourceIndex];
      const visibility = pointsForVisibility?.[sourceIndex]?.visibility ?? point?.visibility ?? 1;
      this.visible[index] = Boolean(
        point && visibility >= minimumVisibility
        && Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z),
      );
      if (this.visible[index]) {
        this.points[index]
          .set(mirrored ? -point.x : point.x, -point.y, -point.z)
          .applyAxisAngle(up, yaw);
      }
    }
  }

  private center(indices: readonly number[], out: Vector3) {
    out.set(0, 0, 0);
    for (const index of indices) {
      if (!this.visible[index]) return false;
      out.add(this.points[index]);
    }
    out.multiplyScalar(1 / indices.length);
    return true;
  }

  private setTorsoBasis(allowOcclusion = false) {
    const hips = this.center([23, 24], this.start);
    const shoulders = this.center([11, 12], this.end);
    if (!(hips || shoulders) || (!allowOcclusion && !(hips && shoulders))) return false;

    if (hips) {
      this.across.copy(this.points[23]).sub(this.points[24]);
    } else {
      this.across.copy(this.points[11]).sub(this.points[12]);
    }
    if (hips && shoulders) {
      this.shoulders.copy(this.points[11]).sub(this.points[12]);
      this.across.normalize().add(this.shoulders.normalize());
    }
    this.vertical.copy(this.lastVertical);
    if (hips && shoulders) this.vertical.copy(this.end).sub(this.start).normalize();
    else if ((this.visible[11] && this.visible[23]) || (this.visible[12] && this.visible[24])) {
      const side = this.visible[11] && this.visible[23] ? 11 : 12;
      this.vertical.copy(this.points[side]).sub(this.points[side + 12]).normalize();
    }
    this.forward.crossVectors(this.across, this.vertical);
    if (this.forward.lengthSq() < 1e-8) return false;
    this.across.normalize();
    this.forward.normalize();
    this.vertical.crossVectors(this.forward, this.across).normalize();
    if (allowOcclusion) this.lastVertical.copy(this.vertical);
    this.rootRotation.setFromRotationMatrix(this.basis.makeBasis(this.across, this.vertical, this.forward));
    return true;
  }
}
