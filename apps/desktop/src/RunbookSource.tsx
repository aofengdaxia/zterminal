import { useState } from "react";
import { manuals } from "./manualRuntime";
import { kinds, manualError, type Edition, type Evidence } from "./manuals";
import { actionNames } from "./owner";

type Choice = { action: keyof typeof actionNames; scope: string };
type Hint = {
  kind: Evidence["kind"];
  purpose: string;
  verify: string;
  onFailure: string;
  parameter: boolean;
  choice?: Choice | "note";
};
export type Outline = {
  title: string;
  version: number;
  hints: Hint[];
  reviewing: boolean;
};

function outline(book: Edition): Outline {
  // Only hold local review hints. Do not copy commands, paths, original
  // parameters, targets, digests, task keys or listing credentials.
  return {
    title: book.title,
    version: book.version,
    reviewing: true,
    hints: book.steps.map(({ source, edit }) => ({
      kind: source.kind,
      purpose: edit.purpose,
      verify: edit.verify,
      onFailure: edit.on_failure,
      parameter: edit.parameter !== null,
    })),
  };
}

export function ChooseSource({ choose }: { choose: (source: Outline) => void }) {
  const [options, list] = useState<Outline[]>();
  const [loading, wait] = useState(false);
  const [error, fail] = useState("");
  async function load() {
    fail("");
    wait(true);
    try {
      const books = await manuals<Edition[]>({ op: "list" });
      const latest = new Map<string, Edition>();
      for (const book of books) {
        if ((latest.get(book.id)?.version ?? 0) < book.version) latest.set(book.id, book);
      }
      list([...latest.values()].map(outline));
    } catch (e) {
      fail(manualError(e));
    } finally {
      wait(false);
    }
  }
  return <div className="runbook-source">
    <button className="secondary" disabled={loading} onClick={() => options ? list(undefined) : void load()}>
      {loading ? "正在读取…" : options ? "收起本机手册" : "从个人手册整理"}
    </button>
    {error && <p role="alert">{error}</p>}
    {options && (options.length ? <label>本机手册
      <select value="" onChange={e => { if (e.target.value) choose(options[Number(e.target.value)]); }}>
        <option value="">选择成功操作整理的手册…</option>
        {options.map((o, i) => <option value={i} key={i}>{o.title} · v{o.version} · {o.hints.length} 步</option>)}
      </select>
    </label> : <p>本机暂无手册。可从终端历史或成功任务中选择「整理为手册」。</p>)}
  </div>;
}

const key = (p: Choice) => p.action + ":" + p.scope;
function compatible(kind: Hint["kind"], p: Choice) {
  if (kind === "manual" || kind === "assistant") return p.action === "run_check" || p.action === "read_logs";
  return kind === p.action;
}

export function ReviewSource({ source, target, allowed, change, build }: {
  source: Outline;
  target: string;
  allowed: Choice[];
  change: (value?: Outline) => void;
  build: (steps: Choice[]) => void;
}) {
  const { title, version, hints, reviewing } = source;
  const choices = (h: Hint) => allowed.filter(p => compatible(h.kind, p));
  function select(index: number, value: string) {
    const permission = choices(hints[index]).find(p => key(p) === value);
    const choice: Hint["choice"] = permission ? { action: permission.action, scope: permission.scope }
      : value === "note" ? "note" : undefined;
    change({ ...source, hints: hints.map((h, i) => i === index ? { ...h, choice } : h) });
  }
  const steps = hints.flatMap(h => h.choice && h.choice !== "note" ? [h.choice] : []);
  const valid = steps.length > 0 && steps.length <= 32 && hints.every(h => {
    const selected = h.choice;
    return selected === "note" || (selected && choices(h).some(p => key(p) === key(selected)));
  });
  return <section className="runbook-source" aria-label="个人手册核对">
    <div className="exec-row">
      <strong>{title} · v{version} → {target}</strong>
      <button className="secondary" onClick={() => change()}>{reviewing ? "取消整理" : "移除本地说明"}</button>
    </div>
    <p>{reviewing ? "为每步选择当前主机已授权的操作，无法匹配时选「仅作说明」。请核对操作含义和环境。"
      : "以下为整理时的本机说明。请按下方最新的步骤顺序、权限和预览执行。"}
      原命令、参数和说明均不会写入预览。请人工核验结果。</p>
    <ol className="runbook-steps">
      {hints.map((h, i) => {
        const choice = h.choice;
        const available = choices(h);
        const value = choice && choice !== "note" ? key(choice) : choice || "";
        const stale = choice && choice !== "note" && !available.some(p => key(p) === value);
        return <li key={i}>
          <strong>{kinds[h.kind]}{h.purpose && " · " + h.purpose}</strong>
          {h.parameter && <small>原步骤含参数，请重新核对授权范围。</small>}
          {h.verify && <small>核验 · {h.verify}</small>}
          {h.onFailure && <small>失败时 · {h.onFailure}</small>}
          {reviewing ? <select aria-label={"第 " + (i+1) + " 步对应的操作"} value={value}
            onChange={e => select(i, e.target.value)}>
            <option value="">请选择…</option>
            {stale && <option value={value} disabled>原授权已不可用</option>}
            {available.map(p => <option key={key(p)} value={key(p)}>{actionNames[p.action]} · {p.scope}</option>)}
            <option value="note">仅作说明</option>
          </select> : choice && choice !== "note" ? <small>原对应操作 · {actionNames[choice.action]} · {choice.scope}</small>
            : <small>仅作说明 · 不执行</small>}
          {reviewing && !available.length && <small>暂无匹配的可用授权</small>}
        </li>;
      })}
    </ol>
    {reviewing && <button className="secondary" disabled={!valid} onClick={() => build(steps)}>
      生成无头草稿 · {steps.length}/32
    </button>}
  </section>;
}
