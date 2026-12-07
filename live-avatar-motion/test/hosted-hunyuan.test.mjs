import assert from "node:assert/strict";
import { test } from "node:test";
import { createHunyuanClient } from "../model-service/hosted-hunyuan.mjs";

function responseJson(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function responseEvents(events) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function validGlb() {
  const json = Buffer.from('{"asset":{"version":"2.0"}}');
  const padding = Buffer.alloc((4 - json.length % 4) % 4, 0x20);
  const jsonChunk = Buffer.concat([json, padding]);
  const body = Buffer.alloc(20 + jsonChunk.length);
  body.write("glTF", 0, "ascii");
  body.writeUInt32LE(2, 4);
  body.writeUInt32LE(body.length, 8);
  body.writeUInt32LE(jsonChunk.length, 12);
  body.write("JSON", 16, "ascii");
  jsonChunk.copy(body, 20);
  return body;
}

test("submits sanitized four-view files and exports the textured GLB", async () => {
  const requests = [];
  let uploadedNames;
  let queueCalls = 0;
  const generationEvent = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const exportEvent = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const fetcher = async (url, options = {}) => {
    requests.push({ url, options });
    if (url.endsWith("/config")) {
      return responseJson({ dependencies: [
        { api_name: "generation_all", id: 8, inputs: Array(13).fill(0) },
        { api_name: "on_export_click", id: 14, inputs: Array(6).fill(0) },
      ] });
    }
    if (url.endsWith("/upload")) {
      uploadedNames = options.body.getAll("files").map((file) => file.name);
      return responseJson([
        "/tmp/gradio/session/front.png",
        "/tmp/gradio/session/back.png",
        "/tmp/gradio/session/left.png",
        "/tmp/gradio/session/right.png",
      ]);
    }
    if (url.endsWith("/queue/join")) {
      queueCalls += 1;
      return responseJson({ event_id: queueCalls === 1 ? generationEvent : exportEvent });
    }
    if (url.includes("/queue/data?session_hash=")) {
      const generation = queueCalls === 1;
      return responseEvents([
        { msg: "process_starts", event_id: generation ? generationEvent : exportEvent },
        {
          msg: "process_completed",
          event_id: generation ? generationEvent : exportEvent,
          success: true,
          output: {
            data: generation
              ? [{ path: "/tmp/gradio/session/mesh.obj" }, { path: "/tmp/gradio/session/mesh-textured.obj" }]
              : [{ value: "done" }, { path: "/tmp/gradio/session/avatar.glb" }],
          },
        },
      ]);
    }
    if (url.includes("/file=/tmp/gradio/session/avatar.glb")) {
      return new Response(validGlb(), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
    }
    throw new Error(`Unexpected request ${url}`);
  };

  const client = createHunyuanClient(fetcher, class extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  });
  const file = (name) => ({ type: "image/png", bytes: Buffer.from(name), name: `${name}.png` });
  const views = { front: file("front"), back: file("back"), left: file("left"), right: file("right") };
  const job = { status: "queued" };
  const task = await client.submit(views);
  await client.follow(job, task);

  assert.equal(job.status, "succeeded");
  assert.equal(job.model.toString("ascii", 0, 4), "glTF");
  assert.equal(queueCalls, 2);
  assert.deepEqual(uploadedNames, ["front.png", "back.png", "left.png", "right.png"]);
  const generationBody = JSON.parse(requests.find(({ url }) => url.endsWith("/queue/join")).options.body);
  assert.deepEqual(generationBody.data.slice(0, 6), [
    "",
    { path: "/tmp/gradio/session/front.png", orig_name: "front.png", meta: { _type: "gradio.FileData" } },
    { path: "/tmp/gradio/session/front.png", orig_name: "front.png", meta: { _type: "gradio.FileData" } },
    { path: "/tmp/gradio/session/back.png", orig_name: "back.png", meta: { _type: "gradio.FileData" } },
    { path: "/tmp/gradio/session/left.png", orig_name: "left.png", meta: { _type: "gradio.FileData" } },
    { path: "/tmp/gradio/session/right.png", orig_name: "right.png", meta: { _type: "gradio.FileData" } },
  ]);
  const exportBody = JSON.parse(requests.filter(({ url }) => url.endsWith("/queue/join"))[1].options.body);
  assert.deepEqual(exportBody.data.slice(0, 2).map(({ path }) => path), [
    "/tmp/gradio/session/mesh.obj",
    "/tmp/gradio/session/mesh-textured.obj",
  ]);
});

test("maps the public PLY exporter failure to an actionable message", async () => {
  let queueEvent;
  const fetcher = async (url) => {
    if (url.endsWith("/config")) {
      return responseJson({ dependencies: [
        { api_name: "generation_all", id: 8, inputs: Array(13).fill(0) },
        { api_name: "on_export_click", id: 14, inputs: Array(6).fill(0) },
      ] });
    }
    if (url.endsWith("/upload")) {
      return responseJson([
        "/tmp/gradio/session/front.png",
        "/tmp/gradio/session/back.png",
        "/tmp/gradio/session/left.png",
        "/tmp/gradio/session/right.png",
      ]);
    }
    if (url.endsWith("/queue/join")) {
      queueEvent = "cccccccccccccccccccccccccccccccc";
      return responseJson({ event_id: queueEvent });
    }
    if (url.includes("/queue/data?session_hash=")) {
      return responseEvents([{
        msg: "process_completed",
        event_id: queueEvent,
        success: false,
        output: { error: "Unknown format for load: ply" },
      }]);
    }
    throw new Error(`Unexpected request ${url}`);
  };
  const client = createHunyuanClient(fetcher, class extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  });
  const file = (name) => ({ type: "image/png", bytes: Buffer.from(name), name: `${name}.png` });
  const views = { front: file("front"), back: file("back"), left: file("left"), right: file("right") };
  const job = { status: "queued" };
  const task = await client.submit(views);
  await assert.rejects(client.follow(job, task), /无法读取 PLY 网格/);
});

