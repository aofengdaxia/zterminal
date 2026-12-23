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

const examples = {
  terminal: ["终端分屏，左边查看 Docker 容器，右边分析内存占用", "拖动标签即可分屏。边看服务状态，边向 AI 提问。"],
  files: ["文件传送，本机和远程文件列表并排显示", "本机和服务器目录左右对照。输入路径直达目标目录，拖入文件即可上传。"],
  database: ["PostgreSQL 示例库中的服务列表与左侧表结构", "浏览 MySQL 和 PostgreSQL，直接编辑表格或执行 SQL，也可以导出数据、备份和恢复。"],
  editor: ["内置编辑器打开的 Nginx 配置示例", "从文件面板打开配置或脚本。选中看不懂的几行，请 AI 解读，核对修改后再保存。"],
};
const views = document.querySelector(".switch");
views.hidden = false;
for (const button of views.children) {
  button.addEventListener("click", () => {
    for (const item of views.children) item.setAttribute("aria-pressed", String(item === button));
    const key = button.dataset.view;
    const image = document.querySelector("#screen");
    image.src = key + ".png";
    image.alt = examples[key][0];
    document.querySelector("#caption").textContent = examples[key][1];
  });
}

const dialog = document.querySelector("dialog");
if (dialog.showModal) {
  document.querySelectorAll("[data-download]").forEach(link => {
    link.setAttribute("aria-haspopup", "dialog");
    link.addEventListener("click", event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      dialog.showModal();
    });
  });
  dialog.addEventListener("click", event => {
    if (event.target === dialog && !dialog.matches(":hover")) dialog.close();
  });
}

const copy = document.querySelector("#copy");
if (navigator.clipboard?.writeText) {
  copy.hidden = false;
  copy.addEventListener("click", async () => {
    const status = document.querySelector("#feedback");
    try {
      await navigator.clipboard.writeText(document.querySelector("#prompt").textContent);
      status.textContent = "已复制";
    } catch {
      status.textContent = "请选中上面的文字复制";
    }
  });
}
