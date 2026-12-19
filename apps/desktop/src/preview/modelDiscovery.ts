import { providers, isLocalService, type ApiFormat, type ModelSettings } from "./modelSettings.ts";

// Only normalized URLs and fixture references enter this simulation. No network requests.
export type DemoService = {
  modelsUrl: string;
  format: ApiFormat;
  keyRef: ModelSettings["keyRef"];
};

export type ModelList = { models: string[]; error?: string };

function serviceFixture({ modelsUrl, format, keyRef }: DemoService) {
  const host = new URL(modelsUrl).hostname;
  const preset = providers.find((p) => p.baseUrl + "/models" === modelsUrl);

  if (keyRef === "pending") return { error: "测试密钥不能全为空格，可使用 demo" };
  if (host.endsWith(".invalid")) return { error: "连接超时，请检查地址" };
  if (host === "auth.example.com" || (keyRef === "none" && !isLocalService(host)))
    return { error: "401 · 密钥认证失败" };
  if (preset && !preset.formats.includes(format)) return { error: "接口格式与服务不匹配" };

  return { host, preset };
}

const gatewayModels: Record<ApiFormat, string[]> = {
  chat: ["gpt-4.1-mini", "deepseek-chat", "qwen-plus", "kimi-k2.5"],
  responses: ["gpt-4.1-mini", "gpt-4.1", "gpt-5-mini"],
  messages: ["claude-sonnet-4-6", "claude-haiku-4-5", "claude-opus-4-6"],
};

export function discoverModels(service: DemoService): ModelList {
  const result = serviceFixture(service);
  if ("error" in result) return { models: [], error: result.error };
  if (result.host === "manual.example.com") return { models: [], error: "服务未提供列表，可手动输入" };
  if (result.host === "empty.example.com") return { models: [] };
  return { models: result.preset?.models ?? gatewayModels[service.format] };
}

// Test the selected ID independently. A gateway may accept aliases without publishing a list.
export function testModel(service: DemoService, model: string) {
  const id = model.trim();
  if (!id || /\s/.test(id)) return { ok: false, message: "请填写有效的模型 ID" };
  const result = serviceFixture(service);
  if ("error" in result) return { ok: false, message: result.error };
  if (id === "team-private") return { ok: false, message: "403 · 无权使用该模型" };
  if (id === "missing-model") return { ok: false, message: "404 · 未找到模型，请检查模型 ID" };
  return { ok: true, message: "模型已回复「OK」" };
}
