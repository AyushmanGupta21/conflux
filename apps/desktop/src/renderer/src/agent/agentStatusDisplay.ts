/**
 * Human-readable status label in sentence case, e.g. "Waiting approval" — matches
 * docs/collaboration.md #108's "Backend Agent — Working" format. Colors and glyphs for
 * statuses live in the design system's status language (components/ui/status-indicator.tsx),
 * not here.
 */
export function agentStatusLabel(status: string): string {
  const text = status.split("_").join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Known role acronyms shown in capitals ("qa" → "QA"). */
const ROLE_ACRONYMS = new Set(["qa", "ui", "ux", "api", "ci", "db", "sre", "ml"]);

/** Agent role as quiet sentence-case text: "general" → "General", "qa" → "QA", "code_reviewer" → "Code reviewer". */
export function agentRoleLabel(role: string): string {
  const words = role.split(/[\s_-]+/).filter(Boolean);
  return words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (ROLE_ACRONYMS.has(lower)) return lower.toUpperCase();
      return index === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(" ");
}
