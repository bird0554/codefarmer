import { writeFile } from "node:fs/promises";
import {
  Bone, BoxGeometry, Color, CylinderGeometry, Float32BufferAttribute,
  MeshStandardMaterial, Scene, Skeleton, SkinnedMesh, SphereGeometry, Uint16BufferAttribute,
} from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

// The binary exporter uses FileReader to read the finished GLB blob.
globalThis.FileReader ??= class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((buffer) => {
      this.result = buffer;
      this.onloadend?.();
    });
  }
};

const bones = [];
const parts = [];
const colors = {
  body: new Color("#78c4a5"),
  joints: new Color("#38564c"),
  face: new Color("#253631"),
  accent: new Color("#efd5a0"),
};

function bone(name, parent, x, y, z = 0) {
  const joint = new Bone();
  joint.name = name;
  joint.position.set(x, y, z);
  parent?.add(joint);
  bones.push(joint);
  return joint;
}

function part(shape, joint, finish, x = 0, y = 0, z = 0) {
  joint.updateWorldMatrix(true, false);
  shape.translate(x, y, z);
  shape.applyMatrix4(joint.matrixWorld);
  const count = shape.getAttribute("position").count;
  const color = colors[finish].toArray();
  const skin = bones.indexOf(joint);
  shape.setAttribute("color", new Float32BufferAttribute(
    Array.from({ length: count }, () => color).flat(), 3,
  ));
  shape.setAttribute("skinIndex", new Uint16BufferAttribute(
    Array.from({ length: count }, () => [skin, 0, 0, 0]).flat(), 4,
  ));
  shape.setAttribute("skinWeight", new Float32BufferAttribute(
    Array.from({ length: count }, () => [1, 0, 0, 0]).flat(), 4,
  ));
  parts.push(shape);
}

function sphere(radius, joint, finish, x = 0, y = 0, z = 0) {
  part(new SphereGeometry(radius, 12, 8), joint, finish, x, y, z);
}

const hips = bone("hips", null, 0, 0, 0);
const spine = bone("spine", hips, 0, 0.14);
const chest = bone("chest", spine, 0, 0.34);
const neck = bone("neck", chest, 0, 0.13);
const head = bone("head", neck, 0, 0.15);
part(new BoxGeometry(0.36, 0.16, 0.22), hips, "joints");
part(new BoxGeometry(0.43, 0.33, 0.26), spine, "body", 0, 0.13);
part(new BoxGeometry(0.18, 0.055, 0.022), spine, "accent", 0, 0.15, 0.139);
part(new CylinderGeometry(0.048, 0.048, 0.15, 12), neck, "joints", 0, 0.045);
part(new BoxGeometry(0.27, 0.23, 0.24), head, "body", 0, 0.024);
part(new BoxGeometry(0.195, 0.081, 0.022), head, "face", 0, 0.036, 0.126);
sphere(0.015, head, "accent", -0.046, 0.036, 0.139);
sphere(0.015, head, "accent", 0.046, 0.036, 0.139);

for (const [side, sign] of [["left", 1], ["right", -1]]) {
  const arm = bone(`${side}UpperArm`, chest, 0.265 * sign, -0.028);
  const forearm = bone(`${side}LowerArm`, arm, 0, -0.29);
  const hand = bone(`${side}Hand`, forearm, 0, -0.25);
  sphere(0.078, arm, "joints");
  part(new CylinderGeometry(0.056, 0.046, 0.24, 12), arm, "body", 0, -0.135);
  sphere(0.051, forearm, "joints");
  part(new CylinderGeometry(0.048, 0.041, 0.2, 12), forearm, "body", 0, -0.12);
  sphere(0.051, hand, "accent");

  const thigh = bone(`${side}UpperLeg`, hips, 0.111 * sign, -0.065);
  const shin = bone(`${side}LowerLeg`, thigh, 0, -0.375);
  const foot = bone(`${side}Foot`, shin, 0, -0.33);
  bone(`${side}Toes`, foot, 0, 0, 0.115);
  sphere(0.07, thigh, "joints");
  part(new CylinderGeometry(0.071, 0.058, 0.31, 12), thigh, "body", 0, -0.186);
  sphere(0.058, shin, "joints");
  part(new CylinderGeometry(0.057, 0.046, 0.27, 12), shin, "body", 0, -0.16);
  part(new BoxGeometry(0.128, 0.087, 0.208), foot, "joints", 0, -0.025, 0.049);
}

const mesh = new SkinnedMesh(
  mergeGeometries(parts),
  new MeshStandardMaterial({ vertexColors: true, roughness: 0.76 }),
);
mesh.name = "Motion Studio demo";
mesh.add(hips);
mesh.bind(new Skeleton(bones));

const scene = new Scene();
scene.add(mesh);
const glb = await new GLTFExporter().parseAsync(scene, { binary: true });
await writeFile(new URL("../public/models/demo-avatar.glb", import.meta.url), Buffer.from(glb));
