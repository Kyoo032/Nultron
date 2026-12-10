import { formatUsd } from "@agentforge/core/gateway";
import type { EditJob, OpCard, UnplacedItem } from "@/lib/edit-client";
import { turnSpendUsd } from "@/lib/edit-client";
import { EDIT_NEEDS_KEY_NOTE_ID } from "@/lib/edit-key-guard";
import type { EditProject } from "@agentforge/core/edit";
import { EditCards, EditTray } from "@/components/edit-cards";
import { NeedsKeyNote } from "@/components/needs-key-note";
import { useState, type FormEvent } from "react";

type Props = {
  project: EditProject | null;
  cards: OpCard[];
  jobs: EditJob[];
  unplaced: UnplacedItem[];
  spendCap: number;
  emitLockActive: boolean;
  composerPrefill: string;
  onComposerPrefill: (text: string) => void;
  onSend: (text: string) => void;
  onKeep: (cardId: string) => void;
  onUndo: (cardId: string) => void;
  onTweak: (card: OpCard) => void;
  onCancel: (jobId: string) => void;
  onPlanGo: (card: OpCard) => void;
  onReviewOk: () => void;
  onPlace: (id: string) => void;
  onDiscard: (id: string) => void;
  /**
   * Hosted only: the tenant has no usable gateway key, so say so where the question would be asked and
   * quiet Send. The studio passes `useHostedNeedsKey()`, which is false everywhere but the hosted build,
   * so a pane that is not given it (the Personal app) renders exactly as it always did.
   */
  needsKey?: boolean;
  /** The last turn's note, such as an interrupted run's sentence. Nothing is drawn when it is empty. */
  note?: string | null;
};

export function EditAgentPanel({
  project,
  cards,
  jobs,
  unplaced,
  spendCap,
  emitLockActive,
  composerPrefill,
  onComposerPrefill,
  onSend,
  onKeep,
  onUndo,
  onTweak,
  onCancel,
  onPlanGo,
  onReviewOk,
  onPlace,
  onDiscard,
  needsKey = false,
  note = null,
}: Props) {
  const [text, setText] = useState("");
  const spent = turnSpendUsd(cards, jobs);
  const value = composerPrefill || text;

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const next = value.trim();
    if (!next || needsKey) {
      return;
    }
    onSend(next);
    setText("");
    onComposerPrefill("");
  }

  return (
    <aside
      className="flex h-full min-h-0 w-[240px] min-w-[200px] shrink flex-col overflow-hidden border-l border-[var(--line)] bg-[var(--surface)] min-[1600px]:w-[300px] min-[2400px]:w-[340px]"
      data-testid="edit-agent-panel"
    >
      <div className="flex items-center justify-between border-b border-[var(--line)] px-3 py-2">
        <span className="text-xs font-heading uppercase tracking-[.12em] text-[var(--text-3)]">Agent</span>
        <span className="text-xs text-[var(--text-2)]" data-testid="edit-spend-meter">
          turn {formatUsd(spent)} / {formatUsd(spendCap)}
        </span>
      </div>
      {emitLockActive ? (
        <p
          className="border-b border-[var(--line)] px-3 py-1 text-xs text-[var(--accent-ink)]"
          data-testid="edit-emit-lock"
        >
          Agent writing…
        </p>
      ) : null}
      <EditCards
        cards={cards}
        jobs={jobs}
        project={project}
        onKeep={onKeep}
        onUndo={onUndo}
        onTweak={onTweak}
        onCancel={onCancel}
        onPlanGo={onPlanGo}
        onReviewOk={onReviewOk}
        needsKey={needsKey}
      />
      <EditTray items={unplaced} onPlace={onPlace} onDiscard={onDiscard} />
      {note ? (
        <p className="px-3 pt-2 text-xs text-[var(--text-2)]" data-testid="edit-agent-note" role="status">
          {note}
        </p>
      ) : null}
      <form className="border-t border-[var(--line)] p-2" onSubmit={onSubmit}>
        {needsKey ? (
          <NeedsKeyNote
            testId="edit-agent-needs-key"
            id={EDIT_NEEDS_KEY_NOTE_ID}
            className="mb-1.5 text-xs text-[var(--text-3)]"
          />
        ) : null}
        <textarea
          className="h-20 w-full resize-none rounded-md border border-[var(--line)] bg-transparent px-2 py-1.5 text-sm outline-none"
          placeholder="Ask the editor…"
          value={value}
          onChange={(event) => {
            onComposerPrefill("");
            setText(event.target.value);
          }}
          data-testid="edit-composer"
        />
        <button
          type="submit"
          className="btn btn-primary mt-1 w-full py-1.5 text-sm"
          disabled={needsKey}
          data-testid="edit-composer-send"
        >
          Send
        </button>
      </form>
    </aside>
  );
}
