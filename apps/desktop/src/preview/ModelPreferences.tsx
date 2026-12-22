import { useEffect, useRef, useState } from "react";
import {
  Aperture,
  ChevronDown,
  CheckCheck,
  KeyRound,
  Link2,
  LoaderCircle,
  PlugZap,
  CircleCheck,
  CircleAlert,
  RotateCcw,
  Server,
  Sparkles,
} from "lucide-react";
import {
  siClaude,
  siDeepseek,
  siGooglegemini,
  siLmstudio,
  siMoonshotai,
  siOllama,
  siOpenrouter,
  siQwen,
} from "simple-icons";
import { localTerminalSupported } from "../owner";
import { configFor, modelError, modelRequest } from "../liveModel";
import { ModelPicker } from "./ModelPicker";
import { testModel } from "./modelDiscovery";
import {
  apiFormats,
  applyModel,
  checkModel,
  defaultModel,
  modelLabel,
  providerFor,
  providers,
  type ApiFormat,
  type ModelSettings,
} from "./modelSettings";

const marks: Record<string, [string, string]> = {
  anthropic: [siClaude.path, "#ed976e"],
  gemini: [siGooglegemini.path, "#80adff"],
  deepseek: [siDeepseek.path, "#719cff"],
  qwen: [siQwen.path, "#a28aff"],
  kimi: [siMoonshotai.path, "#e2e5f5"],
  openrouter: [siOpenrouter.path, "#c9cce5"],
  ollama: [siOllama.path, "#e1e4ef"],
  lmstudio: [siLmstudio.path, "#b4a2ff"],
};

function ProviderIcon({ id }: { id: string }) {
  if (id === "openai") return <Aperture color="#65d4b0" aria-hidden />;
  const mark = marks[id];
  if (!mark) return <Server aria-hidden />;
  return (
    <svg aria-hidden viewBox="0 0 24 24" width="18" height="18">
      <path d={mark[0]} fill={mark[1]} />
    </svg>
  );
}

type Feedback = "checked" | "saved" | "invalid" | "testing" | "tested";

