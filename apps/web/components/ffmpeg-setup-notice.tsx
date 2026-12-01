import { useState } from "react";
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
  "border-b border-[var(--line)] bg-[color-mix(in_srgb,var(--accent)_8%,transparent)] px-4 py-2 text-xs text-[var(--text-2)]";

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
  if (!ffmpeg || ffmpeg.found !== false) {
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
        <div className="flex flex-wrap items-center gap-2">
          <span>{t("edit.ffmpeg.bundledUnavailable", { productName })}</span>
          <button
            type="button"
            className="btn btn-secondary px-2 py-0.5 text-xs"
            onClick={() => void recheck()}
            disabled={checking}
            data-testid="ffmpeg-recheck"
          >
            {checking ? t("edit.ffmpeg.checking") : t("edit.ffmpeg.checkAgain")}
          </button>
        </div>
        {checkError ? <p className="mt-1 text-[var(--danger)]">{checkError}</p> : null}
      </div>
    );
  }

  return (
    <div className={NOTICE_CLASS} data-testid="edit-needs-ffmpeg" role="status">
      <div className="flex flex-wrap items-center gap-2">
        <span>{t("edit.ffmpeg.unavailable")}</span>
        <button
          type="button"
          className="btn btn-secondary px-2 py-0.5 text-xs"
          onClick={() => void recheck()}
          disabled={checking}
          data-testid="ffmpeg-recheck"
        >
          {checking ? t("edit.ffmpeg.checking") : t("edit.ffmpeg.checkAgain")}
        </button>
      </div>
      {checkError ? <p className="mt-1 text-[var(--danger)]">{checkError}</p> : null}
    </div>
  );
}
