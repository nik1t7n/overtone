// Keep provider and model paired across server restarts. A blank ID follows the server.
export function modelChoice(info, value) {
  const model = value.trim();
  return info?.ready && !info.modelLocked && model ? { provider: info.provider, model } : undefined;
}

export async function setupProducerModel(row, capabilities) {
  const { llm } = await capabilities;
  if (!llm?.ready) return;
  const input = row.querySelector("input");
  const load = row.querySelector("button");
  const list = row.querySelector("datalist");
  const label = row.querySelector("label");
  const status = row.querySelector('[role="status"]');
  const key = "overtone.producer.model." + llm.provider;

  label.textContent = llm.provider;
  row.hidden = false;
  if (llm.modelLocked) {
    input.value = llm.model;
    input.disabled = true;
    status.textContent = "Model set by the server";
    return;
  }

  input.placeholder = "Default: " + (llm.model || "CLI choice");
  try { input.value = localStorage.getItem(key) || ""; } catch {}
  input.oninput = () => {
    try {
      if (input.value.trim()) localStorage.setItem(key, input.value.trim());
      else localStorage.removeItem(key);
    } catch { status.textContent = "Choice applies to this tab only"; }
  };
  if (llm.provider === "openai") {
    load.hidden = false;
    load.onclick = async () => {
      load.disabled = true;
      status.textContent = "Loading models...";
      try {
        const response = await fetch("/api/vibe/models");
        if (!response.ok) throw new Error();
        const { models } = await response.json();
        if (!models.length) throw new Error();
        list.replaceChildren(...models.map(id => new Option(id, id)));
        status.textContent = "Choose a chat model or enter an ID";
        input.focus();
        input.select();
      } catch {
        status.textContent = "List unavailable. Enter a model ID.";
      } finally {
        load.disabled = false;
      }
    };
  }
  return () => modelChoice(llm, input.value);
}
