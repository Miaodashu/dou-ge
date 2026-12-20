import { test, expect } from "@playwright/test";
import { browserOptions } from "./e2e-support.mjs";

test.use(browserOptions);

test("silent conversion worker times out, clears warm state and can retry", async ({
  page,
}) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Runner } = await import("/src/algorithm/runner.ts");
    const { config } = await import("/src/studio/model.ts");
    const NativeWorker = window.Worker;
    let workers = 0;
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        this.index = ++workers;
      }
      postMessage(...args) {
        if (this.index !== 1) super.postMessage(...args);
      }
    };
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle fill="#345282" cx="16" cy="16" r="12"/></svg>';
    const url = "data:image/svg+xml," + encodeURIComponent(svg);
    const runner = new Runner(1600);
    try {
      const first = await runner.run(url, config(20)).then(
        () => "",
        (e) => e.message,
      );
      const next = await runner.run(url, config(20));
      return { first, workers, hasGrid: next.grids[7]?.some((n) => n >= 0) };
    } finally {
      runner.dispose();
      window.Worker = NativeWorker;
    }
  });
  expect(result.first).toContain("超时");
  expect(result.workers).toBe(2);
  expect(result.hasGrid).toBe(true);
});

test("disposing during image decode settles a still-pending conversion", async ({
  page,
}) => {
  await page.goto("/");
  const outcome = await page.evaluate(async () => {
    const { Runner } = await import("/src/algorithm/runner.ts");
    const { config } = await import("/src/studio/model.ts");
    const NativeImage = window.Image;
    window.Image = class extends NativeImage {
      decode() {
        return new Promise(() => {});
      }
    };
    const runner = new Runner();
    try {
      const task = runner.run("data:image/png;base64,placeholder", config(20));
      runner.dispose();
      return await task.then(
        () => "saved",
        (e) => e.message,
      );
    } finally {
      window.Image = NativeImage;
    }
  });
  expect(outcome).toBe("cancelled");
});

test("image-to-chart shows worker error and can start again through the workbench", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    let posts = 0;
    window.Worker = class extends NativeWorker {
      postMessage(...args) {
        if (++posts === 1) throw Error("Injected worker send failure");
        super.postMessage(...args);
      }
    };
  });
  await page.goto("/");
  await page.getByRole("button", { name: "图片转图", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "图片转图", exact: true });
  async function upload(name) {
    const chooser = page.waitForEvent("filechooser");
    await dialog.getByRole("button", { name, exact: true }).click();
    await (await chooser).setFiles("src/assets/workbench-orbit.png");
  }
  await upload("选择本机图片");
  await expect(
    dialog.getByText("图像生成失败，可以用当前图片重试", { exact: true }),
  ).toBeVisible();
  await dialog
    .getByRole("button", { name: "重试当前图片", exact: true })
    .click();
  const enter = dialog.getByRole("button", { name: "进入创作台", exact: true });
  await expect(enter).toBeEnabled();
  await enter.click();
  await expect(page).toHaveURL(/#work\//);
});
