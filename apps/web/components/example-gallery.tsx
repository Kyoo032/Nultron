"use client";

import { useMemo, useState, type CSSProperties } from "react";
import type { LibraryEntry, LibraryMode } from "@agentforge/core/templates";
import { useLocale } from "@/lib/locale-context";
import { galleryChrome, localizedLibrary } from "@/lib/ui-copy";

type ExampleGalleryProps = {
  mode: LibraryMode;
  onSelect: (entry: LibraryEntry) => void;
};

export function ExampleGallery({ mode, onSelect }: ExampleGalleryProps) {
  const locale = useLocale();
  const entries = useMemo(() => localizedLibrary(mode, locale), [mode, locale]);
  const chrome = useMemo(() => galleryChrome(mode, locale), [mode, locale]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = entries.find((entry) => entry.exampleId === selectedId) ?? null;

  return (
    <section className="space-y-2.5" data-testid="example-gallery">
      <div>
        <h2 className="text-[length:var(--t-sm)] font-semibold text-[var(--ink)]">{chrome.title}</h2>
        <p className="mt-0.5 text-[length:var(--t-xs)] text-[var(--ink-3)]">{chrome.hint}</p>
      </div>
      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 min-[1600px]:grid-cols-4 min-[2400px]:grid-cols-5">
        {entries.map((entry, index) => {
          const isSelected = selectedId === entry.exampleId;
          return (
            <li key={entry.exampleId} className="enter-rise" style={{ "--i": index } as CSSProperties}>
              <button
                type="button"
                data-ui="card"
                data-interactive=""
                data-testid="example-card"
                data-example-id={entry.exampleId}
                aria-pressed={isSelected}
                className="w-full px-3.5 py-2.5 text-left text-[length:var(--t-sm)] font-medium text-[var(--ink)]"
                style={
                  isSelected
                    ? ({ borderColor: "var(--accent)", background: "var(--accent-soft)", color: "var(--accent-ink)" } as CSSProperties)
                    : undefined
                }
                onClick={() => {
                  setSelectedId(entry.exampleId);
                  onSelect(entry);
                }}
              >
                {entry.title}
              </button>
            </li>
          );
        })}
      </ul>
      {selected ? (
        <p className="text-[length:var(--t-sm)] text-[var(--ink-2)]" data-testid="example-result">
          {selected.resultSummary}
        </p>
      ) : null}
    </section>
  );
}
