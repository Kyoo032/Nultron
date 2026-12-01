/**
 * Cost-confirmation signature helpers.
 *
 * A `409 cost_confirmation_required` banner quotes the cost of one specific combination of model
 * and generation controls. If the user changes any cost-affecting setting before clicking Confirm,
 * the quoted signature no longer matches and the confirmation must be cleared so `confirmCost: true`
 * is never sent for unquoted (potentially costlier) parameters.
 */

export type CostConfirmPrompt = {
  message: string;
  estimatedUsd?: number;
  thresholdUsd?: number;
  model?: string;
  signature: string;
  cheaperAlternative?: string | null;
};

export function videoCostSignature(input: {
  model: string;
  aspect: string;
  seconds: number;
  resolution: string;
  audio: boolean;
  hasReference: boolean;
}): string {
  return JSON.stringify([
    "video",
    input.model,
    input.aspect,
    input.seconds,
    input.resolution,
    input.audio,
    input.hasReference,
  ]);
}

export function imageCostSignature(input: {
  model: string;
  shape: string;
  quality: string;
  tier: string;
  count: number;
  format: string;
}): string {
  return JSON.stringify(["image", input.model, input.shape, input.quality, input.tier, input.count, input.format]);
}

export function musicCostSignature(input: {
  model: string;
  mode: string;
  instrumental: boolean;
}): string {
  return JSON.stringify(["music", input.model, input.mode, input.instrumental]);
}

export function editCostSignature(input: {
  sub: "image" | "video" | "storyboard";
  tier: string;
  model: string;
  seconds: number;
  resolution: string;
  audio: boolean;
  imageQuality: string;
  imageTier: string;
  imageCount: number;
  imageFormat: string;
  hasReference: boolean;
}): string {
  return JSON.stringify([
    "edit",
    input.sub,
    input.tier,
    input.model,
    input.sub === "video" ? input.seconds : 0,
    input.sub === "video" ? input.resolution : "",
    input.sub === "video" ? input.audio : false,
    input.sub === "image" ? input.imageQuality : "",
    input.sub === "image" ? input.imageTier : "",
    input.sub === "image" ? input.imageCount : 0,
    input.sub === "image" ? input.imageFormat : "",
    input.sub === "video" ? input.hasReference : false,
  ]);
}

/** Returns the confirmation prompt only when its quoted signature still matches current controls. */
export function activeCostConfirm<T extends { signature: string }>(
  prompt: T | null,
  currentSignature: string,
): T | null {
  return prompt && prompt.signature === currentSignature ? prompt : null;
}
