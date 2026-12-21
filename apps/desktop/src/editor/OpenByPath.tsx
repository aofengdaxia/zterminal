import { useEffect, useRef, useState } from "react";
import { Columns2, FileCode2, FolderOpen, LoaderCircle, Monitor, Server } from "lucide-react";
import { Modal } from "../preview/Views";
import type { SavedHost } from "../owner";
import { loadFile, problem, type DraftFile } from "./client";
import { documentAddress, type DocumentAddress } from "./paths";
import "./open-by-path.css";

type Props = {
  host: SavedHost | null;
  initial?: string;
  close: () => void;
  browse: () => void;
  opened: (file: DraftFile, address: DocumentAddress, beside: boolean) => void;
};

export default function OpenByPath({ host, initial = "", close, browse, opened }: Props) {
  const field = useRef<HTMLInputElement>(null);
  const [value, edit] = useState(initial);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const address = documentAddress(value);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      field.current?.focus();
      if (initial && !initial.startsWith("/")) field.current?.setSelectionRange(0, 0);
      else field.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  async function submit(beside = false) {
    if (busy || !address) return;
    const { path } = address;
    wait(true);
    fail("");
    try {
      const file = await loadFile(host ? { op: "remote", host, path } : { op: "path", path });
      opened(file, address, beside);
    } catch (e) {
      if (e !== "cancelled") fail(problem(e));
      wait(false);
      requestAnimationFrame(() => field.current?.focus());
    }
  }
  return (
    <Modal
      title={host ? "打开远程文件" : "打开本机文件"}
      close={() => {
        if (!busy) close();
      }}
    >
      <form
        className="path-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="path-origin">
          {host ? <Server /> : <Monitor />}
          <strong>{host ? host.profile.alias : "本机"}</strong>
          {host && <small>SSH · SFTP</small>}
        </div>
        <label>
          文件绝对路径
          <input
            ref={field}
            aria-label="文件绝对路径"
            autoComplete="off"
            placeholder="/etc/nginx/nginx.conf:27"
            spellCheck={false}
            disabled={busy}
            value={value}
            onChange={(e) => {
              edit(e.target.value);
              fail("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.nativeEvent.isComposing || e.repeat)) e.preventDefault();
            }}
          />
        </label>
        {error ? (
          <p role="alert">{error}</p>
        ) : initial && value === initial && !address ? (
          <p>这条输出没有可识别的目录。可以直接浏览文件，或粘贴完整路径。</p>
        ) : value.trim() && !address ? (
          <p role="alert">
            {value.trim().startsWith("/")
              ? "请填写支持的文档路径，例如 /etc/php.ini。"
              : "此处需要完整路径。可用下方按钮浏览文件，或输入文件所在目录。"}
          </p>
        ) : (
          <p>
            按回车打开，支持配置文件、Markdown、HTML 等。路径末尾可加行号。也可以在终端输出中单击文件名或完整路径。
          </p>
        )}
        <div className="modal-actions">
          <button type="button" disabled={busy} className="path-browse" onClick={browse}>
            <FolderOpen />
            {host ? "浏览远程文件" : "选择本机文件"}
          </button>
          <button type="button" className="secondary" disabled={busy || !address} onClick={() => void submit(true)}>
            <Columns2 />
            在右侧打开
          </button>
          <button type="submit" className="primary" disabled={busy || !address}>
            {busy ? <LoaderCircle className="fm-spin" /> : <FileCode2 />}
            {busy ? "打开中" : "打开"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
