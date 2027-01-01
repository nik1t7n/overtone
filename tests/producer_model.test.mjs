import assert from "node:assert/strict";
import test from "node:test";
import { modelChoice } from "../web/studio/producer_model.js";

test("a blank field or pinned model follows the server", () => {
  const info = { ready: true, provider: "openai" };
  assert.equal(modelChoice(info, "  "), undefined);
  assert.equal(modelChoice({ ...info, modelLocked: true }, "saved"), undefined);
  assert.equal(modelChoice({ ...info, ready: false }, "saved"), undefined);
});

test("model overrides stay paired with the active provider", () => {
  const info = { ready: true, provider: "claude-cli" };
  assert.deepEqual(modelChoice(info, " sonnet "), { provider: "claude-cli", model: "sonnet" });
});

test("saved IDs are provider-specific and clearing one restores the default", async t => {
  const { setupProducerModel } = await import("../web/studio/producer_model.js");
  const entries = new Map();
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => entries.get(key),
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  } });
  t.after(() => {
    if (oldStorage) Object.defineProperty(globalThis, "localStorage", oldStorage);
    else delete globalThis.localStorage;
  });
  const input = {};
  const row = { querySelector: selector => selector === "input" ? input : {} };
  const use = provider => setupProducerModel(row, { llm: { provider, ready: true } });
  await use("openai");
  input.value = "local-chat";
  input.oninput();
  assert.equal((await use("codex-cli"))(), undefined);
  const current = await use("openai");
  assert.deepEqual(current(), { provider: "openai", model: "local-chat" });
  input.value = "";
  input.oninput();
  assert.equal((await use("openai"))(), undefined);
});
