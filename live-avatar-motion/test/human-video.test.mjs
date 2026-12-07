import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createHumanVideoMiddleware } from "../model-service/human-video.mjs";

function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function infoResponse() {
  return jsonResponse({
    named_endpoints: {
      "/animate_scene": {
        parameters: ["input_video", "edited_frame", "max_duration_s", "rc_str", "resolution_choice"]
          .map((parameter_name) => ({ parameter_name })),
        returns: [{ label: "Edited Video" }],
      },
    },
  });
}

function modelScopeInfoResponse() {
  return jsonResponse({
    named_endpoints: {
      "/predict": {
        parameters: ["ref_img", "video", "model_id", "model"]
          .map((parameter_name) => ({ parameter_name })),
        returns: [{ label: "Output Video", component: "Video" }],
      },
    },
  });
}

function createInputForm() {
  const form = new FormData();
  form.set("image", new Blob([Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])], { type: "image/png" }), "person.png");
  const mp4Header = Buffer.alloc(12);
  mp4Header.write("ftyp", 4, "ascii");
  form.set("video", new Blob([mp4Header], { type: "video/mp4" }), "motion.mp4");
  form.set("duration", "4");
  return form;
}

async function withMiddlewareServer(fetcher, run, clientOptions = {}) {
  const middleware = createHumanVideoMiddleware({
    spaceUrl: "https://wan.example.test",
    ...clientOptions,
    fetcher,
  });
  const server = createServer((request, response) => {
    void middleware(request, response, () => {
      response.writeHead(404);
      response.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function waitForJob(origin, created) {
  let job = created;
  for (let attempt = 0; attempt < 20 && job.status !== "succeeded" && job.status !== "failed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    job = await fetch(`${origin}/api/human-video/jobs/${created.id}`).then((response) => response.json());
  }
  return job;
}

test("accepts photo and motion video, follows the hosted task, and streams the result", async () => {
  const outputBytes = Buffer.from("generated mp4 bytes");
  const submissions = [];
  const uploads = [];
  const fetcher = async (url, options = {}) => {
    const requestUrl = new URL(url);
    if (requestUrl.pathname === "/gradio_api/info") return infoResponse();
    if (requestUrl.pathname === "/gradio_api/upload") {
      const file = options.body.get("files");
      uploads.push(file.name);
      return jsonResponse([`/tmp/gradio/session/${file.name}`]);
    }
    if (requestUrl.pathname === "/gradio_api/call/v2/animate_scene" && options.method === "POST") {
      submissions.push(JSON.parse(options.body));
      return jsonResponse({ event_id: "task-12345678" });
    }
    if (requestUrl.pathname === "/gradio_api/call/animate_scene/task-12345678") {
      const events = [
        { msg: "process_starts" },
        {
          msg: "process_completed",
          success: true,
          output: { data: [{ path: "/tmp/gradio/session/result.mp4" }] },
        },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    if (requestUrl.pathname === "/gradio_api/file=/tmp/gradio/session/result.mp4") {
      return new Response(outputBytes, {
        status: 200,
        headers: { "Content-Type": "video/mp4", "Accept-Ranges": "bytes" },
      });
    }
    throw new Error(`Unexpected hosted request ${requestUrl}`);
  };

  await withMiddlewareServer(fetcher, async (origin) => {
    const health = await fetch(`${origin}/api/human-video/healthz`).then((response) => response.json());
    assert.equal(health.ready, true);

    const response = await fetch(`${origin}/api/human-video/jobs`, { method: "POST", body: createInputForm() });
    assert.equal(response.status, 202);
    const created = await response.json();
    assert.equal(created.status, "queued");

    const job = await waitForJob(origin, created);
    assert.equal(job.status, "succeeded");
    assert.equal(job.resultUrl, `/api/human-video/jobs/${created.id}/result`);
    assert.deepEqual(uploads.sort(), ["motion.mp4", "person.png"]);
    assert.deepEqual(submissions[0], {
      data: [{
        path: "/tmp/gradio/session/motion.mp4",
        orig_name: "motion.mp4",
        meta: { _type: "gradio.FileData" },
      }, 4, {
        path: "/tmp/gradio/session/person.png",
        orig_name: "person.png",
        meta: { _type: "gradio.FileData" },
      }, "Character Swap", "Medium Res"],
    });

    const result = await fetch(`${origin}${job.resultUrl}?download=1`);
    assert.equal(result.status, 200);
    assert.match(result.headers.get("content-disposition"), /attachment/);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), outputBytes);
  });
});

test("detects ModelScope, submits its predict payload, and accepts a complete event at stream EOF", async () => {
  const outputBytes = Buffer.from("generated ModelScope mp4 bytes");
  let submission;
  let submittedPath;
  const fetcher = async (url, options = {}) => {
    const requestUrl = new URL(url);
    if (requestUrl.pathname === "/gradio_api/info") return modelScopeInfoResponse();
    if (requestUrl.pathname === "/gradio_api/upload") {
      const file = options.body.get("files");
      return jsonResponse([`/tmp/gradio/modelscope/${file.name}`]);
    }
    if (requestUrl.pathname === "/gradio_api/call/predict" && options.method === "POST") {
      submittedPath = requestUrl.pathname;
      submission = JSON.parse(options.body);
      return jsonResponse({ event_id: "modelscope-task-12345678" });
    }
    if (requestUrl.pathname === "/gradio_api/call/predict/modelscope-task-12345678") {
      return new Response(
        `event: complete\ndata: ${JSON.stringify([{
          video: { path: "/tmp/gradio/modelscope/result.mp4" },
        }, "success"])}`,
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    }
    if (requestUrl.pathname === "/gradio_api/file=/tmp/gradio/modelscope/result.mp4") {
      return new Response(outputBytes, {
        status: 200,
        headers: { "Content-Type": "video/mp4", "Accept-Ranges": "bytes" },
      });
    }
    throw new Error(`Unexpected ModelScope request ${requestUrl}`);
  };

  await withMiddlewareServer(fetcher, async (origin) => {
    const health = await fetch(`${origin}/api/human-video/healthz`).then((response) => response.json());
    assert.equal(health.ready, true);
    assert.equal(health.destination, "Wan 2.2 Animate · ModelScope Studio");
    assert.equal(health.supportsDuration, true);

    const invalidProvider = createInputForm();
    invalidProvider.set("provider", "other");
    const invalidResponse = await fetch(`${origin}/api/human-video/jobs`, {
      method: "POST",
      body: invalidProvider,
    });
    assert.equal(invalidResponse.status, 400);

    const input = createInputForm();
    input.delete("duration");
    input.set("provider", "hosted");
    const response = await fetch(`${origin}/api/human-video/jobs`, {
      method: "POST",
      body: input,
    });
    assert.equal(response.status, 202);
    const created = await response.json();
    const job = await waitForJob(origin, created);

    assert.equal(job.status, "succeeded");
    assert.equal(submittedPath, "/gradio_api/call/predict");
    assert.deepEqual(submission, {
      data: [
        {
          path: "/tmp/gradio/modelscope/person.png",
          orig_name: "person.png",
          meta: { _type: "gradio.FileData" },
        },
        {
          video: {
            path: "/tmp/gradio/modelscope/motion.mp4",
            orig_name: "motion.mp4",
            meta: { _type: "gradio.FileData" },
          },
          subtitles: null,
        },
        "wan2.2-animate-move",
        "wan-pro",
      ],
    });

    const result = await fetch(`${origin}${job.resultUrl}`);
    assert.equal(result.status, 200);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), outputBytes);
  });
});

test("returns ModelScope failure text when complete has no output video", async () => {
  const failureMessage = "No person was detected in the input video";
  const fetcher = async (url, options = {}) => {
    const requestUrl = new URL(url);
    if (requestUrl.pathname === "/gradio_api/info") return modelScopeInfoResponse();
    if (requestUrl.pathname === "/gradio_api/upload") {
      const file = options.body.get("files");
      return jsonResponse([`/tmp/gradio/modelscope/${file.name}`]);
    }
    if (requestUrl.pathname === "/gradio_api/call/predict" && options.method === "POST") {
      return jsonResponse({ event_id: "modelscope-failure-12345678" });
    }
    if (requestUrl.pathname === "/gradio_api/call/predict/modelscope-failure-12345678") {
      return new Response(`event: complete\ndata: ${JSON.stringify([null, failureMessage])}`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    throw new Error(`Unexpected ModelScope request ${requestUrl}`);
  };

  await withMiddlewareServer(fetcher, async (origin) => {
    const input = createInputForm();
    input.delete("duration");
    const response = await fetch(`${origin}/api/human-video/jobs`, {
      method: "POST",
      body: input,
    });
    const created = await response.json();
    const job = await waitForJob(origin, created);

    assert.equal(job.status, "failed");
    assert.equal(job.error, `ModelScope Wan 2.2 Animate 生成失败：${failureMessage}`);
  });
});

test("routes jobs to the local RTX service and proxies its MP4 result", async () => {
  const outputBytes = Buffer.from("local Wan mp4 bytes");
  const calls = [];
  const fetcher = async (url, options = {}) => {
    const requestUrl = new URL(url);
    assert.equal(requestUrl.origin, "http://192.168.30.70:18100");
    calls.push({ url: requestUrl, options });
    if (requestUrl.pathname === "/api/v1/wan-animate/healthz") {
      return jsonResponse({ ready: true, supports_duration: true });
    }
    if (requestUrl.pathname === "/api/v1/wan-animate/jobs" && options.method === "POST") {
      return jsonResponse({ job_id: "local-job-12345678" });
    }
    if (requestUrl.pathname === "/api/v1/wan-animate/jobs/local-job-12345678") {
      return jsonResponse({ status: "succeeded" });
    }
    if (requestUrl.pathname === "/api/v1/wan-animate/jobs/local-job-12345678/result") {
      return new Response(outputBytes, {
        status: 200,
        headers: { "Content-Type": "video/mp4", "Accept-Ranges": "bytes" },
      });
    }
    throw new Error(`Unexpected local inference request ${requestUrl}`);
  };

  await withMiddlewareServer(fetcher, async (origin) => {
    const health = await fetch(`${origin}/api/human-video/healthz?provider=local`).then((response) => response.json());
    assert.equal(health.ready, true);
    assert.equal(health.destination, "Wan 2.2 Animate · RTX 5090 本地 GPU");
    assert.equal(health.supportsDuration, true);

    const invalidProvider = createInputForm();
    invalidProvider.set("provider", "other");
    const invalidResponse = await fetch(`${origin}/api/human-video/jobs`, {
      method: "POST",
      body: invalidProvider,
    });
    assert.equal(invalidResponse.status, 400);

    const input = createInputForm();
    input.set("provider", "local");
    const response = await fetch(`${origin}/api/human-video/jobs`, {
      method: "POST",
      body: input,
    });
    assert.equal(response.status, 202);
    const created = await response.json();
    const job = await waitForJob(origin, created);
    assert.equal(job.status, "succeeded");

    const submitCall = calls.find(({ url }) => url.pathname === "/api/v1/wan-animate/jobs");
    assert.ok(submitCall);
    assert.equal(submitCall.options.headers.get("Authorization"), "Bearer local-test-token");
    assert.equal(submitCall.options.body.get("image").name, "person.png");
    assert.equal(submitCall.options.body.get("video").name, "motion.mp4");
    assert.equal(submitCall.options.body.get("duration"), "4");

    const result = await fetch(`${origin}${job.resultUrl}`);
    assert.equal(result.status, 200);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), outputBytes);
    const resultCall = calls.find(({ url }) => url.pathname.endsWith("/result"));
    assert.equal(resultCall.options.headers.get("Authorization"), "Bearer local-test-token");

    for (const duration of [undefined, "24.5"]) {
      const extended = createInputForm();
      extended.set("provider", "local");
      if (duration === undefined) extended.delete("duration");
      else extended.set("duration", duration);
      const response = await fetch(`${origin}/api/human-video/jobs`, { method: "POST", body: extended });
      assert.equal(response.status, 202);
      assert.equal((await waitForJob(origin, await response.json())).status, "succeeded");
      const submission = calls.findLast(({ url }) => url.pathname === "/api/v1/wan-animate/jobs");
      assert.equal(submission.options.body.get("duration"), duration ?? null);
    }
  }, {
    localToken: "local-test-token",
  });
});
