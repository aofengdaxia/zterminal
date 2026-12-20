import { useEffect, useState } from "react";
import { CheckCircle2, LoaderCircle, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useCloseWarning } from "../CloseGuard";
import { problem, request } from "./client";
import type { Service } from "./workflow";

type Check = { ticket?: string; ready: boolean; count: number };
type Props = {
  id: string;
  title: string;
  initial: Service;
  dirty: boolean;
  peersDirty: boolean;
  close: () => void;
  restore: () => void;
  lock: (value: boolean) => void;
  locate: () => void;
};
export function ServicePanel({ id, title, initial, dirty, peersDirty, close, restore, lock, locate }: Props) {
  const [kind, choose] = useState(initial);
  const [check, set] = useState<Check>();
  const [verified, finish] = useState(false);
  const [error, fail] = useState("");
  const [busy, wait] = useState("");
  const [expired, expire] = useState(false);
  useCloseWarning(busy && busy.includes("重载") ? "正在重载并核验服务，关闭后须手动确认结果。" : undefined);
  useEffect(() => {
    if (!check?.ticket) return;
    const timer = setTimeout(() => expire(true), 120000);
    return () => clearTimeout(timer);
  }, [check]);
  useEffect(() => {
    if (dirty) {
      set(undefined);
      finish(false);
      fail("");
    }
  }, [dirty]);
  async function perform(reload: boolean) {
    if (busy || dirty || (reload && (!check?.ticket || peersDirty || expired))) return;
    lock(true);
    wait(reload ? "等待确认并核验重载" : "正在检查配置与服务");
    set(undefined);
    finish(false);
    fail("");
    expire(false);
    try {
      if (reload) {
        const result = await request<{ verified: boolean }>({ op: "reload_service", id, ticket: check?.ticket });
        if (!result.verified) throw "service_unconfirmed";
        finish(true);
      } else set(await request<Check>({ op: "check", id, service: kind }));
    } catch (e) {
      fail(e === "cancelled" ? "已取消，重载前需重新检查。" : problem(e));
    } finally {
      wait("");
      lock(false);
    }
  }
  const message =
    busy ||
    (dirty
      ? "请先保存草稿，再检查磁盘上的配置。"
      : error ||
        (verified
          ? "已重新检查配置，并检测到新的工作进程。请继续验证实际业务请求。"
          : expired
            ? "检查已过期，请重新检查。"
            : check
              ? check.ready
                ? peersDirty
                  ? "配置已通过，其他关联文档尚未保存，请先处理。"
                  : "配置通过 · 已核对 " + check.count + " 个文件。重载会影响该服务的全部配置。"
                : "文件属于默认配置，语法检查通过。未能唯一确认活动服务，请手动核对。"
              : "检查主配置及引用关系，通过后可单独确认重载。"));
  return (
    <section className="cfg-check" aria-label="检查与重载">
      <header>
        <strong>{title}</strong>
        <select
          aria-label="选择服务"
          disabled={!!busy}
          value={kind}
          onChange={(e) => {
            choose(e.target.value as Service);
            fail("");
            set(undefined);
            finish(false);
            expire(false);
          }}
        >
          <option value="nginx">Nginx</option>
          <option value="fpm">PHP-FPM</option>
        </select>
        <code>{kind === "nginx" ? "nginx -t" : "php-fpm -t"}</code>
        <button disabled={!!busy} onClick={close} aria-label="收起检查">
          <X />
        </button>
      </header>
      <p role={error ? "alert" : "status"}>
        {busy ? (
          <LoaderCircle className="doc-spin" />
        ) : (verified || check?.ready) && !expired ? (
          <CheckCircle2 />
        ) : null}
        {message}
      </p>
      <footer>
        <button className="cfg-main" disabled={!!busy || dirty} onClick={() => void perform(false)}>
          <ShieldCheck />
          {check || verified ? "重新检查" : "检查配置"}
        </button>
        <button
          disabled={!!busy || dirty || !check?.ticket || peersDirty || expired}
          onClick={() => void perform(true)}
        >
          <RefreshCw />
          确认重载
        </button>
        <button disabled={!!busy} onClick={locate}>
          定位关联文件
        </button>
        <button disabled={!!busy} onClick={restore}>
          对比并回退
        </button>
      </footer>
    </section>
  );
}
