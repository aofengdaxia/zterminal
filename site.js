// A single set of smooth contours, painted once behind the product preview.
const waves = document.querySelector("#waves");
for (let i = 0; i < 54; i++) {
  const t = i / 53;
  const path = document.createElementNS(waves.namespaceURI, "path");
  path.setAttribute("d", `M-20 ${145 + 435*t}
    C270 ${165 + 160*t} 265 ${540 - 360*t} 530 ${503 - 28*t}
    S995 ${570 + 70*t} 1200 ${360 + 139*t}
    S1480 ${445 - 240*t} 1620 ${126 + 475*t}`);
  path.setAttribute("opacity", String(.11 + .28 * Math.sin(t * Math.PI)));
  waves.append(path);
}

const descriptions = {
  terminal: "终端分屏，左边查看 Docker 容器，右边分析内存占用",
  files: "文件传送，本机和远程文件列表并排显示",
  database: "PostgreSQL 示例库中的服务列表与左侧表结构",
  editor: "内置编辑器打开的 Nginx 配置示例",
};
const screenImage = document.querySelector("#screen");
const views = document.querySelectorAll("[data-view]");
for (const button of views) {
  button.disabled = false;
  button.addEventListener("click", () => {
    for (const item of views) item.setAttribute("aria-pressed", String(item === button));
    const key = button.dataset.view;
    screenImage.src = key + ".png";
    screenImage.alt = descriptions[key];
  });
}

const copy = document.querySelector("#copy");
if (navigator.clipboard?.writeText) {
  copy.hidden = false;
  let clearFeedback;
  copy.addEventListener("click", async () => {
    const status = document.querySelector("#feedback");
    try {
      await navigator.clipboard.writeText(document.querySelector("#prompt").textContent);
      status.textContent = "提问已复制";
    } catch {
      status.textContent = "请选中提问文字手动复制";
    }
    clearTimeout(clearFeedback);
    clearFeedback = setTimeout(() => { status.textContent = ""; }, 3500);
  });
}

// Keep each download a direct Release link. A Star is always optional.
for (const link of document.querySelectorAll(".package")) {
  link.addEventListener("click", () => {
    document.querySelector("#thanks").textContent = "感谢下载！";
  });
}
