import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createPage, visit, databasePage, menu } from "./fixtures.mjs";

test("Mac titlebar reserves native controls and keeps a window drag area when tabs overflow", async t => {
  const page = await databasePage(t);
  const config = async file => JSON.parse(await readFile(new URL("../../src-tauri/" + file, import.meta.url), "utf8")).app;
  const base = await config("tauri.conf.json");
  const mac = await config("tauri.macos.conf.json");
  const [main] = mac.windows;
  // Platform overrides replace the entire window array in Tauri.
  for (const [key, value] of Object.entries(base.windows[0])) assert.deepEqual(main[key], value);
  assert.equal(main.titleBarStyle, "Overlay");
  assert.ok(main.hiddenTitle && main.decorations);
  const bar = page.locator(".tabs");
  const box = selector => bar.locator(selector).boundingBox();
  const check = async width => {
    await page.setViewportSize({ width, height: main.minHeight });
    const logo = await box(".app-logo[data-tauri-drag-region]");
    const rail = await box(".tab-scroll");
    const free = await box(".spacer[data-tauri-drag-region]");
    const menu = await box(".app-menu");
    assert.ok(logo.x >= main.trafficLightPosition.x + 68);
    assert.ok(rail.x >= logo.x + logo.width);
    assert.ok(free.width >= 40 && free.height >= 40 && free.x >= rail.x + rail.width);
    assert.ok(menu.x + menu.width <= width);
    assert.equal(await bar.locator("button[data-tauri-drag-region], .tab [data-tauri-drag-region]").count(), 0);
    assert.equal(await bar.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(25, 27, 36)");
    return logo;
  };
  const wide = await check(main.width);
  const narrow = await check(main.minWidth);
  assert.equal(wide.y + wide.height / 2, narrow.y + narrow.height / 2);
  for (let i = 0; i < 4; i++) {
    await page.getByTitle("新建标签", {exact:true}).click();
    await page.getByRole("button", {name:"本地终端",exact:true}).click();
    await page.locator(".pane.current .live-footer").getByText("已连接").waitFor();
  }
  await page.getByTitle("较早的标签").waitFor();
  assert.deepEqual(await check(main.minWidth), narrow);
  const previous = await bar.locator(".tab-scroll").evaluate(el => el.scrollLeft);
  assert.ok(previous > 0);
  await page.getByTitle("较早的标签").click();
  await page.waitForFunction(x => document.querySelector(".tab-scroll").scrollLeft < x, previous);
  await bar.locator(".tab-name").first().click();
  await menu(page, "帮助");
  await bar.locator(".tab.active").getByText("帮助").waitFor();
});

for (const [agent, shortcut, label] of [
  ["Macintosh", "Meta+k", "⌘ K"],
  ["Linux", "Control+Shift+t", "Ctrl Shift T"],
  ["Windows NT 10.0", "Control+Shift+t", "Ctrl Shift T"],
]) {
  test(agent + " opens the new tab chooser from xterm and leaves Ctrl+K with the shell", async t => {
    const page = await createPage(t);
    await page.addInitScript(agent => {
      Object.defineProperty(navigator, "userAgent", {value:agent});
      window.isTauri = true;
      window.input = [];
      let ready = false;
      window.__TAURI_INTERNALS__ = {invoke:async(cmd, {frame}={}) => {
        if (cmd==="open_terminal") return {id:1, tag:null};
        if (cmd==="terminal_read") {
          if (ready) return new Promise(()=>{});
          ready = true;
          return {kind:"ready"};
        }
        if (cmd==="terminal_input" && frame.op==="data") window.input.push(...frame.bytes);
        if (cmd==="mac_model") return {kind:"settings", diagnostics:false};
        if (cmd==="mac_hosts" || cmd==="manage_hosts") return {kind:"hosts",hosts:[]};
      }};
    },agent);
    const windows = agent.startsWith("Windows");
    await visit(page, windows ? "http://tauri.localhost" : "http://zt.invalid", !windows);
    await page.locator(".live-footer").getByText("已连接").waitFor();
    assert.equal(await page.locator(".tabs[data-tauri-drag-region]").count(), agent === "Macintosh" ? 1 : 0);
    const chooser = page.getByRole("dialog",{name:"新建标签"});
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.press("Control+k");
    await page.waitForFunction(() => window.input.length > 0);
    assert.equal(await chooser.count(),0);
    await page.keyboard.press(shortcut);
    await chooser.waitFor();
    assert.equal(await page.locator(".tab-name").count(),1);
    await page.keyboard.press("Escape");
    await chooser.waitFor({state:"detached"});
    assert.deepEqual(await page.evaluate(()=>window.input),[11]);
    await page.waitForFunction(()=>document.activeElement?.classList.contains("xterm-helper-textarea"));
    await page.keyboard.press("Enter");
    await page.waitForFunction(()=>window.input.length>1);
    assert.deepEqual(await page.evaluate(()=>window.input),[11,13]);
    await page.getByTitle("工作区菜单").click();
    assert.equal(await page.locator(".menu-popup button").filter({hasText:"新建标签"}).locator("kbd").innerText(),label);
    await page.locator(".menu-popup").getByText("帮助",{exact:true}).click();
    assert.equal(await page.locator(".key-row").filter({hasText:"新建标签"}).locator("kbd").innerText(),label);
  });
}
