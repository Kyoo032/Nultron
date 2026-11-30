import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MarketBoard } from "@/components/market-board";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { OFFLINE_HINT } from "./market-client";

const BASE = { board: null, loading: false, tickers: ["MU"], onRefresh: () => {} };

describe("MarketBoard failure notice", () => {
  beforeEach(() => {
    applyLocale("en");
  });

  afterEach(() => {
    resetLocaleForTests();
  });

  it("draws the unavailable copy and a Try again button, not the generic sentence", () => {
    const html = renderToStaticMarkup(<MarketBoard {...BASE} error={{ kind: "unavailable" }} />);
    expect(html).toContain('data-testid="market-board-unavailable"');
    expect(html).toContain('data-testid="market-board-retry"');
    expect(html).toContain("Try again");
    expect(html).toContain("Price data could not be reached right now");
    expect(html).not.toContain('data-testid="market-board-error"');
    expect(html).not.toContain("The server could not complete this request.");
  });

  it("keeps the plain sentence in the error line for every other failure", () => {
    const html = renderToStaticMarkup(<MarketBoard {...BASE} error={{ kind: "message", text: OFFLINE_HINT }} />);
    expect(html).toContain('data-testid="market-board-error"');
    expect(html).toContain(OFFLINE_HINT);
    expect(html).not.toContain('data-testid="market-board-unavailable"');
  });

  it("draws no notice when there is no error", () => {
    const html = renderToStaticMarkup(<MarketBoard {...BASE} error={null} />);
    expect(html).not.toContain("market-board-unavailable");
    expect(html).not.toContain("market-board-error");
  });

  it("offers a degraded briefing CTA alongside Try again when live prices are unavailable", () => {
    const html = renderToStaticMarkup(
      <MarketBoard {...BASE} error={{ kind: "unavailable" }} onRunDegraded={() => {}} />,
    );
    expect(html).toContain('data-testid="market-board-degraded-run"');
    expect(html).toContain("Run briefing without live prices");
  });

  it("renders a stale-data banner when the board serves cached stale quotes", () => {
    const staleBoard = {
      tickers: [
        {
          symbol: { input: "MU", yahoo: "MU", tradingview: "NASDAQ:MU", name: "Micron", exchange: "NMS", currency: "USD" },
          quote: {
            symbol: "MU",
            name: "Micron",
            price: 100,
            changePercent: 1,
            previousClose: 99,
            preMarketPrice: null,
            preMarketChangePercent: null,
            postMarketPrice: null,
            postMarketChangePercent: null,
            volume: 1000,
            marketCap: null,
            marketState: "REGULAR" as const,
            currency: "USD",
            exchange: "NMS",
            ref: { source: "yahoo" as const, sourceUrl: "https://finance.yahoo.com/quote/MU", observedAt: "2026-09-09T00:00:00.000Z" },
          },
          technical: null,
          history: null,
          chart: null,
          news: [],
          failures: ["quote: stale (HTTP 429)"],
        },
      ],
      clock: { runAt: "2026-09-09T03:00:00.000Z", usSession: "regular" as const, idxSession: "closed" as const, note: "" },
      failures: [],
    };
    const html = renderToStaticMarkup(<MarketBoard {...BASE} board={staleBoard} error={null} />);
    expect(html).toContain('data-testid="market-board-degraded"');
    expect(html).toContain("Showing cached quotes");
  });
});
