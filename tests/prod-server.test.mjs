import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { aiService, parsePublicOrigins } from "../server/ai.mjs";
import { createDougeServer } from "../server/serve.mjs";

function request(port, { method = "POST", path: reqPath = "/api/studio/options", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: data }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function studioHeaders(host, origin, extra = {}) {
  return {
    Host: host,
    Origin: origin,
    "X-Douge": "studio",
    "Content-Type": "application/json",
    "Content-Length": "2",
    ...extra,
  };
}

async function startGate(t, ai) {
  const server = createServer(ai);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return server.address().port;
}

test("parsePublicOrigins accepts only clean HTTPS origins and deduplicates", () => {
  assert.deepEqual(
    parsePublicOrigins(
      " https://douge.pengonline.com , https://douge.pengonline.com/,http://insecure.example.com,https://user:pw@bad.example.com,https://path.example.com/sub,ftp://x.example.com,not-a-url,",
    ),
    ["https://douge.pengonline.com"],
  );
  assert.deepEqual(parsePublicOrigins(""), []);
  assert.deepEqual(parsePublicOrigins(undefined), []);
});

test("allowlisted HTTPS origin with matching Host passes, unlisted or mismatched fails", async (t) => {
  const prev = process.env.DOUGE_PUBLIC_ORIGIN;
  process.env.DOUGE_PUBLIC_ORIGIN =
    "https://douge.pengonline.com, https://alt.pengonline.com";
  t.after(() => {
    if (prev === undefined) delete process.env.DOUGE_PUBLIC_ORIGIN;
    else process.env.DOUGE_PUBLIC_ORIGIN = prev;
  });
  const ai = aiService(async () => {
    throw new Error("options must not contact upstream");
  });
  const port = await startGate(t, ai);

  const ok = await request(port, {
    headers: studioHeaders(
      "douge.pengonline.com",
      "https://douge.pengonline.com",
    ),
    body: "{}",
  });
  assert.equal(ok.status, 200);
  assert.ok(JSON.parse(ok.body).services.includes("OpenAI"));

  const second = await request(port, {
    headers: studioHeaders("alt.pengonline.com", "https://alt.pengonline.com"),
    body: "{}",
  });
  assert.equal(second.status, 200);

  const unlisted = await request(port, {
    headers: studioHeaders(
      "douge.pengonline.com",
      "https://evil.example.com",
    ),
    body: "{}",
  });
  assert.equal(unlisted.status, 403);

  const wrongHost = await request(port, {
    headers: studioHeaders(
      "other.example.com",
      "https://douge.pengonline.com",
    ),
    body: "{}",
  });
  assert.equal(wrongHost.status, 403);

  const wrongScheme = await request(port, {
    headers: studioHeaders(
      "douge.pengonline.com",
      "http://douge.pengonline.com",
    ),
    body: "{}",
  });
  assert.equal(wrongScheme.status, 403);

  // Spoofed forwarded headers must not rescue a mismatched Host/Origin.
  const spoofed = await request(port, {
    headers: studioHeaders(
      "evil.example.com",
      "https://douge.pengonline.com",
      {
        "X-Forwarded-Host": "douge.pengonline.com",
        "X-Forwarded-Proto": "https",
      },
    ),
    body: "{}",
  });
  assert.equal(spoofed.status, 403);

  // Existing loopback dev path keeps working alongside the allowlist.
  const localHost = `127.0.0.1:${port}`;
  const loopback = await request(port, {
    headers: studioHeaders(localHost, `http://${localHost}`),
    body: "{}",
  });
  assert.equal(loopback.status, 200);

  // Loopback Host with a public Origin must still be rejected.
  const mixed = await request(port, {
    headers: studioHeaders(
      localHost,
      "https://douge.pengonline.com",
    ),
    body: "{}",
  });
  assert.equal(mixed.status, 403);

  // All six studio actions (options, test, analyze, patch, pipeline, generate) share the
  // exact same public-origin allowlist gate and security response headers.
  for (const action of [
    "options",
    "test",
    "analyze",
    "patch",
    "pipeline",
    "generate",
  ]) {
    const blocked = await request(port, {
      path: `/api/studio/${action}`,
      headers: studioHeaders(
        "douge.pengonline.com",
        "https://evil.example.com",
      ),
      body: "{}",
    });
    assert.equal(blocked.status, 403, `${action} must reject unlisted origin`);
    assert.equal(blocked.headers["cache-control"], "no-store");
    assert.equal(blocked.headers["x-content-type-options"], "nosniff");
    assert.equal(blocked.headers["x-frame-options"], "DENY");

    const allowed = await request(port, {
      path: `/api/studio/${action}`,
      headers: studioHeaders(
        "douge.pengonline.com",
        "https://douge.pengonline.com",
      ),
      body: "{}",
    });
    assert.equal(
      allowed.status,
      action === "options" ? 200 : 401,
      `${action} must pass origin gate and reach action/session check`,
    );
    assert.equal(allowed.headers["cache-control"], "no-store");
    assert.equal(allowed.headers["x-content-type-options"], "nosniff");
    assert.equal(allowed.headers["x-frame-options"], "DENY");
  }
});

test("without DOUGE_PUBLIC_ORIGIN a public HTTPS origin is still rejected", async (t) => {
  const prev = process.env.DOUGE_PUBLIC_ORIGIN;
  delete process.env.DOUGE_PUBLIC_ORIGIN;
  t.after(() => {
    if (prev !== undefined) process.env.DOUGE_PUBLIC_ORIGIN = prev;
  });
  const ai = aiService(async () => {
    throw new Error("options must not contact upstream");
  });
  const port = await startGate(t, ai);

  const publicOrigin = await request(port, {
    headers: studioHeaders(
      "douge.pengonline.com",
      "https://douge.pengonline.com",
    ),
    body: "{}",
  });
  assert.equal(publicOrigin.status, 403);

  const localHost = `127.0.0.1:${port}`;
  const loopback = await request(port, {
    headers: studioHeaders(localHost, `http://${localHost}`),
    body: "{}",
  });
  assert.equal(loopback.status, 200);
});

test("production server serves dist, SPA fallback, cache headers and mounts /api/studio", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "douge-serve-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dist = path.join(dir, "dist");
  mkdirSync(path.join(dist, "assets"), { recursive: true });
  writeFileSync(
    path.join(dist, "index.html"),
    "<!doctype html><div id=root>douge-marker</div>",
  );
  writeFileSync(path.join(dist, "assets", "app-abc123.js"), "console.log(1);");
  writeFileSync(path.join(dist, "favicon.svg"), "<svg></svg>");
  writeFileSync(path.join(dir, "package.json"), "secret-parent");

  const ai = aiService(async () => {
    throw new Error("options must not contact upstream");
  });
  const server = createDougeServer({ distDir: dist, ai });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const root = await request(port, { method: "GET", path: "/" });
  assert.equal(root.status, 200);
  assert.match(root.headers["content-type"], /text\/html/);
  assert.equal(root.headers["cache-control"], "no-cache");
  assert.match(root.body, /douge-marker/);

  const asset = await request(port, {
    method: "GET",
    path: "/assets/app-abc123.js",
  });
  assert.equal(asset.status, 200);
  assert.match(asset.headers["content-type"], /javascript/);
  assert.equal(
    asset.headers["cache-control"],
    "public, max-age=31536000, immutable",
  );
  assert.equal(asset.body, "console.log(1);");

  const svg = await request(port, { method: "GET", path: "/favicon.svg" });
  assert.equal(svg.status, 200);
  assert.equal(svg.headers["cache-control"], "public, max-age=3600");

  const spa = await request(port, { method: "GET", path: "/studio/board-scan" });
  assert.equal(spa.status, 200);
  assert.equal(spa.headers["cache-control"], "no-cache");
  assert.match(spa.body, /douge-marker/);

  const missingAsset = await request(port, {
    method: "GET",
    path: "/assets/missing.js",
  });
  assert.equal(missingAsset.status, 404);

  const traversal = await request(port, {
    method: "GET",
    path: "/%2e%2e/package.json",
  });
  assert.equal(traversal.status, 404);
  assert.ok(!traversal.body.includes("secret-parent"));

  const apiMissing = await request(port, { method: "GET", path: "/api/other" });
  assert.equal(apiMissing.status, 404);
  assert.match(apiMissing.headers["content-type"], /application\/json/);

  const head = await request(port, { method: "HEAD", path: "/" });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");

  const postStatic = await request(port, {
    method: "POST",
    path: "/",
    headers: { "Content-Length": "0" },
  });
  assert.equal(postStatic.status, 405);

  const localHost = `127.0.0.1:${port}`;
  const options = await request(port, {
    headers: studioHeaders(localHost, `http://${localHost}`),
    body: "{}",
  });
  assert.equal(options.status, 200);
  assert.ok(JSON.parse(options.body).providers.length > 0);
});
