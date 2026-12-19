export const apiFormats = {
  chat: { name: "OpenAI Chat Completions", path: "/chat/completions" },
  responses: { name: "OpenAI Responses", path: "/responses" },
  messages: { name: "Anthropic Messages", path: "/messages" },
};
export type ApiFormat = keyof typeof apiFormats;
// The preview stores one global model. "demo" means a nonblank test value was supplied.
export type ModelSettings = {
  provider: string;
  format: ApiFormat;
  baseUrl: string;
  model: string;
  keyRef: "demo" | "none" | "pending" | "configured";
};

function preset(
  id: string,
  name: string,
  baseUrl: string,
  models: string[],
  formats: ApiFormat[] = ["chat"],
) {
  return { id, name, baseUrl, models, formats };
}

// These are editable examples, not a discovery request or a guarantee of availability.
export const providers = [
  preset(
    "openai",
    "OpenAI",
    "https://api.openai.com/v1",
    ["gpt-4.1-mini", "gpt-4.1", "gpt-5-mini"],
    ["chat", "responses"],
  ),
  preset(
    "anthropic",
    "Anthropic",
    "https://api.anthropic.com/v1",
    ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
    ["messages"],
  ),
  preset("gemini", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", [
    "gemini-2.5-flash",
    "gemini-2.5-pro",
  ]),
  preset("deepseek", "DeepSeek", "https://api.deepseek.com/v1", ["deepseek-chat", "deepseek-reasoner"]),
  preset("qwen", "通义千问", "https://dashscope.aliyuncs.com/compatible-mode/v1", [
    "qwen-plus",
    "qwen-max",
    "qwen-turbo",
  ]),
  preset("kimi", "Kimi", "https://api.moonshot.cn/v1", ["kimi-k2.5", "moonshot-v1-8k"]),
  preset("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", [
    "openai/gpt-4.1-mini",
    "anthropic/claude-sonnet-4.6",
  ]),
  preset("ollama", "Ollama", "http://localhost:11434/v1", ["qwen3:8b", "llama3.2"]),
  preset("lmstudio", "LM Studio", "http://localhost:1234/v1", ["local-model"]),
  preset("custom", "自定义服务", "", [], ["chat", "responses", "messages"]),
];

export function providerFor(id: string) {
  return providers.find((provider) => provider.id === id)!;
}

export function defaultModel(id = "openai"): ModelSettings {
  const provider = providerFor(id);
  return {
    provider: id,
    format: provider.formats[0],
    baseUrl: provider.baseUrl,
    model: provider.models[0] ?? "",
    keyRef: "none",
  };
}

export function modelLabel(settings: ModelSettings) {
  return providerFor(settings.provider).name + " · " + settings.model;
}

export function isLocalService(host: string) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(host);
}

function endpointFor(base: string, format: ApiFormat) {
  const raw = base.trim();
  const invalid = { error: "请输入完整的 HTTP 或 HTTPS 服务器地址。" };
  if (!/^https?:\/\/[^/]/i.test(raw) || /[\s\\]/.test(raw) || raw.includes("://", 8)) return invalid;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid;
  }
  if (url.username || url.password || /[?#]/.test(raw))
    return { error: "地址中不能包含账号、密码、查询参数或片段。" };

  // A bare origin uses /v1. Explicit gateway prefixes are kept exactly once.
  const path = url.pathname.replace(/\/+$/, "");
  const suffix = apiFormats[format].path;
  const supplied = Object.values(apiFormats).find((f) => path.endsWith(f.path));
  if (supplied && supplied.path !== suffix)
    return { error: "地址与接口格式不匹配，请填写基础地址或切换格式。" };
  const prefix = supplied ? path.slice(0, -suffix.length) : path || "/v1";
  if (/\/v1\/v1(?:\/|$)/.test(prefix) || Object.values(apiFormats).some((f) => prefix.endsWith(f.path)))
    return { error: "地址中有重复的接口路径，请检查基础地址。" };
  const root = url.origin + prefix;
  return { url: root + suffix, modelsUrl: root + "/models", local: isLocalService(url.hostname) };
}

export function checkModel(profile: ModelSettings) {
  const errors: Partial<Record<"baseUrl" | "keyRef" | "model", string>> = {};
  const endpoint = endpointFor(profile.baseUrl, profile.format);
  if ("error" in endpoint) errors.baseUrl = endpoint.error;
  const local = "local" in endpoint && endpoint.local;
  if (profile.keyRef === "pending" || (!local && profile.keyRef === "none"))
    errors.keyRef = "请输入或粘贴非空的测试密钥。";
  if (!profile.model.trim() || /\s/.test(profile.model.trim()))
    errors.model = "请填写不含空格的模型 ID。";
  return {
    errors,
    local,
    endpoint: "url" in endpoint ? endpoint.url : undefined,
    modelsUrl: "modelsUrl" in endpoint ? endpoint.modelsUrl : undefined,
    valid: Object.keys(errors).length === 0,
  };
}

export function applyModel(draft: ModelSettings): ModelSettings | undefined {
  if (!checkModel(draft).valid) return;
  return { ...draft, baseUrl: draft.baseUrl.trim(), model: draft.model.trim() };
}
