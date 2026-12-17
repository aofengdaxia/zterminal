import { useEffect, useState } from "react";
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

// Keep only a prefix of the demonstration code in this field, never arbitrary input.
function DemoKey({
  value,
  change,
  invalid,
  local,
}: {
  value: ModelSettings["keyRef"];
  change: (value: ModelSettings["keyRef"]) => void;
  invalid: boolean;
  local: boolean;
}) {
  const [prefix, setPrefix] = useState("");
  return (
    <input
      id="model-key"
      type="password"
      value={value === "demo" ? "demo" : value === "pending" ? prefix : ""}
      maxLength={4}
      placeholder={local ? "本机服务可留空" : "输入 demo"}
      spellCheck={false}
      autoCapitalize="none"
      autoComplete="off"
      aria-describedby="key-hint"
      aria-invalid={invalid}
      onChange={(e) => {
        const text = e.target.value.toLowerCase();
        const input = "demo".startsWith(text) ? text : "";
        setPrefix(input === "demo" ? "" : input);
        change(input === "demo" ? "demo" : input ? "pending" : "none");
      }}
    />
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
  const [draft, setDraft] = useState(() => settings ?? defaultModel());
  const [feedback, setFeedback] = useState<Feedback>();
  const { formats, baseUrl: defaultAddress } = providerFor(draft.provider);
  const { errors, local, endpoint, modelsUrl, valid } = checkModel(draft);
  const service =
    modelsUrl && !errors.keyRef ? { modelsUrl, format: draft.format, keyRef: draft.keyRef } : undefined;
  const testing = feedback === "testing";
  const result = feedback === "tested" && service ? testModel(service, draft.model) : undefined;
  const showErrors = feedback === "invalid";

  useEffect(() => {
    if (!testing) return;
    const timer = setTimeout(() => setFeedback((state) => (state === "testing" ? "tested" : state)), 720);
    return () => clearTimeout(timer);
  }, [testing]);

  function edit(patch: Partial<ModelSettings>) {
    setDraft({ ...draft, ...patch });
    setFeedback(showErrors ? "invalid" : undefined);
  }
  function choose(provider: string) {
    setDraft(defaultModel(provider));
    setFeedback(undefined);
  }
  function check(action: "save" | "format" | "test") {
    const next = applyModel(draft);
    if (!next) {
      setFeedback("invalid");
      return;
    }
    if (action === "save") {
      change(next);
      setDraft(next);
    }
    setFeedback(action === "save" ? "saved" : action === "test" ? "testing" : "checked");
  }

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
      <form
        className="model-form"
        autoComplete="off"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          check("save");
        }}
      >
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
            <small id="key-hint">{local ? "本机服务可留空" : "演示请填 demo"}，请勿输入真实密钥</small>
          </div>
          <div className="model-control">
            <KeyRound />
            <DemoKey
              value={draft.keyRef}
              change={(keyRef) => edit({ keyRef })}
              invalid={showErrors && !!errors.keyRef}
              local={local}
            />
          </div>
          {showErrors && errors.keyRef && (
            <small className="error" role="alert">
              {errors.keyRef}
            </small>
          )}
        </div>
        <ModelPicker
          key={JSON.stringify([draft.provider, draft.format, modelsUrl, draft.keyRef])}
          service={service}
          model={draft.model}
          change={(model) => edit({ model })}
          error={showErrors ? errors.model : undefined}
        />
        <div className="model-actions">
          <small role="status" className="model-feedback">
            {testing ? (
              <span>正在模拟模型请求…</span>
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
              <span className="success">已应用，下一次提问生效。</span>
            ) : feedback === "checked" ? (
              <span className="success">格式检查通过，未联网。</span>
            ) : showErrors && !valid ? (
              <span className="error">请检查标记的字段。</span>
            ) : (
              "模型列表与连接测试均为模拟。"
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
      </form>
    </section>
  );
}
