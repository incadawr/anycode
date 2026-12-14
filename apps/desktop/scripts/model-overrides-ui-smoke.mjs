/** GitHub #26: isolated model-settings GUI/host smoke; loopback provider fixture, no external credentials. */
import assert from "node:assert/strict";
import { buildSmokeEnv } from "./model-overrides-smoke-env.mjs";
import { launchSmokeElectron } from "./smoke-electron-launch.mjs";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectIsolatedCdp } from "./isolated-cdp.mjs";
import { createServer as createHttpServer } from "node:http";

const profile = mkdtempSync(join(tmpdir(), "anycode-model-overrides-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fixtureRequests = [];
const fixture = createHttpServer((request, response) => {
  if (request.method === "GET" && request.url === "/v1/models") {
    response.writeHead(200, {"Content-Type":"application/json"});
    response.end(JSON.stringify({data:["a", "b", "unknown", "glm-like-52", "glm-like-53"].map(id => ({id}))}));
    return;
  }
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const input = JSON.parse(body);
    const userContent = input.messages.findLast((message) => message.role === "user")?.content;
    const prompt = typeof userContent === "string" ? userContent : JSON.stringify(userContent);
    fixtureRequests.push({model:input.model, prompt, effort:input.reasoning_effort, content:userContent});
    const reply = `fixture answer: ${prompt}`;
    response.writeHead(200, {"Content-Type":"text/event-stream"});
    const base = {id:"fixture-chat", object:"chat.completion.chunk", created:0, model:input.model};
    response.write(`data: ${JSON.stringify({...base, choices:[{index:0, delta:{role:"assistant", content:reply}, finish_reason:null}]})}\n\n`);
    response.write(`data: ${JSON.stringify({...base, choices:[{index:0, delta:{}, finish_reason:"stop"}], usage:{prompt_tokens:100, completion_tokens:2, total_tokens:102}})}\n\n`);
    response.end("data: [DONE]\n\n");
  });
});
await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/v1`;
const binary = join(profile, "unavailable-engine");
writeFileSync(binary, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
const env = buildSmokeEnv(process.env, profile, 0, binary);
writeFileSync(join(profile, "settings.json"), JSON.stringify({
  version:2, provider:{activeConnectionId:"conn-smoke", custom:[{id:"custom:smoke", name:"Smoke", baseUrl:fixtureUrl, kind:"openai-compatible", models:["unknown"]}], connections:[{
    id:"conn-smoke", providerId:"custom:smoke", label:"Model overrides smoke", model:"a", models:["a","b","unknown","glm-like-52","glm-like-53"],
    modelCapabilities:{"glm-like-52":{reasoning:true, effortLevels:["off","high","max"]}, "glm-like-53":{reasoning:true, effortLevels:["low","medium","high","max"]}},
    transport:"openai-chat-completions", baseUrl:fixtureUrl, authOptional:true, imageInputOverride:"on", imageInputModel:"a",
  }]}, tools:{}, permissions:{alwaysAllow:[]}, ui:{theme:"dark"}, security:{allowWeakSecretStorage:false},
}));
const app = launchSmokeElectron(spawn, { env, detached: true });
let ws, cdp;
async function poll(fn, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(150);
  }
  throw new Error("Timed out waiting for GUI state");
}
const call = (method, params) => cdp.call(method, params);
async function evaluate(expression) {
  const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function click(text) {
  assert(await evaluate(`(() => { const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)}); if (!button) return false; button.click(); return true; })()`), `Button missing: ${text}`);
  await sleep(250);
}
try {
  cdp = await connectIsolatedCdp({ profile, env, launcher: app, wait: poll });
  ws = cdp.ws;

  await poll(() => evaluate("!!document.querySelector('.sidebar-settings')"));
  await click("Settings");
  // Vision settings use this disposable profile and the same loopback fixture.
  await evaluate("document.querySelector('#settings-tab-vision').click()");
  await poll(() => evaluate("!!document.querySelector('.vision-pane-model-select')"));
  async function visionSelect(selector, value) {
    await evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); element.value = ${JSON.stringify(value)}; element.dispatchEvent(new Event('change', {bubbles:true})); })()`);
    await sleep(150);
  }
  const visionField = `(() => [...document.querySelectorAll('.vision-pane label')].find(l => l.textContent.includes('Context window'))?.parentElement?.querySelector('input'))()`;
  async function visionInput(value) {
    await evaluate(`(() => { const element = ${visionField}; if (!element) throw new Error('Context field missing'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, ${JSON.stringify(value)}); element.dispatchEvent(new Event('input', {bubbles:true})); })()`);
    await sleep(150);
  }
  await visionSelect('.vision-pane-connection-select', 'conn-smoke');
  await visionSelect('.vision-pane-model-select', 'model:0');
  await visionInput('32000');
  await click('Save');
  await poll(() => JSON.parse(readFileSync(join(profile, 'settings.json'), 'utf8')).recognizer?.modelId === 'a');
  await visionSelect('.vision-pane-model-select', 'model:1');
  await visionInput('64000');
  await click('Save');
  await poll(() => JSON.parse(readFileSync(join(profile, 'settings.json'), 'utf8')).recognizer?.modelId === 'b');
  const visionSettings = JSON.parse(readFileSync(join(profile, 'settings.json'), 'utf8'));
  assert.equal(visionSettings.provider.connections[0].model, 'a');
  assert.equal(visionSettings.provider.connections[0].modelOverrides.a.contextWindowTokens, 32000);
  assert.equal(visionSettings.provider.connections[0].modelOverrides.b.contextWindowTokens, 64000);
  await visionInput('');
  await click('Save');
  await poll(() => JSON.parse(readFileSync(join(profile, 'settings.json'), 'utf8')).provider.connections[0].modelOverrides?.b?.contextWindowTokens === undefined);
  await visionSelect('.vision-pane-model-select', 'custom');
  assert(await evaluate("!!document.querySelector('.vision-pane-model-input')"));
  const visionShot = await call('Page.captureScreenshot', {format:'png'});
  writeFileSync(join(profile, 'vision-settings.png'), Buffer.from(visionShot.data, 'base64'));
  await visionSelect('.vision-pane-model-select', 'model:0');
  await visionInput('');
  await click('Save');
  await poll(() => JSON.parse(readFileSync(join(profile, 'settings.json'), 'utf8')).provider.connections[0].modelOverrides?.a?.contextWindowTokens === undefined);
  await click('Turn off');
  await click('Really turn off?');
  await evaluate("document.querySelector('#settings-tab-provider').click()");
  await poll(() => evaluate("!!document.querySelector('.connection-tile-menu-trigger') || !!document.querySelector('.connection-tile button[aria-haspopup=menu]')"));
  await evaluate("document.querySelector('.connection-tile button[aria-haspopup=menu]').click()");
  await click("Edit");
  await poll(() => evaluate("document.querySelector('.connection-drawer')?.open"));
  async function capture(name) {
    await sleep(250);
    const png = await call("Page.captureScreenshot", {format:"png"});
    writeFileSync(join(profile, name), Buffer.from(png.data, "base64"));
  }
  await capture("connection-dark.png");
  await click("Fetch models");
  await poll(() => evaluate("!!document.querySelector('.connection-drawer-model-popup')"));
  await capture("connection-models-dark.png");
  await evaluate("document.querySelector('[aria-label=\"Filter models\"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
  await poll(() => evaluate("!document.querySelector('.connection-drawer-model-popup')"));
  assert(await evaluate("document.querySelector('.connection-drawer').open"), "Escape must close the popup, not the drawer");
  await evaluate("document.documentElement.dataset.theme='light'");
  await capture("connection-light.png");
  await evaluate("document.documentElement.dataset.theme='dark'");
  const field = label => `(() => { const label = [...document.querySelectorAll('.connection-drawer label')].find(l => l.querySelector('.settings-field-label')?.textContent.trim().startsWith(${JSON.stringify(label)})); return label?.querySelector('input'); })()`;
  async function input(expression, value) {
    await evaluate(`(() => { const input = ${expression}; if (!input) throw new Error('Input missing'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', {bubbles:true})); })()`);
    await sleep(100);
  }
  async function select(label, value) {
    await evaluate(`(() => { const s = document.querySelector('select[aria-label=${JSON.stringify(label)}]'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
    await sleep(100);
  }
  async function pickModel(id) {
    await click("Fetch models");
    await poll(() => evaluate("!!document.querySelector('.connection-drawer-model-popup')"));
    const exists = await evaluate(`!![...document.querySelectorAll('.connection-drawer-popup-row button')].find(b => b.getAttribute('aria-label') === ${JSON.stringify(`Set ${id} as default`)})`);
    if (!exists) {
      await input("document.querySelector('[aria-label=\"Manual model ID\"]')", id);
      await click("Add");
    }
    await evaluate(`[...document.querySelectorAll('.connection-drawer-popup-row button')].find(b => b.getAttribute('aria-label') === ${JSON.stringify(`Set ${id} as default`)}).click()`);
    await poll(() => evaluate("!document.querySelector('.connection-drawer-model-popup .connection-drawer-model-heading:last-child button').disabled"));
    await evaluate("document.querySelector('.connection-drawer-model-popup .connection-drawer-model-heading:last-child button').click()");
    await sleep(200);
  }
  await evaluate("document.querySelector('.connection-drawer-advanced').open = true");
  await input(field("Context window"), "128000");
  await select("Reasoning support", "on");
  await evaluate(`document.querySelectorAll('fieldset input[type="checkbox"]')[1].click()`);
  await evaluate(`document.querySelectorAll('fieldset input[type="checkbox"]')[3].click()`);
  await select("Reasoning effort", "high");
  await click("Save");
  await poll(() => JSON.parse(readFileSync(join(profile, "settings.json"), "utf8")).provider.connections[0].modelOverrides?.a?.contextWindowTokens === 128000);
  await pickModel("b");
  assert.equal(await evaluate(`${field("Context window")}.value`), "");
  await input(field("Context window"), "64000");
  await select("Reasoning support", "on");
  await select("Reasoning effort", "low");
  await click("Save");
  await poll(() => JSON.parse(readFileSync(join(profile, "settings.json"), "utf8")).provider.connections[0].modelOverrides?.b?.contextWindowTokens === 64000);
  await pickModel("a");
  assert.equal(await evaluate(`${field("Context window")}.value`), "128000");
  assert.equal(await evaluate("document.querySelector('select[aria-label=\"Reasoning effort\"]').value"), "high");
  await evaluate(`${field("Context window")}.scrollIntoView({block:"center"})`);
  await sleep(400);
  const png = await call("Page.captureScreenshot", {format:"png"});
  writeFileSync(join(profile, "model-a-settings.png"), Buffer.from(png.data, "base64"));
  await click("Save");
  await click("Cancel");
  await evaluate("document.querySelector('.settings-dialog').dispatchEvent(new Event('cancel', {cancelable:true}))");
  await call("Page.reload", {});
  await poll(() => evaluate("!!document.querySelector('.sidebar-settings')"));
  const saved = JSON.parse(readFileSync(join(profile, "settings.json"), "utf8")).provider.connections[0];
  assert.deepEqual(saved.modelOverrides, { a: {imageInput:"on", contextWindowTokens:128000, reasoningSupported:true, reasoningEffort:"high", effortLevels:["low","high"]}, b:{contextWindowTokens:64000, reasoningSupported:true, reasoningEffort:"low"} });
  assert(!Object.hasOwn(saved, "contextWindowTokens"));
  assert(!Object.hasOwn(saved, "contextWindowModel"));
  const info = await poll(() => existsSync(join(profile, "automation.json")) && JSON.parse(readFileSync(join(profile, "automation.json"), "utf8")));
  async function api(path, method = "GET", body) {
    const {ok, result} = await cdp.automation(info, path, method, body);
    assert(ok, JSON.stringify(result));
    return result;
  }
  const tab = await evaluate(`window.anycode.createTab({kind:'new', workspace:${JSON.stringify(profile)}})`);
  assert(tab.ok, JSON.stringify(tab));
  const pill = async () => {
    try { return await api(`/tabs/${tab.tabId}/model-pill`); }
    catch { return {ok:false}; }
  };
  await poll(async () => { const p = await pill(); return p.ok && p.currentModel === "a" && p.currentEffort === "high"; }, 30000);
  await api(`/tabs/${tab.tabId}/model-pill/pick`, "POST", {kind:"effort", value:"high"});
  let turnSequence = 0;
  async function turn(model, budget, expectedEffort = model === "a" ? "high" : model === "b" ? "low" : undefined) {
    const text = `smoke-${model}-${++turnSequence}`;
    const reply = `fixture answer: ${text}`;
    const requestCount = fixtureRequests.length;
    await api(`/tabs/${tab.tabId}/prompt`, "POST", {text});
    const waited = await api("/wait", "POST", {tabId:tab.tabId, until:{transcriptIncludes:reply, turnStatus:"idle"}, timeoutMs:15000});
    assert(waited.matched, `Turn did not finish: ${model}`);
    const state = await poll(async () => {
      const next = (await api(`/state/${tab.tabId}`)).snapshot.states[tab.tabId];
      return next.model === model && next.contextUsage?.budgetTokens === budget && next.turn.status === "idle" ? next : null;
    });
    assert.equal(state.contextUsage.budgetTokens, budget, `Wrong context budget for ${model}`);
    const request = fixtureRequests.slice(requestCount).find((entry) => entry.prompt === text);
    assert(request, `Fixture received no new request for ${text}`);
    assert.equal(request.model, model);
    assert.equal(request.effort, expectedEffort, `Wrong wire reasoning effort for ${text}`);
  }
  await turn("a", 104000);
  const imagePath = join(profile, "pixel.png");
  writeFileSync(imagePath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  await call("DOM.getDocument", {});
  const remote = await call("Runtime.evaluate", {expression:"document.querySelector('.composer-file-input')"});
  const imageNode = await call("DOM.requestNode", {objectId:remote.result.objectId});
  await call("DOM.setFileInputFiles", {files:[imagePath], nodeId:imageNode.nodeId});
  await evaluate("document.querySelector('.composer-file-input').dispatchEvent(new Event('change', {bubbles:true}))");
  await poll(() => evaluate("!!document.querySelector('.composer-image-pill-name')"));
  await evaluate(`(() => { const input = document.querySelector('.composer-textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'image smoke'); input.dispatchEvent(new Event('input', {bubbles:true})); })()`);
  await poll(() => evaluate("!document.querySelector('.composer-send').disabled"));
  await evaluate("document.querySelector('.composer-send').click()");
  const imageRequest = await poll(() => fixtureRequests.find((request) => Array.isArray(request.content) && request.content.some((part) => part.type === "image_url")), 15000);
  assert.equal(imageRequest.model, "a");
  assert.equal(imageRequest.effort, "high");
  await poll(async () => (await api(`/state/${tab.tabId}`)).snapshot.states[tab.tabId].turn.status === "idle");
  await api(`/tabs/${tab.tabId}/model-pill/pick`, "POST", {kind:"model", value:"b"});
  await poll(async () => { const p = await pill(); return p.currentModel === "b" && p.currentEffort === "low"; });
  await turn("b", 40000);
  await api(`/tabs/${tab.tabId}/model-pill/pick`, "POST", {kind:"model", value:"a"});
  await poll(async () => { const p = await pill(); return p.currentModel === "a" && p.currentEffort === "high"; });
  await turn("a", 104000);
  await api(`/tabs/${tab.tabId}/model-pill/pick`, "POST", {kind:"model", value:"unknown"});
  await poll(async () => (await pill()).currentModel === "unknown");
  await turn("unknown", 2048);
  // Simulate another tab choosing A as the connection default while this host runs unknown.
  assert((await evaluate("window.anycode.settings.connectionUpdate({id:'conn-smoke', model:'a'})")).ok);
  const beforeShortcut = JSON.parse(readFileSync(join(profile, "settings.json"), "utf8")).provider.connections[0];
  assert.equal(beforeShortcut.model, "a");
  assert.equal(beforeShortcut.modelOverrides.a.imageInput, "on");
  await api(`/tabs/${tab.tabId}/ctx-popover/open`, "POST", {open:true});
  await poll(() => evaluate("!!document.querySelector('.ctx-popover-assumed')"));
  assert(await evaluate("document.querySelector('.ctx-popover-assumed').textContent.includes('output reserve: 2K')"));
  await click("Set context window");
  await poll(() => evaluate("document.querySelector('.connection-drawer')?.open && document.activeElement?.type === 'number'"));
  assert(await evaluate("document.querySelector('.connection-drawer').textContent.includes('Model: unknown')"));
  assert(await evaluate("document.querySelector('input[list=connection-drawer-model-suggestions]') === null"));
  assert.equal(await evaluate(`${field("Context window")}.value`), "");
  const shortcut = await call("Page.captureScreenshot", {format:"png"});
  writeFileSync(join(profile, "context-window-shortcut.png"), Buffer.from(shortcut.data, "base64"));
  await input(field("Context window"), "96000");
  await click("Save");
  await poll(() => evaluate("!document.querySelector('.connection-drawer')"));
  const afterShortcut = JSON.parse(readFileSync(join(profile, "settings.json"), "utf8")).provider.connections[0];
  assert.deepEqual(afterShortcut, {...beforeShortcut, modelOverrides:{...beforeShortcut.modelOverrides, unknown:{contextWindowTokens:96000}}});
  // Same host, same current model: next turn uses the saved window without a restart.
  await turn("unknown", 72000);
  // B was already visited and cached; a later saved effort/window must replace that cache.
  assert((await evaluate("window.anycode.settings.connectionUpdate({id:'conn-smoke', modelOverrideModel:'b', contextWindowTokens:88000, reasoningEffort:'high'})")).ok);
  await api(`/tabs/${tab.tabId}/model-pill/pick`, "POST", {kind:"model", value:"b"});
  await poll(async () => (await pill()).currentModel === "b" && (await pill()).currentEffort === "high");
  await turn("b", 64000, "high");
  await api(`/tabs/${tab.tabId}/model-pill/pick`, "POST", {kind:"model", value:"a"});
  await poll(async () => (await pill()).currentModel === "a");
  await turn("a", 104000);
  await api(`/tabs/${tab.tabId}/model-pill/pick`, "POST", {kind:"model", value:"b"});
  await poll(async () => (await pill()).currentModel === "b" && (await pill()).currentEffort === "high");
  // Editing the boot model also replaces its settings-derived env value on the next turn.
  await api(`/tabs/${tab.tabId}/model-pill/pick`, "POST", {kind:"model", value:"a"});
  await poll(async () => (await pill()).currentModel === "a");
  assert((await evaluate("window.anycode.settings.connectionUpdate({id:'conn-smoke', modelOverrideModel:'a', contextWindowTokens:112000, reasoningEffort:'low'})")).ok);
  await turn("a", 88000, "low");
  assert.equal((await pill()).currentEffort, "low");
  // Exercise an initially displayed, unsaved off value through the real picker.
  assert((await evaluate("window.anycode.settings.connectionUpdate({id:'conn-smoke', model:'glm-like-52'})")).ok);
  assert((await evaluate("window.anycode.settings.connectionUpdate({id:'conn-smoke', modelOverrideModel:'glm-like-53', reasoningEffort:'off'})")).ok);
  const effortTab = await evaluate(`window.anycode.createTab({kind:'new', workspace:${JSON.stringify(profile)}})`);
  assert(effortTab.ok);
  await api(`/tabs/${effortTab.tabId}/select`, "POST", {});
  const effortPath = `/tabs/${effortTab.tabId}/model-pill`;
  await poll(async () => { const p = await api(effortPath); return p.currentModel === "glm-like-52" && p.currentEffort === "off"; });
  assert.equal(JSON.parse(readFileSync(join(profile, "settings.json"), "utf8")).provider.connections[0].modelOverrides?.["glm-like-52"]?.reasoningEffort, undefined);
  await api(`${effortPath}/pick`, "POST", {kind:"effort", value:"off"});
  await poll(() => JSON.parse(readFileSync(join(profile, "settings.json"), "utf8")).provider.connections[0].modelOverrides?.["glm-like-52"]?.reasoningEffort === "off");
  await call("Page.reload", {});
  await poll(() => evaluate("!!document.querySelector('.sidebar-settings')"));
  const reloaded = await evaluate(`window.anycode.createTab({kind:'new', workspace:${JSON.stringify(profile)}})`);
  assert(reloaded.ok);
  await poll(async () => { try { return (await api(`/tabs/${reloaded.tabId}/select`, "POST", {})).ok; } catch { return false; } });
  const reloadedPath = `/tabs/${reloaded.tabId}/model-pill`;
  await poll(async () => { try { const p = await api(reloadedPath); return p.currentModel === "glm-like-52" && p.currentEffort === "off"; } catch { return false; } });
  await api(`${reloadedPath}/pick`, "POST", {kind:"model", value:"glm-like-53"});
  await poll(async () => (await api(reloadedPath)).currentEffort === "low");
  await poll(() => evaluate("document.querySelector('.notice-stack .ak-toast__text')?.textContent.includes('glm-like-53 reasoning effort adjusted to low')"));
  const adjustment = await call("Page.captureScreenshot", {format:"png"});
  writeFileSync(join(profile, "effort-adjustment.png"), Buffer.from(adjustment.data, "base64"));
  await api(`${reloadedPath}/pick`, "POST", {kind:"open"});
  await evaluate("document.querySelector('.start-model-effort-row').click()");
  await poll(() => evaluate("document.querySelector('[role=menuitemradio][data-effort=low]')?.getAttribute('aria-checked') === 'true'"));
  const checked = await call("Page.captureScreenshot", {format:"png"});
  writeFileSync(join(profile, "effort-checkmark.png"), Buffer.from(checked.data, "base64"));
  await evaluate("document.querySelector('[role=menuitemradio][data-effort=low]').closest('[role=menu]').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))");
  const prompt = "effort-fallback-smoke";
  await api(`/tabs/${reloaded.tabId}/prompt`, "POST", {text:prompt});
  const waitedEffort = await api("/wait", "POST", {tabId:reloaded.tabId, until:{transcriptIncludes:`fixture answer: ${prompt}`, turnStatus:"idle"}, timeoutMs:15000});
  assert(waitedEffort.matched);
  writeFileSync(join(profile, "fixture-requests.json"), JSON.stringify(fixtureRequests, null, 2));
  assert(fixtureRequests.some((entry) => entry.prompt === prompt && entry.model === "glm-like-53" && entry.effort === "low"));
  await api(`${reloadedPath}/pick`, "POST", {kind:"model", value:"glm-like-52"});
  await poll(async () => (await api(reloadedPath)).currentEffort === "off");
  writeFileSync(join(profile, "fixture-requests.json"), JSON.stringify(fixtureRequests, null, 2));
  console.log(`PASS: live window/effort edits without restart, cached-model switches, settings-derived env refresh, and a context shortcut that preserves the connection default and image override. Evidence: ${profile}`);

} finally {
  if (ws?.readyState === WebSocket.OPEN) await call("Browser.close", {}).catch(() => {});
  ws?.close();
  await sleep(500);
  if (app.exitCode === null && app.signalCode === null) try { process.kill(-app.pid, "SIGTERM"); } catch {}
  await new Promise((resolve) => fixture.close(resolve));
}
