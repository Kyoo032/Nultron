/** Joins class names, dropping empty ones. The primitives style through `data-ui`; this is only for a caller's own class. */
export function cx(...names: Array<string | false | null | undefined>): string | undefined {
  const joined = names.filter(Boolean).join(" ");
  return joined === "" ? undefined : joined;
}

/** `true` becomes an empty attribute (`data-x=""`), anything falsy drops it, so CSS can match `[data-x]`. */
export function flag(on: boolean | undefined): "" | undefined {
  return on ? "" : undefined;
}
