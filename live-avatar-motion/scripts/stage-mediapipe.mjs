import { cp, mkdir, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const sourceDirectory = path.join(
  projectRoot,
  "node_modules",
  "@mediapipe",
  "tasks-vision",
  "wasm",
);
const targetDirectory = path.join(projectRoot, "public", "wasm");

await mkdir(targetDirectory, { recursive: true });

for (const filename of await readdir(sourceDirectory)) {
  if (filename.endsWith(".js") || filename.endsWith(".wasm")) {
    await cp(
      path.join(sourceDirectory, filename),
      path.join(targetDirectory, filename),
    );
  }
}

await cp(
  path.join(projectRoot, "ReadMe.md"),
  path.join(projectRoot, "public", "README.md"),
);
