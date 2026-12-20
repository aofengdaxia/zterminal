import { useState } from "react";
import { FileCode2, LoaderCircle, Search, Server } from "lucide-react";
import { Modal } from "../preview/Views";
import type { SavedHost } from "../owner";
import { problem, request } from "./client";
import { wireTarget, type Candidate, type Service } from "./workflow";
import "./workflow.css";

type Scan = { files: Candidate[]; running: boolean; truncated: boolean };
type Props = {
  host: SavedHost | null;
  goal?: string;
  close: () => void;
  open: (files: Candidate[], goal: string) => void;
};
export default function Finder({ host, goal = "", close, open }: Props) {
  const [question, edit] = useState(goal);
  const [busy, wait] = useState<Service>();
  const [reports, set] = useState<Partial<Record<Service, Scan>>>({});
  const [selected, choose] = useState<Candidate[]>([]);
  const [error, fail] = useState("");
  const [filter, search] = useState("");
  async function inspect(service: Service) {
    if (busy) return;
    wait(service);
    fail("");
    try {
      const scan = await request<Scan>({ op: "discover", service, target: wireTarget(host) });
      const old = new Set(reports[service]?.files.map((f) => f.ticket));
      choose((items) => items.filter((item) => !old.has(item.ticket)));
      set((prev) => ({ ...prev, [service]: scan }));
    } catch (e) {
      if (e !== "cancelled") fail(problem(e));
    } finally {
      wait(undefined);
    }
  }
  return (
    <Modal title="定位服务配置" close={close}>
      <div className="cfg-finder">
        <strong>
          <Server />
          {host ? host.profile.alias : "本机"}
        </strong>
        <input
          aria-label="排查目标"
          value={question}
          onChange={(e) => edit(e.target.value)}
          placeholder="例如，上传超过 10M 失败，想调整到 50M"
        />
        <p>检查默认配置及引用文件。选择后在编辑器中打开，问题随文档带入。不会自动发送给模型。</p>
        <div className="cfg-scans">
          {(["nginx", "fpm"] as const).map((service) => (
            <button key={service} className="secondary" disabled={!!busy} onClick={() => void inspect(service)}>
              {busy === service ? <LoaderCircle className="doc-spin" /> : <Search />}
              {service === "nginx" ? "定位 Nginx" : "定位 PHP-FPM"}
            </button>
          ))}
        </div>
        {error && <p role="alert">{error}</p>}
        {Object.values(reports).some((r) => r.files.length > 5) && (
          <input
            placeholder="筛选文件名"
            aria-label="筛选配置文件"
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
        )}
        <div className="cfg-list">
          {(["nginx", "fpm"] as const).map((service) => {
            const scan = reports[service];
            if (!scan) return null;
            return (
              <section key={service}>
                <strong>
                  {service === "nginx" ? "Nginx" : "PHP-FPM"} · {scan.running ? "已找到服务进程" : "仅确认默认配置"}
                  {scan.truncated ? " · 仅列出前 64 项" : ""}
                </strong>
                {scan.files
                  .filter((f) => f.location.toLowerCase().includes(filter.toLowerCase()))
                  .map((file) => {
                    const checked = selected.includes(file);
                    return (
                      <label key={file.ticket}>
                        <input
                          type="checkbox"
                          disabled={!checked && selected.length >= 4}
                          checked={checked}
                          onChange={() => choose(checked ? selected.filter((f) => f !== file) : [...selected, file])}
                        />
                        <FileCode2 />
                        {file.location}
                      </label>
                    );
                  })}
              </section>
            );
          })}
        </div>
        <div className="modal-actions">
          <small>最多同时打开 4 个文件</small>
          <button className="secondary" onClick={close}>
            取消
          </button>
          <button className="primary" disabled={!selected.length || !!busy} onClick={() => open(selected, question)}>
            打开所选文档{selected.length ? " (" + selected.length + ")" : ""}
          </button>
        </div>
      </div>
    </Modal>
  );
}
