import { Text } from "@codemirror/state";
import { Chunk } from "@codemirror/merge";
import { useMemo } from "react";

export function Changes({ before, after }: { before: string; after: string }) {
  const chunks = useMemo(
    () => Chunk.build(Text.of(before.split("\n")), Text.of(after.split("\n")), { scanLimit: 500, timeout: 100 }),
    [before, after],
  );
  return (
    <div className="doc-diff" aria-label="修改对比">
      {!chunks.length && "没有差异"}
      {chunks.slice(0, 150).map(({ fromA, toA, fromB, toB }, i) => (
        <div key={i}>
          {toA > fromA && <pre className="removed">{lines(before, fromA, toA, "−")}</pre>}
          {toB > fromB && <pre className="added">{lines(after, fromB, toB, "+")}</pre>}
        </div>
      ))}
      {chunks.length > 150 && <p>仅显示前 150 处差异，请分段核对。</p>}
    </div>
  );
}
function lines(text: string, from: number, to: number, sign: string) {
  return text
    .slice(from, to)
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => sign + "  " + line)
    .join("\n");
}
