import { useState } from "react";
import {
  Cable,
  ChevronDown,
  CopyPlus,
  Database,
  Ellipsis,
  Lock,
  PencilLine,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
  Unplug,
  X,
} from "lucide-react";
import { ActionMenu, type MenuPoint } from "../ActionMenu";
import { type Connection, engines, environments } from "./client";
import { endpoint, sshHost } from "./connectionFields";
import type { SavedHost } from "../owner";

function route(p: Connection["profile"], hosts: SavedHost[]) {
  const ssh = sshHost(p, hosts);
  const method = p.tunnel
    ? ssh
      ? "SSH · " + ssh.alias
      : "SSH · 待重选"
    : p.tls
      ? p.custom_ca
        ? "TLS · 自定义 CA"
        : "TLS"
      : "未加密";
  const Icon = p.tunnel ? Cable : p.tls ? Lock : ShieldAlert;

  return { method, Icon, warning: !ssh && !p.tls };
}

export function SavedTarget({ item, hosts }: { item: Connection; hosts: SavedHost[] }) {
  const p = item.profile;
  const { method, Icon, warning } = route(p, hosts);
  return (
    <>
      <div className="db-new-title db-saved-title">
        <h2>{p.name}</h2>
        {p.environment && <em className={"db-env " + p.environment}>{environments[p.environment]}</em>}
      </div>
      <dl className="db-target">
        <dt>数据库</dt>
        <dd>
          {engines[p.engine]} · {p.database}
        </dd>
        <dt>账号与地址</dt>
        <dd>{endpoint(p)}</dd>
        <dt>连接方式</dt>
        <dd className={warning ? "warn" : ""}>
          <Icon />
          {method}
        </dd>
      </dl>
    </>
  );
}

type Props = {
  list: Connection[];
  hosts: SavedHost[];
  busy: boolean;
  loading: boolean;
  current?: string;
  onAction: (action: "edit" | "copy" | "open" | "forget" | "test", saved: Connection) => void;
  create: () => void;
  refresh: () => void;
};

export function SavedConnections({ list, hosts, current, busy, loading, onAction, create, refresh }: Props) {
  const [term, search] = useState("");
  const [expanded, expand] = useState(false);
  const [menu, popup] = useState<{ item: Connection; at: MenuPoint }>();
  const match = term.toLowerCase().trim().split(/\s+/);
  const matches = list.filter(({ profile: p }) => {
    const ssh = sshHost(p, hosts);
    const words = [
      ssh?.alias,
      ssh?.address,
      p.name,
      p.host,
      p.port,
      p.user,
      p.database,
      engines[p.engine],
      p.environment && environments[p.environment],
      p.tunnel ? "SSH" : p.tls ? "TLS" : "",
    ]
      .join(" ")
      .toLowerCase();
    return match.every((needle) => words.includes(needle));
  });
  function action(op: Parameters<Props["onAction"]>[0], item: Connection) {
    expand(false);
    onAction(op, item);
  }
  function more(trigger: HTMLElement, item: Connection, x?: number, y?: number) {
    if (busy || loading) return;
    const rect = trigger.getBoundingClientRect();
    popup({ item, at: { trigger, x: x ?? rect.right, y: y ?? rect.bottom } });
  }
  const previous = list.find((row) => row.id === current);
  return (
    <aside className={"db-profiles" + (expanded ? " expanded" : "")} aria-label="已保存连接">
      <div className="db-heading">
        <Database className="db-catalog" />
        <strong>数据库连接</strong>
        {!!list.length && <small>{list.length}</small>}
        <button
          className="db-show-saved"
          aria-expanded={expanded}
          disabled={busy}
          onClick={() => expand(!expanded)}
        >
          {expanded ? "收起" : (previous?.profile.name ?? "已保存")}
          <ChevronDown />
        </button>
        <div className="spacer" />
        <button
          className="icon-btn"
          disabled={busy || loading}
          title="刷新连接和 SSH 主机"
          aria-label="刷新连接"
          onClick={() => {
            popup(undefined);
            refresh();
          }}
        >
          <RefreshCw className={loading ? "model-spin" : ""} />
        </button>
        <button
          className="icon-btn"
          title="新建连接"
          aria-label="新建连接"
          disabled={busy}
          onClick={() => {
            expand(false);
            create();
          }}
        >
          <Plus />
        </button>
      </div>
      <div className="db-saved-body">
        {list.length > 0 && (
          <div className="db-saved-filter">
            <Search />
            <input
              value={term}
              onChange={(e) => search(e.target.value)}
              placeholder="查名称、地址、库名或环境"
              aria-label="搜索连接"
              onKeyDown={(e) => {
                if (e.key === "Escape") search("");
              }}
            />
            {term && (
              <button className="icon-btn" aria-label="清空连接搜索" onClick={() => search("")}>
                <X />
              </button>
            )}
          </div>
        )}
        <div className="db-saved-list">
          {!matches.length && (
            <p>
              {loading
                ? "正在读取连接…"
                : list.length
                  ? "没有匹配的连接"
                  : "连接时勾选加密保存，下次可从这里直接登录。"}
            </p>
          )}
          {matches.map((item) => {
            const { id, profile: p } = item;
            const { method, Icon, warning } = route(p, hosts);
            return (
              <div
                key={id}
                className={"db-profile" + (current === id || menu?.item === item ? " chosen" : "")}
                onContextMenu={(e) => {
                  e.preventDefault();
                  more(e.currentTarget.querySelector("button")!, item, e.clientX, e.clientY);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                    e.preventDefault();
                    more(e.target as HTMLElement, item);
                  }
                }}
              >
                <button
                  disabled={busy}
                  onClick={() => action("open", item)}
                  title={"连接 " + endpoint(p) + " / " + p.database + " · " + method}
                  aria-label={"连接 " + p.name}
                >
                  <span className="db-saved-name">
                    <strong>{p.name}</strong>
                    {p.environment && (
                      <em className={"db-env " + p.environment}>{environments[p.environment]}</em>
                    )}
                  </span>
                  <small>{endpoint(p)}</small>
                  <small>
                    <Icon className={warning ? "db-danger" : ""} />
                    {engines[p.engine]} · {p.database} · {method}
                  </small>
                </button>
                <button
                  className="icon-btn"
                  aria-label={p.name + " 连接操作"}
                  title="编辑、测试或复制连接"
                  aria-haspopup="menu"
                  aria-expanded={menu?.item === item}
                  disabled={busy}
                  onClick={(e) => more(e.currentTarget, item)}
                >
                  <Ellipsis />
                </button>
              </div>
            );
          })}
        </div>
      </div>
      {menu && !busy && list.includes(menu.item) && (
        <ActionMenu
          at={menu.at}
          title={menu.item.profile.name}
          close={() => popup(undefined)}
          actions={[
            { label: "连接数据库", icon: Database, run: () => action("open", menu.item) },
            { label: "测试连接", icon: Unplug, run: () => action("test", menu.item) },
            { label: "编辑连接", icon: PencilLine, run: () => action("edit", menu.item), separate: true },
            { label: "复制为新连接", icon: CopyPlus, run: () => action("copy", menu.item) },
            {
              label: "移除本机保存的连接",
              icon: Trash2,
              run: () => action("forget", menu.item),
              separate: true,
              danger: true,
            },
          ]}
        />
      )}
    </aside>
  );
}
