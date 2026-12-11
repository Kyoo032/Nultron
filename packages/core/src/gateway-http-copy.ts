import { imageRejectedMessage } from "./content/image-copy";
import { parseAppLocale, type AppLocale } from "./locale";
import { parseGatewayHttpDetail } from "./models/request-constraints";
import { redactSecrets } from "./security/redact";

/**
 * App-locale copy for a gateway HTTP failure.
 *
 * The gateway answers in its own language (it sent "Permintaan tidak valid..." to an English desk
 * on 2026-09-15), and its wording is about the wire, not about what the person can do. So the
 * statuses whose meaning is generic get our own bilingual sentence, and the upstream text is kept
 * as `detail` for the log. Statuses that carry information we cannot reproduce - 402 balance, 404
 * wrong endpoint (which `isMissingWireEndpoint` matches on to fall back between wires), 422 - keep
 * the upstream text as-is.
 */
type GatewayErrorKind = "invalid" | "unauthorized" | "forbidden" | "rateLimited" | "upstream";

const GATEWAY_ERROR_COPY: Record<GatewayErrorKind, Record<AppLocale, { headline: string; advice: string }>> = {
  invalid: {
    en: {
      headline: "The gateway rejected this request",
      advice: "Try another model, or send again with a shorter prompt.",
    },
    id: {
      headline: "Gateway menolak permintaan ini",
      advice: "Coba model lain, atau kirim lagi dengan prompt yang lebih pendek.",
    },
  },
  unauthorized: {
    en: { headline: "The gateway did not accept this API key", advice: "Check the key in Settings." },
    id: { headline: "Gateway tidak menerima API key ini", advice: "Periksa key di Pengaturan." },
  },
  forbidden: {
    en: {
      headline: "The gateway refused this request for this key",
      advice: "Check what the key is allowed to use in Settings.",
    },
    id: {
      headline: "Gateway menolak permintaan ini untuk key tersebut",
      advice: "Periksa akses key di Pengaturan.",
    },
  },
  rateLimited: {
    en: { headline: "The gateway is rate-limiting this key", advice: "Wait a moment and send again." },
    id: { headline: "Gateway sedang membatasi laju key ini", advice: "Tunggu sebentar lalu kirim lagi." },
  },
  upstream: {
    en: { headline: "The gateway is unavailable right now", advice: "Send again in a moment." },
    id: { headline: "Gateway sedang tidak tersedia", advice: "Coba kirim lagi sebentar lagi." },
  },
};

export function gatewayErrorKind(code: number): GatewayErrorKind | null {
  if (code === 400) {
    return "invalid";
  }
  if (code === 401) {
    return "unauthorized";
  }
  if (code === 403) {
    return "forbidden";
  }
  if (code === 429) {
    return "rateLimited";
  }
  return code >= 500 && code < 600 ? "upstream" : null;
}

/**
 * Why a redirect was refused (hosted server only; `runtime/key-redirect.ts`). It has to be a sentence
 * the person can act on, and it must not read as a transient fault: `isRetryableModelFailure` would
 * otherwise spend three contact attempts re-asking a host that will answer the same way.
 */
const REDIRECT_REFUSED_COPY: Record<AppLocale, (status: number) => string> = {
  en: (status) =>
    `The provider answered with a redirect (status_code=${status}). The redirect was not followed because this request carries your API key.`,
  id: (status) =>
    `Penyedia membalas dengan pengalihan (status_code=${status}). Pengalihan tidak diikuti karena permintaan ini membawa API key.`,
};

/** Any 3xx: a request made with `redirect: "manual"` hands the redirect back instead of following it. */
export function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

/** The failure for a key-bearing request whose answer was a redirect. Its body is empty on purpose. */
export function redirectRefusedFailure(status: number, locale: AppLocale = "en"): GatewayHttpError {
  return new GatewayHttpError(REDIRECT_REFUSED_COPY[parseAppLocale(locale)](status), status, "");
}

/**
 * A gateway HTTP failure as it travels through the AI SDK. The message is the sentence for the person
 * (`gatewayHttpFailure`); the status and the raw upstream body ride along so the runtime can tell what
 * the gateway refused. The body is a non-enumerable property: it never reaches a log line or a
 * serialised error by accident, and it is only ever read for classification.
 */
export class GatewayHttpError extends Error {
  readonly status: number;
  declare readonly body: string;

  constructor(message: string, status: number, body: string) {
    super(message);
    this.name = "GatewayHttpError";
    this.status = status;
    Object.defineProperty(this, "body", { value: body, enumerable: false });
  }
}

/** What the gateway actually answered: its HTTP status and raw body, before any copy replaced it. */
export type GatewayFailure = { status: number; body: string };

/** The status and raw body behind `error`, or undefined when it was not a gateway HTTP failure. */
export function gatewayFailureOf(error: unknown): GatewayFailure | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current instanceof GatewayHttpError) {
      return { status: current.status, body: current.body };
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Headline for the person and `detail` for the log. The status code stays in the headline: it is
 * what a support thread is searched by, and `isRetryableModelFailure` classifies on it.
 */
export function gatewayHttpFailure(
  status: number,
  bodyText: string,
  locale: AppLocale = "en",
  /** `carriesImage`: the request had a picture in it, so a refusal about the picture is said as one. */
  context: { carriesImage?: boolean } = {},
): { message: string; detail: string } {
  const detail = parseGatewayHttpDetail(status, bodyText);
  if (context.carriesImage) {
    const aboutImage = imageRejectedMessage(detail.code, `${detail.message} ${bodyText}`, locale);
    if (aboutImage) {
      return { message: aboutImage, detail: detail.message };
    }
  }
  const kind = gatewayErrorKind(detail.code);
  if (!kind) {
    // This branch hands the upstream sentence straight to the person. A gateway that echoes the
    // request back (an Authorization header, a key in a query string) must not put it on screen.
    return { message: redactSecrets(detail.message), detail: detail.message };
  }
  const copy = GATEWAY_ERROR_COPY[kind][parseAppLocale(locale)];
  return { message: `${copy.headline} (status_code=${detail.code}). ${copy.advice}`, detail: detail.message };
}
