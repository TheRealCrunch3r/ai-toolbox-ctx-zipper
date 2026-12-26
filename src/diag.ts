/**
 * Single routing point for non-fatal plugin diagnostics.
 *
 * LM Studio paints ANY plugin stderr write as `[ERROR] [Plugin(...)] stderr: ...`,
 * regardless of an embedded `[WARN]` or `[INFO]` in the message text. Node's
 * `console.error` and `console.warn` both write to stderr, so a WARN routed
 * through either one is displayed to the user as an error (live 26.12
 * 01:28:32: the boost double-truncation `[WARN]` on stderr).
 *
 * Therefore every non-fatal diagnostic goes to stdout via `console.log`
 * here — never through `console.error` / `console.warn`. `console.error` is
 * reserved for a failure that is genuinely unrecovered; no current call
 * site qualifies, which is exactly why this module exists: new sites
 * import `diag` / `diagWarn` instead of reaching for the console directly.
 */
export function diag(message: string, ...args: Array<unknown>): void {
  console.log(message, ...args);
}

export function diagWarn(message: string, ...args: Array<unknown>): void {
  console.log(message, ...args);
}
