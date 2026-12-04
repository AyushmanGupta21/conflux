/**
 * Display an enum-like value ("ready", "waiting_approval", "ACKNOWLEDGED") in sentence case:
 * "Ready", "Waiting approval", "Acknowledged". For machine values only, not names or ids.
 */
export function sentenceCase(value: string): string {
  const text = value.replace(/_+/g, " ").trim().toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}
