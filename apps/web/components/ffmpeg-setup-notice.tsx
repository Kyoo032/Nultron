import { useState } from "react";
import { Button } from "@/components/ui";
import { fetchEditDoctor, type EditDoctor } from "@/lib/edit-client";
import { isHostedBuild } from "@/lib/hosted-build";
import { t } from "@/lib/i18n";
import { useProductBrand } from "@/lib/product-brand";

type Props = {
  doctor: EditDoctor;
  onDoctor: (doctor: EditDoctor) => void;
  /** Compact renders a single banner line; full renders the same notice inside onboarding. */
  variant?: "compact" | "full";
};

const NOTICE_CLASS =
  "border-b border-[var(--line)] bg-[var(--info-soft)] px-3.5 py-2.5 text-label text-[var(--ink-2)]";

/**
 * Informs the user when video tools (ffmpeg/ffprobe) are unavailable, without asking them to
 * install native binaries manually (per repository policy: never ask users to run winget/brew/apt).
 * Renders nothing when ffmpeg is already usable.
 */
export function FfmpegSetupNotice({ doctor, onDoctor }: Props) {
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const { productName } = useProductBrand();
  const ffmpeg = doctor.ffmpeg;
  if (ffmpeg?.found !== false) {
    return null;
  }
  if (isHostedBuild()) {
    return (
      <div className={NOTICE_CLASS} data-testid="edit-needs-ffmpeg" role="status">
        {t("edit.ffmpeg.hostedUnavailable")}
      </div>
    );
  }
  const setup = ffmpeg.setup;

  async function recheck() {
    setChecking(true);
    setCheckError(null);
    const next = await fetchEditDoctor({ recheck: true });
    setChecking(false);
    if (!next) {
      setCheckError(t("edit.ffmpeg.recheckFailed"));
      return;
    }
    onDoctor(next);
  }

  if (setup?.bundled) {
    return (
      <div className={NOTICE_CLASS} data-testid="edit-needs-ffmpeg" data-ffmpeg-bundled="true" role="status">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>{t("edit.ffmpeg.bundledUnavailable", { productName })}</span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            busy={checking}
            onClick={() => void recheck()}
            disabled={checking}
            data-testid="ffmpeg-recheck"
          >
            {checking ? t("edit.ffmpeg.checking") : t("edit.ffmpeg.checkAgain")}
          </Button>
        </div>
        {checkError ? <p className="mt-1.5 font-medium text-[var(--danger)]">{checkError}</p> : null}
      </div>
    );
  }

  return (
    <div className={NOTICE_CLASS} data-testid="edit-needs-ffmpeg" role="status">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>{t("edit.ffmpeg.unavailable")}</span>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          busy={checking}
          onClick={() => void recheck()}
          disabled={checking}
          data-testid="ffmpeg-recheck"
        >
          {checking ? t("edit.ffmpeg.checking") : t("edit.ffmpeg.checkAgain")}
        </Button>
      </div>
      {checkError ? <p className="mt-1.5 font-medium text-[var(--danger)]">{checkError}</p> : null}
    </div>
  );
}
