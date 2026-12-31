import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

export interface ChatModelValidation {
  ok: boolean;
  reason?: string;
}

/** Validate a chat model ID against the static pi-ai OpenRouter catalog (offline). */
export function validateOpenRouterChatModel(modelId: string): ChatModelValidation {
  const id = modelId.trim();
  if (!id) return { ok: false, reason: "model id is empty" };
  const models = createModels();
  models.setProvider(openrouterProvider());
  const model = models.getModel("openrouter", id);
  if (!model) {
    return { ok: false, reason: `${id} is not present in the OpenRouter catalog` };
  }
  return { ok: true };
}

/** Create a Models collection with the OpenRouter provider configured. */
export function createOpenRouterModels(apiKey?: string): MutableModels {
  if (apiKey && !process.env.OPENROUTER_API_KEY) {
    process.env.OPENROUTER_API_KEY = apiKey;
  }
  const models = createModels();
  models.setProvider(openrouterProvider());
  return models;
}
