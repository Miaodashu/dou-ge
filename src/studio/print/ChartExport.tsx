import { useEffect, useState } from "react";
import { makeChart, type ChartInput } from "./chart";

type ExportFormat = "PNG" | "PDF" | "HTML";

export function ChartExport({
  input,
  filename,
  disabled,
}: {
  input: ChartInput;
  filename: string;
  disabled: boolean;
}) {
  const [busy, setBusy] = useState<ExportFormat>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!disabled)
      void import("./export")
        .then((m) => m.preparePrint())
        .catch(() => {
          // The download action retries a failed preload and reports errors.
        });
  }, [disabled]);

  async function save(type: ExportFormat) {
    setBusy(type);
    setError("");
    try {
      const chart = makeChart(input);
      let blob: Blob;
      if (type === "HTML") {
        const { chartHtml } = await import("./html");
        blob = chartHtml(chart);
      } else {
        const { chartPdf, chartPng } = await import("./export");
        blob = await (type === "PDF" ? chartPdf(chart) : chartPng(chart));
      }
      if (!blob?.size) throw Error("图纸生成失败，请重试");
      const suffix =
        type === "PDF"
          ? "_分区拼豆图纸.pdf"
          : type === "HTML"
            ? "_互动跟拼图.html"
            : "_高清色号图.png";
      const link = document.createElement("a");
      link.download = filename + suffix;
      link.href = URL.createObjectURL(blob);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "图纸生成失败，请重试");
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <div className="uxExportSection5">
      <h3>成品三件套 · 按预览稿导出</h3>
      <div className="uxExportGrid5">
        <button
          type="button"
          className="uxExportBtn5"
          aria-label="高清色号图 PNG"
          disabled={disabled || !!busy}
          onClick={() => save("PNG")}
        >
          <b>高清色号图 PNG</b>
          <small>整图宽 6000 像素，含四边坐标、中文色名和逐色用量</small>
        </button>
        <button
          type="button"
          className="uxExportBtn5"
          aria-label="分区拼豆图纸 PDF"
          disabled={disabled || !!busy}
          onClick={() => save("PDF")}
        >
          <b>分区拼豆图纸 PDF</b>
          <small>A4 总图和 40×35 矢量分区，内嵌中文字体与续表</small>
        </button>
        <button
          type="button"
          className="uxExportBtn5"
          aria-label="互动拼豆跟拼图 HTML"
          disabled={disabled || !!busy}
          onClick={() => save("HTML")}
        >
          <b>互动拼豆跟拼图 HTML</b>
          <small>离线单文件：缩放平移、单色高亮、进度记忆与 CSV 用量导出</small>
        </button>
      </div>
      {busy && <p role="status">正在生成成品图纸 {busy}…</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