test("falls back to the shape GLB when the public texture exporter rejects PLY", async () => {
  const requests = [];
  let queueCalls = 0;
  const fetcher = async (url, options = {}) => {
    requests.push({ url, options });
    if (url.endsWith("/config")) {
      return responseJson({ dependencies: [
        { api_name: "shape_generation", id: 5, inputs: Array(13).fill(0), outputs: Array(4).fill(0) },
        { api_name: "generation_all", id: 8, inputs: Array(13).fill(0), outputs: Array(5).fill(0) },
        { api_name: "on_export_click", id: 14, inputs: Array(6).fill(0) },
      ] });
    }
    if (url.endsWith("/upload")) {
      return responseJson([
        "/tmp/gradio/session/front.png",
        "/tmp/gradio/session/back.png",
        "/tmp/gradio/session/left.png",
        "/tmp/gradio/session/right.png",
      ]);
    }
    if (url.endsWith("/queue/join")) {
      queueCalls += 1;
      return responseJson({ event_id: `${String(queueCalls).repeat(32).slice(0, 32)}` });
    }
    if (url.includes("/queue/data?session_hash=")) {
      if (queueCalls === 1) {
        return responseEvents([{ msg: "process_completed", event_id: "11111111111111111111111111111111", success: false, output: { error: "Unknown format for load: ply" } }]);
      }
      return responseEvents([{ msg: "process_completed", event_id: "22222222222222222222222222222222", success: true, output: { data: [{ value: { path: "/tmp/gradio/session/white_mesh.glb" } }] } }]);
    }
    if (url.includes("/file=/tmp/gradio/session/white_mesh.glb")) return new Response(validGlb(), { status: 200 });
    throw new Error(`Unexpected request ${url}`);
  };
  const client = createHunyuanClient(fetcher, class extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  });
  const file = (name) => ({ type: "image/png", bytes: Buffer.from(name), name: `${name}.png` });
  const views = { front: file("front"), back: file("back"), left: file("left"), right: file("right") };
  const job = { status: "queued" };
  const task = await client.submit(views);
  await client.follow(job, task);
  assert.equal(job.status, "succeeded");
  assert.match(job.warning, /回退为多视角白模/);
  assert.equal(queueCalls, 2);
});
