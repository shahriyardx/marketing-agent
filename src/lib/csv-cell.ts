/**
 * One CSV cell. Contacts come from public sign-up forms, so a value starting
 * with = + - @ (a formula in Excel / Sheets) gets a leading ' to stay text.
 * Phone numbers like +44 7911 123456 are left as they are.
 */
export function csvCell(v: string) {
  const safe =
    /^[=@\t\r]/.test(v) || /^[+-](?![\d\s().-]*$)/.test(v) ? `'${v}` : v
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}
