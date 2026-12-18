import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { indexedDB } from "fake-indexeddb";
import { createCanvas, Image } from "@napi-rs/canvas";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
const serverDir = fileURLToPath(new URL("../server", import.meta.url));
const asset = (name) =>
  readFileSync(
    "dist/assets/" +
      readdirSync("dist/assets").find(
        (n) => n.startsWith(name) && n.endsWith(".js"),
      ),
    "utf8",
  );
for (const online of [false, true])
  test(
    (online ? "SQLite" : "browser") +
      " UI: blind vote, edit, undo, redo, export, reopen, batch",
    async (t) => {
      const dom = new JSDOM('<div id="root"></div>', {
        url: online ? "http://localhost/?lab=1" : "http://localhost/?smart=1",
        runScripts: "outside-only",
      });
      const win = dom.window,
        d = win.document,
        downloads = [];
      const workerCode = asset("engine-");
      class LocalWorker {
        constructor() {
          this.self = { postMessage: (data) => this.onmessage({ data }) };
          vm.runInNewContext(workerCode, { self: this.self });
        }
        postMessage(data) {
          this.self.onmessage({ data });
        }
        terminate() {}
      }
      Object.assign(win, {
        indexedDB,
        Worker: LocalWorker,
        Image,
        structuredClone,
      });
      const fixture = createCanvas(100, 100);
      const ctx = fixture.getContext("2d");
      ctx.fillStyle = "#cc7030";
      ctx.fillRect(10, 20, 70, 50);
      win.URL.createObjectURL = () => fixture.toDataURL();
      win.URL.revokeObjectURL = () => {};
      let disk;
      if (online) {
        const folder = mkdtempSync(join(tmpdir(), "douge-test-"));
        t.after(() => rmSync(folder, { recursive: true, force: true }));
        disk = (action, body = "{}") =>
          JSON.parse(
            execFileSync(
              "python3",
              [
                "-c",
                "from archive import *;print(encode(run(Path(sys.argv[1]),sys.argv[2],json.load(sys.stdin))).decode())",
                folder,
                action,
              ],
              {
                input: body,
                maxBuffer: 10 * 1024 * 1024,
                env: { ...process.env, PYTHONPATH: serverDir },
              },
            ),
          );
        win.fetch = async (url, options) => {
          const result = disk(url.split("/").pop(), options.body);
          return {
            ok: true,
            json: async () => result,
            blob: async () => new win.Blob([JSON.stringify(result)]),
          };
        };
      }
      const proto = win.HTMLCanvasElement.prototype;
      proto.getContext = function () {
        if (
          this.native?.width !== this.width ||
          this.native?.height !== this.height
        )
          this.native = createCanvas(this.width, this.height);
        return this.native.getContext("2d");
      };
      proto.toDataURL = function () {
        return this.native.toDataURL();
      };
      proto.setPointerCapture = () => {};
      win.HTMLAnchorElement.prototype.click = function () {
        downloads.push(this.href);
      };
      win.eval(
        asset("index-").replaceAll("import.meta.url", '"http://localhost/"'),
      );
      async function until(check) {
        for (let i = 0; i < 150; i++) {
          if (check()) return;
          await wait(20);
        }
        throw Error(d.body.textContent.slice(0, 600));
      }
      const find = (t) =>
        [
          ...d.querySelectorAll(
            d.querySelector(".center")
              ? ".center button"
              : "section>.actions button",
          ),
        ].find((b) => b.textContent.trim() === t && !b.disabled);
      async function click(t) {
        await until(() => find(t));
        find(t).click();
        await wait(15);
      }
      if (!online) {
        await until(() =>
          d.querySelector(".tunePanel")?.textContent.includes("五官校正"),
        );
        await click("取消调优");
        await click("‹ 返回");
        await until(() => !d.querySelector(".center"));
      }
      if (online) {
        await click("测试中心");
        await until(() => d.querySelectorAll(".sheet > .entry").length === 3);
        assert.equal(disk("info").count, 3);
        await click("返回生成器 ×");
      }
      await until(() => d.querySelector("header .smartEntry:not(:disabled)"));
      d.querySelector("header .smartEntry").click();
      await until(() =>
        d.querySelector(".tunePanel")?.textContent.includes("五官校正"),
      );
      assert.ok(find("自动精修"));
      await click("取消调优");
      await click("‹ 返回");
      await until(() => !d.querySelector(".center"));
      await click("盲选评分");
      await click("方案 B");
      await click("细节缺失");
      await click("保存并揭晓");
      await click("修改此图");
      await click("智能精修");
      await click("五官微移");
      assert.equal(find("→"), undefined);
      await click("局部换色");
      const tuneCanvas = d.querySelector(".tune canvas");
      tuneCanvas.getBoundingClientRect = () => ({
        width: 300,
        height: 300,
        left: 0,
        top: 0,
      });
      for (const [type, coord] of [
        ["pointerdown", 1],
        ["pointermove", 285],
      ]) {
        const evt = new win.MouseEvent(type, {
          bubbles: true,
          clientX: coord,
          clientY: coord,
        });
        Object.defineProperty(evt, "isPrimary", { value: true });
        tuneCanvas.dispatchEvent(evt);
        await wait(20);
      }
      const menus = d.querySelectorAll(".tune select");
      menus[1].value = menus[0].value === "0" ? "1" : "0";
      menus[1].dispatchEvent(new win.Event("change", { bubbles: true }));
      await click("对比调优前");
      assert.equal(find("应用调优"), undefined);
      await click("查看调优后");
      await click("应用调优");
      await click("撤销");
      assert.match(d.body.textContent, /改动 0 格/);
      await click("智能精修");
      await click("借用方案");
      await click("取消调优");
      const c = d.querySelector(".paper canvas");
      c.getBoundingClientRect = () => ({
        width: 300,
        height: 300,
        top: 0,
        left: 0,
      });
      const e = new win.MouseEvent("pointerdown", {
        bubbles: true,
        clientX: 2,
        clientY: 2,
      });
      Object.defineProperty(e, "isPrimary", { value: true });
      c.dispatchEvent(e);
      await until(() => d.body.textContent.includes("改动 1 格"));
      await click("撤销");
      assert.match(d.body.textContent, /改动 0 格/);
      await click("重做");
      await click("保存修图");
      await click("导出修图 PNG");
      assert.match(downloads.at(-1), /^data:image\/png/);
      await click("‹ 返回");
      await click("‹ 测试记录");
      await click("返回生成器 ×");
      await click("测试中心");
      await until(() => d.querySelector(".sheet > .entry"));
      assert.match(d.querySelector(".sheet > .entry").textContent, /已修图/);
      const inp = d.querySelector(".batch input");
      Object.defineProperty(inp, "files", {
        value: [
          new win.File([fixture.toBuffer("image/png")], "fixture.png", {
            type: "image/png",
          }),
        ],
      });
      inp.dispatchEvent(new win.Event("change", { bubbles: true }));
      await click("开始测试 · 2 组");
      await until(
        () => d.querySelectorAll(".sheet > .entry").length === (online ? 6 : 3),
      );
      await click("导出 JSON（不含原图）");
      assert.equal(downloads.length, 2);
      if (online) {
        const info = disk("info");
        assert.equal(info.count, 6);
        assert.equal(info.assets, 1);
        await click("下载完整备份");
        await until(() => downloads.length === 3);
      }
      dom.window.close();
    },
  );
