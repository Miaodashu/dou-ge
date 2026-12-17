import { useEffect, useRef, useState } from "react";
import { local, recover, migration, type Info } from "../storage/records";
export function Storage({
  count,
  refresh,
  disabled,
}: {
  count: number;
  refresh: () => Promise<void>;
  disabled: boolean;
}) {
  const [info, set] = useState<Info>(),
    [busy, B] = useState(false),
    [notice, N] = useState(""),
    [name, S] = useState("");
  const input = useRef<HTMLInputElement>(null);
  async function update() {
    const i = await local<Info>("info");
    set(i);
    S(i.backups[0] || "");
  }
  useEffect(() => {
    if (migration.online && !disabled)
      update().catch(() => N("本机服务暂不可用，请检查连接。"));
  }, [count, disabled]);
  async function run(task: () => Promise<string>) {
    B(true);
    N("处理中…");
    try {
      const result = await task();
      await update();
      N(result);
    } catch (e) {
      N(e instanceof Error ? e.message : "操作失败，请重试");
    } finally {
      B(false);
    }
  }
  const stamp = (n: string) =>
    n.slice(0, 4) +
    "-" +
    n.slice(4, 6) +
    "-" +
    n.slice(6, 8) +
    " " +
    n.slice(9, 11) +
    ":" +
    n.slice(11, 13) +
    ":" +
    n.slice(13, 15);
  if (!migration.online) return <p>{migration.message}</p>;
  return (
    <details className="storage">
      <summary>
        本机数据库 · {info?.count ?? count} 条记录 · {info?.assets ?? 0}{" "}
        张原图　备份与恢复
      </summary>
      <div className="meta">
        {migration.message}{" "}
        每次写入后自动备份。完整备份含原图和修图，建议另存到其他磁盘。恢复时遇到不同内容会另存一份。
      </div>
      <fieldset disabled={disabled || busy} className="actions">
        <button
          onClick={() =>
            run(async () => {
              const result = await local<{ warning?: string }>("snapshot");
              return result.warning || "本机快照已生成";
            })
          }
        >
          立即备份
        </button>
        <button
          onClick={() =>
            run(async () => {
              const res = await fetch("/api/archive/export", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Douge": "local",
                },
                body: "{}",
              });
              if (!res.ok) throw Error("导出失败");
              const a = document.createElement("a");
              a.href = URL.createObjectURL(await res.blob());
              a.download = "豆格-完整备份-" + Date.now() + ".json";
              a.click();
              setTimeout(() => URL.revokeObjectURL(a.href), 5000);
              return "已请求下载，请检查下载目录。";
            })
          }
        >
          下载完整备份
        </button>
        <button onClick={() => input.current?.click()}>导入 JSON</button>
        <input
          ref={input}
          hidden
          type="file"
          accept=".json"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f)
              run(async () => {
                const parsed = JSON.parse(await f.text());
                const result = await recover(parsed, "import");
                await refresh();
                return result;
              });
          }}
        />
        {info?.backups.length ? (
          <>
            <select
              aria-label="选择本机快照"
              value={name}
              onChange={(e) => S(e.target.value)}
            >
              {info.backups.map((f) => (
                <option key={f} value={f}>
                  {stamp(f)}
                </option>
              ))}
            </select>
            <button
              onClick={() => {
                if (confirm("从此快照合并恢复？现有记录会保留，冲突记录另存。"))
                  run(async () => {
                    const result = await recover({ name }, "restore");
                    await refresh();
                    return result;
                  });
              }}
            >
              合并恢复
            </button>
          </>
        ) : null}
      </fieldset>
      <small role="status">{notice}</small>
    </details>
  );
}
