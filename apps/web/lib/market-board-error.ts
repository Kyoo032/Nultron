import { friendlyMarketError, MarketRequestError, type MarketBoard } from "./market-client";

export const MARKET_UNAVAILABLE_CODE = "market_unavailable";

export type BoardFailure = { kind: "unavailable" } | { kind: "message"; text: string };

export type BoardDegradedState = {
  degraded: boolean;
  stale: boolean;
  fallback: boolean;
};

export function boardDegradedState(board: MarketBoard | null): BoardDegradedState {
  if (!board) {
    return { degraded: false, stale: false, fallback: false };
  }
  const stale =
    board.tickers.some((ticker) => ticker.failures.some((note) => /\bquote:\s*stale\b/i.test(note))) ||
    board.failures.some((note) => /\bserving cached\b|\bstale\b/i.test(note));
  const fallback = board.tickers.some(
    (ticker) =>
      ticker.quote?.ref.source === "tradingview" ||
      ticker.quote?.ref.source === "web" ||
      ticker.failures.some((note) => /\bquote:\s*fallback\b/i.test(note)),
  );
  return { degraded: stale || fallback, stale, fallback };
}

export function boardFailureOf(error: unknown): BoardFailure {
  if (error instanceof MarketRequestError && error.code === MARKET_UNAVAILABLE_CODE) {
    return { kind: "unavailable" };
  }
  const message = error instanceof Error ? error.message : "Could not load the watchlist";
  return { kind: "message", text: friendlyMarketError(message) };
}
