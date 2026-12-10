import { Chip } from "@/components/ui";
import { t } from "@/lib/i18n";
import type { OnboardingDesk } from "@/lib/onboarding-desks";

type Props = {
  desks: OnboardingDesk[];
  busy: boolean;
  onOpen: (id: string) => void;
};

/** The other desks, on the key screen. Renders nothing on a one-desk install. */
export function OnboardingDesks({ desks, busy, onOpen }: Props) {
  if (desks.length === 0) {
    return null;
  }
  return (
    <section
      className="flex flex-col items-center gap-2 border-t border-[var(--line)] pt-3.5 text-center"
      data-testid="onboarding-desks"
    >
      <p className="text-label text-[var(--ink-3)]">{t("onboarding.desks.title")}</p>
      <div className="flex flex-wrap justify-center gap-2">
        {desks.map((desk) => (
          <Chip
            key={desk.id}
            onClick={() => onOpen(desk.id)}
            disabled={busy}
            data-testid="onboarding-open-desk"
            data-workspace-id={desk.id}
          >
            {desk.name}
          </Chip>
        ))}
      </div>
    </section>
  );
}
