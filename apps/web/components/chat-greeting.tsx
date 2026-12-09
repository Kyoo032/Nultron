"use client";

import { type CSSProperties, useEffect, useReducer, useState } from "react";
import "./agent-harness.css";
import { ChatKeyStatus } from "@/components/chat-key-status";
import { Confetti } from "@/components/confetti";
import { NultronMascot } from "@/components/nultron/nultron-mascot";
import { warmMascot } from "@/components/nultron/nx-warm";
import { INITIAL_HERO_MOOD, moodState, reduceHeroMood } from "@/lib/hero-mood";
import { t } from "@/lib/i18n";
import { HERO_NEXT } from "@/lib/mascot-triggers";
import { Link } from "@/lib/nav";
import { assistantNameOf, useProductBrand } from "@/lib/product-brand";
import { useDeskNeedsKey } from "@/lib/use-desk-needs-key";

export const CHAT_IDEAS = ["plan", "summarise", "rewrite", "decide"] as const;
type ChatIdeaId = (typeof CHAT_IDEAS)[number];

/** How long the mascot celebrates after a click before settling back to idle (~1.4 s). */
const CHEER_MS = 1400;
const CONFETTI_MS = 1600;

function IdeaChipIcon({ id }: { id: ChatIdeaId }) {
  if (id === "plan") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M9 6h11M9 12h11M9 18h11" />
        <path d="M4 6l1.5 1.5L8 5" />
        <path d="M4 16l1.5 1.5L8 15" />
        <circle cx="5.5" cy="12" r="1" />
      </svg>
    );
  }
  if (id === "summarise") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M4 7h16M4 12h10M4 17h13" />
        <path d="M17 12l2.5 2.5L22 12" />
      </svg>
    );
  }
  if (id === "rewrite") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M12 3v18" />
      <path d="M5 7h14M5 17h14" />
      <path d="M8 7l-3 5h6zM16 17l3-5h-6z" />
    </svg>
  );
}

/**
 * Clean single-viewport empty state for Chat: centered interactive mascot (`wave` on hover,
 * `celebrating` ~1.4 s on click), friendly greeting, connection status dot, and quiet team link.
 * Designed so the greeting + composer + 4 idea chips fit comfortably on 1440×900 and 390×844
 * without vertical scrolling.
 */
export function ChatGreeting() {
  const brand = useProductBrand();
  const needsKey = useDeskNeedsKey();
  const [mood, dispatch] = useReducer(reduceHeroMood, INITIAL_HERO_MOOD);
  const [burst, setBurst] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a second tap increments `burst` and re-arms the settle timer
  useEffect(() => {
    if (!mood.celebrating) {
      return;
    }
    const timer = window.setTimeout(() => dispatch("settle"), CHEER_MS);
    return () => window.clearTimeout(timer);
  }, [mood.celebrating, burst]);

  useEffect(() => {
    if (burst === 0) {
      return;
    }
    const timer = window.setTimeout(() => setBurst(0), CONFETTI_MS);
    return () => window.clearTimeout(timer);
  }, [burst]);

  const state = moodState(mood);
  const warmClips = () => warmMascot(HERO_NEXT, "full", { still: false });

  return (
    <section
      className="chat-empty-greeting enter-rise"
      data-testid="chat-empty"
      data-layout="greeting"
      data-needs-key={needsKey ? "true" : "false"}
      onPointerEnter={warmClips}
      onPointerDown={warmClips}
      onFocus={warmClips}
    >
      <div className="relative flex flex-col items-center gap-[var(--s3)]" data-testid="chat-hero" data-mode="chat">
        <button
          type="button"
          className="chat-empty-mascot-btn"
          aria-label={t("chat.empty.mascotHello")}
          data-testid="chat-hero-mascot"
          data-mood={state}
          onPointerEnter={() => dispatch("enter")}
          onPointerLeave={() => dispatch("leave")}
          onFocus={() => dispatch("enter")}
          onBlur={() => dispatch("leave")}
          onClick={() => {
            dispatch("tap");
            setBurst((count) => count + 1);
          }}
        >
          <NultronMascot state={state} variant="full" size={96} decorative next={HERO_NEXT} />
        </button>

        {burst > 0 ? (
          <div className="chat-hero-burst" aria-hidden="true">
            <Confetti key={burst} />
          </div>
        ) : null}

        <div className="chat-empty-copy">
          <p className="chat-empty-eyebrow" data-testid="chat-greeting-hello">
            {t("agents.home.greeting", { name: assistantNameOf(brand) })}
          </p>
          <h1 className="chat-empty-title">{t("chat.empty.headline")}</h1>
        </div>

        <div className="chat-empty-meta">
          <ChatKeyStatus />
          <Link href="/agents" className="chat-empty-team-link" data-testid="chat-build-team">
            {t("agents.greeting.cta")}
          </Link>
        </div>
      </div>
    </section>
  );
}

export function ChatIdeaChips({ onSuggest }: { onSuggest?: (text: string) => void }) {
  return (
    <div className="chat-idea-row">
      <ul className="chat-empty-ideas" data-testid="chat-suggestions">
        {CHAT_IDEAS.map((id, index) => (
          <li key={id}>
            <button
              type="button"
              className="chat-idea-chip"
              style={{ "--i": index } as CSSProperties}
              title={t(`chat.empty.ideas.${id}.hint`)}
              onClick={() => onSuggest?.(t(`chat.empty.ideas.${id}.prompt`))}
              data-testid="chat-suggestion"
              data-idea={id}
            >
              <span className="chat-idea-chip-ic" aria-hidden="true">
                <IdeaChipIcon id={id} />
              </span>
              <span className="chat-idea-chip-label">{t(`chat.empty.ideas.${id}.label`)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
