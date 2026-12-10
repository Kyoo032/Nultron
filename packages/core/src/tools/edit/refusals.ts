export const EDIT_REFUSAL_CODES = [
  "turn_cap_exceeded",
  "price_unknown",
  "cost_confirmation_required",
  "spend_quota_exceeded",
  "confirm_required",
  "still_unsupported",
  "asr_unavailable",
  "review_required",
] as const;

export type EditRefusalCode = (typeof EDIT_REFUSAL_CODES)[number];

export type EditToolRefusal = {
  success: false;
  refused: EditRefusalCode;
  message?: string;
  /** The priced cost of the refused job, when the price table has one. */
  estimateUsd?: number;
  /** The proposal card created for a spend refusal the owner can approve. */
  plan?: unknown;
};

export function editToolRefusal(refused: EditRefusalCode, message?: string): EditToolRefusal {
  return message ? { success: false, refused, message } : { success: false, refused };
}
