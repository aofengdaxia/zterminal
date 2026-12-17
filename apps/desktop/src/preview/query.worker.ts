import initSqlJs from "sql.js";
import wasm from "sql.js/dist/sql-wasm-browser.wasm?url&inline";
import { querySample, type QueryRequest } from "./query";

// Both the HTML download and the desktop build carry the engine locally.
self.onmessage = async ({ data }: MessageEvent<QueryRequest>) => {
  try {
    const bytes = Uint8Array.from(atob(wasm.split(",")[1]), (c) => c.charCodeAt(0));
    const SQL = await initSqlJs({ wasmBinary: bytes.buffer });
    self.postMessage(querySample(SQL, data));
  } catch {
    self.postMessage({ error: "无法启动本地示例库，请检查浏览器是否支持 WebAssembly。" });
  }
};
