import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { History } from "lucide-react";
import type { SavedHost } from "./owner";
import type { Completed } from "./bashPrompt";
import { CommandHistory } from "./preview/CommandHistory";
import { historyLimit, type CommandRecord } from "./preview/model";

type Entry = Required<Pick<CommandRecord, "code" | "session" | "time" | "cwd" | "command">>;
type ShellEntry = { index: number; command: string };
const changed = new EventTarget();
const unavailable = "无法读写本机历史，请检查数据目录和文件完整性";

export function useLiveHistory(host: SavedHost | null) {
  const [visible, open] = useState(false);
  const [records, list] = useState<CommandRecord[]>([]);
  const [shell, remember] = useState<ShellEntry[]>([]);
  const [notice, report] = useState("");
  const [writeFailed, markFailure] = useState(false);
  const [session, identify] = useState("");
  const current = useRef("");
  const local = useRef<{ id: number; tag: string } | null>(null);
  const [enabling, setEnabling] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    if (!visible) return;
    let closed = false;
    let latest = 0;
    async function refresh() {
      const version = ++latest;
      try {
        const entries = await invoke<Entry[]>("terminal_history", { action: { op: "list", host } });
        if (closed || version !== latest) return;
        list(entries.map((r) => ({ ...r, source: "manual", failed: r.code !== 0 })));
      } catch {
        if (!closed && version === latest) { list([]); report(unavailable); }
      }
    }
    void refresh();
    changed.addEventListener("update", refresh);
    return () => {
      closed = true;
      changed.removeEventListener("update", refresh);
    };
  }, [host, visible]);

  function begin(tag: string | null, localId?: number) {
    generation.current++;
    markFailure(false);
    local.current = tag && localId !== undefined ? { tag, id: localId } : null;
    current.current = local.current ? "" : tag ?? "";
    identify(current.current);
    remember([]);
    report("");
  }
  async function enableLocal() {
    const pending = local.current;
    if (!pending || enabling) return;
    setEnabling(true);
    try {
      await invoke("terminal_history", { action: { op: "enable_local", id: pending.id } });
      if (pending === local.current) begin(pending.tag);
    } catch (error) {
      if (pending === local.current && error !== "cancelled") report(unavailable);
    } finally {
      setEnabling(false);
    }
  }
  async function record(id: number, tag: string, { index, ...entry }: Completed) {
    const run = generation.current;
    try {
      const [saved] = await invoke<Entry[]>("terminal_history", { action: { op: "record", id, ...entry } });
      if (!saved) return;
      if (current.current === tag) markFailure(false);
      changed.dispatchEvent(new Event("update"));
      if (run === generation.current && current.current === tag) {
        remember((old) => [{ index, command: saved.command }, ...old].slice(0, historyLimit));
      }
    } catch {
      if (current.current === tag) markFailure(true);
    }
  }

  function button(name: string, fill: (text: string) => boolean, focus: () => void, integrated: boolean) {
    function close() {
      open(false);
      focus();
    }
    return visible ? (
      <CommandHistory
        sessionId={session} hostName={name} records={records} persistent
        live={{ entries: shell, notice: notice || (writeFailed ? unavailable : session ? "" : "本次未启用 Bash 历史，可查看以往记录"),
          enable: integrated && local.current && !enabling ? enableLocal : undefined }}
        shell={[]} hasDraft={false} onClose={close}
        onFill={(command) => {
          if (fill(command)) close();
          else report("请先回到空白的 Bash 提示符，再填入命令");
        }}
        clear={async () => {
          try {
            await invoke("terminal_history", { action: { op: "clear", host } });
            report("");
            markFailure(false);
            changed.dispatchEvent(new Event("update"));
            return true;
          } catch { return false; }
        }}
      />
    ) : (
      <button className="icon-btn history-trigger" title="命令历史" aria-label="命令历史"
        aria-haspopup="dialog" onClick={() => { report(""); open(true); }}><History /></button>
    );
  }
  return { begin, record, button, visible, enabled: !!session, recording: () => !!current.current };
}
