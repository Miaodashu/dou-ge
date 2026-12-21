import { test, expect } from "@playwright/test";

const jobId = "57e02734-76d3-4329-a187-91d133d11888";
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#125fa2"/><circle cx="16" cy="16" r="8" fill="#fa9e48"/></svg>';
const text = "一只蓝围巾橘猫";
const modeButtonName = "平台生成 · 测试点数";
const platformButton = (page, name) =>
  page
    .getByRole("region", { name: "平台生成测试" })
    .getByRole("button", { name, exact: true });

test("test credits are explicit, a lost response can be retried without duplication, and the result opens the editor", async ({
  page,
}) => {
  let bootstraps = 0;
  let readCount = 0;
  let job;
  const submits = [];
  await page.route("**/api/platform/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.split("/api/platform")[1];
    const headers = request.headers();
    if (request.method() === "POST") {
      expect(headers["x-douge-platform"]).toBe("1");
      expect(headers.origin).toBe("http://127.0.0.1:5192");
      if (path === "/dev/session") {
        bootstraps++;
        expect(request.postData()).toBeNull();
        return route.fulfill({
          status: 201,
          headers: {
            "Set-Cookie":
              "mock-platform=ok; Path=/api/platform; HttpOnly; SameSite=Strict",
          },
        });
      }
      expect(path).toBe("/jobs");
      expect(request.postDataJSON()).toEqual({ prompt: text });
      submits.push(headers["idempotency-key"]);
      if (!job) {
        job = { id: jobId, prompt: text, status: "queued" };
        return route.abort("connectionreset");
      }
      job = {
        ...job,
        status: "succeeded",
        assetUrl: "/api/platform/assets/" + jobId,
      };
      return route.fulfill({ status: 200, json: job });
    }
    readCount++;
    if (!bootstraps) return route.fulfill({ status: 401, json: {} });
    if (path === "/quota")
      return route.fulfill({
        json: {
          available: job ? 8 : 10,
          held: job?.status === "queued" ? 2 : 0,
          spent: job?.status === "succeeded" ? 2 : 0,
          price: 2,
        },
      });
    if (path === "/jobs")
      return route.fulfill({ json: { jobs: job ? [job] : [] } });
    if (path === "/assets/" + jobId)
      return route.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: svg,
      });
    return route.fulfill({ status: 404 });
  });

  const open = async () => {
    await page
      .getByRole("navigation", { name: "工作室导航" })
      .getByRole("button", { name: "AI 创作", exact: true })
      .click();
    await expect(platformButton(page, modeButtonName)).toBeVisible();
    await platformButton(page, modeButtonName).click();
  };
  await page.goto("/");
  expect(readCount).toBe(0);
  await open();
  await expect(page.getByText("尚未连接平台测试会话。")).toBeVisible();
  expect(bootstraps).toBe(0);
  await platformButton(page, "开启本机测试会话").click();
  await page.getByLabel("平台生成提示词", { exact: true }).fill(text);
  const submit = platformButton(page, "确认生成 · 2 点");
  await expect(submit).toBeDisabled();
  await page.getByLabel("同意预占 2 测试点数；生成成功后扣除").check();
  await submit.click();
  await expect(
    page.getByText("未确认是否收到。", { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole("list", { name: "平台任务" })).toContainText(
    "已排队",
  );

  await page.reload();
  await open();
  await expect(page.getByLabel("平台生成提示词", { exact: true })).toHaveValue(
    text,
  );
  await platformButton(page, "重试同一请求").click();
  expect(submits).toHaveLength(2);
  expect(submits[0]).toMatch(/^[\da-f-]{36}$/i);
  expect(submits[0]).toBe(submits[1]);
  await expect(
    page.getByRole("region", { name: "平台作品预览" }).getByRole("img"),
  ).toBeVisible();
  await expect(
    page.getByRole("list", { name: "平台任务" }).getByRole("button"),
  ).toHaveCount(1);
  await platformButton(page, "转为图纸并打开编辑器").click();
  await expect(page.getByRole("region", { name: "平台生成测试" })).toBeHidden();
  expect(bootstraps).toBe(1);
});
