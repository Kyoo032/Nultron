"use client";

import { useState, type InputHTMLAttributes } from "react";
import { t } from "@/lib/i18n";
import { Input } from "./ui";

type PasswordInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  readonly containerClassName?: string;
  readonly toggleTestId?: string;
};

function EyeIcon({ off }: { readonly off?: boolean }) {
  return (
    <svg aria-hidden="true" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
      {off ? (
        <>
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 3l18 18" />
          <path strokeLinecap="round" strokeLinejoin="round" d="M10.6 5.1A9.8 9.8 0 0 1 12 5c4.5 0 8.4 2.7 10 7-.5 1.4-1.4 2.7-2.6 3.9M6.6 6.6C4.5 7.7 2.9 9.6 2 12c1.6 4.3 5.5 7 10 7 1.5 0 3-.3 4.3-.9" />
          <path strokeLinecap="round" strokeLinejoin="round" d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
        </>
      ) : (
        <>
          <path strokeLinecap="round" strokeLinejoin="round" d="M2 12c1.6-4.3 5.5-7 10-7s8.4 2.7 10 7c-1.6 4.3-5.5 7-10 7S3.6 16.3 2 12Z" />
          <circle cx="12" cy="12" r="3" />
        </>
      )}
    </svg>
  );
}

/** A password field with an accessible reveal button. The secret itself is never stored by this component. */
export function PasswordInput({
  containerClassName = "relative",
  toggleTestId,
  className = "",
  ...inputProps
}: PasswordInputProps) {
  const [visible, setVisible] = useState(false);
  return (
    <span className={containerClassName}>
      <Input {...inputProps} className={`${className} pr-10`} type={visible ? "text" : "password"} />
      <button
        type="button"
        className="absolute inset-y-0 right-2 my-auto flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]"
        aria-pressed={visible}
        aria-label={visible ? t("common.hidePassword") : t("common.showPassword")}
        data-testid={toggleTestId}
        onClick={() => setVisible((current) => !current)}
      >
        {visible ? <EyeIcon off /> : <EyeIcon />}
      </button>
    </span>
  );
}