export function ModelPreferences({
  settings,
  change,
}: {
  settings?: ModelSettings;
  change: (next: ModelSettings) => void;
}) {
  const live = localTerminalSupported();
  const [loading, load] = useState(live);
  const [legacy, markLegacy] = useState(false);
  const [diagnostics, setDiagnostics] = useState(false);
  const [token, setToken] = useState<string>();
  const [problem, report] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(() => settings ?? defaultModel());
  // Native paste and editing stay in the password field. The offline model
  // picker and saved settings only receive a presence flag.
  const keyInput = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState<Feedback>();
  const { formats, baseUrl: defaultAddress } = providerFor(draft.provider);
  const { errors, local, endpoint, modelsUrl, valid } = checkModel(draft);
  const service =
    modelsUrl && !errors.keyRef && (!live || local || modelsUrl.startsWith("https://")) ? { modelsUrl, format: draft.format, keyRef: draft.keyRef } : undefined;
  const testing = feedback === "testing";
  const result = !live && feedback === "tested" && service ? testModel(service, draft.model) : undefined;
  const showErrors = feedback === "invalid";

  useEffect(() => {
    if (!live) return;
    let active = true;
    void modelRequest({ op: "read" }).then((reply) => {
      if (!active) return;
      if (reply.kind === "empty") { markLegacy(!!reply.legacy); return; }
      if (reply.kind !== "settings") throw "model_response";
      if (!providers.some((p) => p.id === reply.config.provider)) throw "invalid_model";
      const next: ModelSettings = { ...reply.config, keyRef: reply.has_key ? "configured" : "none" };
      setDiagnostics(!!reply.diagnostics);
      setToken(reply.has_key ? "saved" : undefined);
      setDraft(next);
      change(next);
    }).catch((reason) => { if (active) report(modelError(reason)); })
      .finally(() => { if (active) load(false); });
    return () => { active = false; };
  }, [live, change]);
  useEffect(() => () => {
    if (token && token !== "saved") void modelRequest({ op: "discard", token }).catch(() => {});
  }, [token]);
  useEffect(() => {
    if (!testing || live) return;
    const timer = setTimeout(() => setFeedback((state) => (state === "testing" ? "tested" : state)), 720);
    return () => clearTimeout(timer);
  }, [testing, live]);

  function edit(patch: Partial<ModelSettings>) {
    if (live && ("baseUrl" in patch || "format" in patch)) {
      setDiagnostics(false);
      setToken(undefined);
      patch.keyRef = "none";
    }
    report("");
    setDraft({ ...draft, ...patch });
    setFeedback(showErrors ? "invalid" : undefined);
  }
  function choose(provider: string) {
    setDiagnostics(false);
    setToken(undefined);
    report("");
    setDraft(defaultModel(provider));
    setFeedback(undefined);
  }
  async function credential() {
    setBusy(true);
    report("");
    try {
      const reply = await modelRequest({ op: "credential", config: configFor(draft) });
      if (reply.kind !== "key") throw "model_key_required";
      setToken(reply.token);
      edit({ keyRef: "configured" });
    } catch (reason) {
      if (reason !== "cancelled") report(modelError(reason));
    } finally { setBusy(false); }
  }
  async function lookup() {
    try {
      const reply = await modelRequest({ op: "list", config: configFor(draft), token });
      if (reply.kind === "models") return { models: reply.models };
      throw "model_response";
    } catch (reason) {
      return { models: [], error: modelError(reason) + " 可手动填写 ID。" };
    }
  }
  async function check(action: "save" | "format" | "test") {
    if (busy) return;
    report("");
    const next = applyModel(draft);
    if (live && modelsUrl && !local && !modelsUrl.startsWith("https://")) {
      report(modelError("invalid_model"));
      return;
    }
    if (!next) {
      setFeedback("invalid");
      return;
    }
    if (live && action !== "format") {
      setBusy(true);
      setFeedback(action === "test" ? "testing" : undefined);
      try {
        const reply = await modelRequest({ op: action, config: configFor(next), token,
          ...(action === "save" ? { diagnostics } : {}) });
        if (reply.kind !== "ok") throw "model_response";
        if (action === "save") {
          change(next);
          window.dispatchEvent(new Event("zt-model-saved"));
          markLegacy(false);
          setToken(token ? "saved" : undefined);
          setDraft(next);
        }
        setFeedback(action === "test" ? "tested" : "saved");
      } catch (reason) {
        setFeedback(undefined);
        report(modelError(reason));
      } finally { setBusy(false); }
      return;
    }
    if (action === "save") {
      if (keyInput.current) keyInput.current.value = "";
      change(next);
      setDraft(next);
    }
    setFeedback(action === "save" ? "saved" : action === "test" ? "testing" : "checked");
  }

  if (loading) return <p role="status">正在读取模型设置…</p>;
  return (
    <section aria-label="AI 模型">
      <div className="model-heading">
        <h3>
          <Sparkles />
          AI 模型
        </h3>
        <span>
          所有终端共用{settings && <code title={modelLabel(settings)}>{modelLabel(settings)}</code>}
        </span>
      </div>
      {legacy && <p role="status">旧版模型文件已保留。请重新填写一次模型配置并保存。</p>}
      <form
        className="model-form"
        autoComplete="off"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          check("save");
        }}
      >
        <fieldset disabled={busy} style={{display:"contents"}}>
        <div className="model-source">
          <div className="model-field">
            <label htmlFor="model-provider">
              模型提供商 <small>Provider</small>
            </label>
            <div className="model-control model-dropdown with-mark">
              <ProviderIcon id={draft.provider} />
              <select
                id="model-provider"
                aria-label="模型提供商"
                value={draft.provider}
                onChange={(e) => choose(e.target.value)}
              >
                {providers.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
              <ChevronDown />
            </div>
          </div>
          <div className="model-field">
            <label htmlFor="model-format">接口格式</label>
            <div className="model-control model-dropdown">
              <select
                id="model-format"
                value={draft.format}
                disabled={formats.length === 1}
                onChange={(e) => edit({ format: e.target.value as ApiFormat })}
              >
                {formats.map((format) => (
                  <option key={format} value={format}>
                    {apiFormats[format].name}
                  </option>
                ))}
              </select>
              {formats.length > 1 && <ChevronDown />}
            </div>
          </div>
        </div>
        <div className="model-field">
          <div className="model-label">
            <label htmlFor="model-url">
              服务器地址 <small>Base URL</small>
            </label>
            {draft.baseUrl !== defaultAddress && draft.provider !== "custom" && (
              <button type="button" onClick={() => edit({ baseUrl: defaultAddress, keyRef: "none" })}>
                <RotateCcw />
                恢复地址
              </button>
            )}
          </div>
          <div className="model-control">
            <Link2 />
            <input
              id="model-url"
              type="url"
              value={draft.baseUrl}
              onChange={(e) => edit({ baseUrl: e.target.value, keyRef: "none" })}
              spellCheck={false}
              placeholder="https://api.example.com/v1"
              maxLength={1024}
              aria-invalid={showErrors && !!errors.baseUrl}
              aria-describedby="endpoint"
            />
          </div>
          {endpoint ? (
            <small id="endpoint" className="model-endpoint">
              <b>POST</b>
              <code>{endpoint}</code>
            </small>
          ) : showErrors || draft.baseUrl ? (
            <small id="endpoint" className="error">
              {errors.baseUrl}
            </small>
          ) : (
            <small id="endpoint">
              示例请求地址为 https://api.example.com/v1{apiFormats[draft.format].path}
            </small>
          )}
        </div>
        <div className="model-field">
          <div className="model-label key-label">
            <label htmlFor="model-key">
              API 密钥 <small>API Key</small>
            </label>
            <small id="key-hint">{live ? "系统安全输入 · 本机加密保存" : "离线演示，请用测试值。密钥不会保存或发送。"}</small>
          </div>
          {live ? (
            <button id="model-key" type="button" className="model-control native-model-key"
              disabled={!modelsUrl || (!local && !modelsUrl.startsWith("https://"))} onClick={credential}>
              <KeyRound />
              {token === "saved" ? "密钥已保存 · 点击更换" : token ? "密钥已填写 · 点击更换" :
                local ? "输入或粘贴 API Key（本机可留空）" : "输入或粘贴 API Key"}
            </button>
          ) : (
          <div className="model-control">
            <KeyRound />
            <input
              key={JSON.stringify([draft.provider, draft.baseUrl])}
              ref={keyInput}
              id="model-key"
              type="password"
              placeholder={draft.keyRef === "demo" ? "已配置演示密钥，粘贴可替换" : local ? "本机服务可留空" : "输入或粘贴测试密钥"}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              aria-describedby="key-hint"
              aria-invalid={showErrors && !!errors.keyRef}
              onChange={({ currentTarget: field }) => edit({
                keyRef: field.value.trim() ? "demo" : field.value ? "pending" : "none",
              })}
            />
          </div>
          )}
          {showErrors && errors.keyRef && (
            <small className="error" role="alert">
              {live ? modelError("model_key_required") : errors.keyRef}
            </small>
          )}
        </div>
        <ModelPicker
          key={JSON.stringify([draft.provider, draft.format, modelsUrl, draft.keyRef, token])}
          lookup={live ? lookup : undefined}
          service={service}
          model={draft.model}
          change={(model) => edit({ model })}
          error={showErrors ? errors.model : undefined}
        />
        {live && <label className="model-diagnostics">
          <input type="checkbox" checked={diagnostics} onChange={e => {
            setDiagnostics(e.target.checked);
            setFeedback(undefined);
          }} />
          <span>允许 AI 自动分析命令错误
            <small>发送脱敏命令摘要、环境、退出码和错误类别。未找到命令时可附带识别出的查询类别。需要继续排查时也会汇报检查结果，可能产生费用。
              保存后新开的 SSH 会话使用 Bash 集成。「执行并解读」会单独发送本次筛选后的可见结果，不受此开关影响。</small>
          </span>
        </label>}
        <div className="model-actions">
          <small role="status" className="model-feedback">
            {problem ? <span className="error">{problem}</span> :
            testing ? (
              <span>{live ? "正在等待模型回复…" : "正在模拟模型请求…"}</span>
            ) : live && feedback === "tested" ? (
              <span className="success">连接成功 · 模型已回复</span>
            ) : result ? (
              result.ok ? (
                <span className="success">
                  <CircleCheck />
                  模拟通过 · {result.message}
                </span>
              ) : (
                <span className="error">
                  <CircleAlert />
                  模拟失败 · {result.message}
                </span>
              )
            ) : feedback === "saved" ? (
              <span className="success">{live ? "已保存 · 在终端输入中文或 ? 提问" : "已应用演示设置，未保存密钥。"}</span>
            ) : feedback === "checked" ? (
              <span className="success">格式检查通过，未联网。</span>
            ) : showErrors && !valid ? (
              <span className="error">请检查标记的字段。</span>
            ) : (
              live ? "测试会向所选模型发送一条简短请求。" : "模型列表与连接测试均为模拟。"
            )}
          </small>
          <button
            type="button"
            className="check-format"
            onClick={() => check("format")}
            disabled={testing}
          >
            检查配置
          </button>
          <button type="button" className="secondary" onClick={() => check("test")} disabled={testing}>
            {testing ? <LoaderCircle className="model-spin" /> : <PlugZap />}
            {testing ? "测试中…" : "测试连接"}
          </button>
          <button type="submit" className="primary" disabled={testing}>
            <CheckCheck />
            保存并使用
          </button>
        </div>
        </fieldset>
      </form>
    </section>
  );
}
