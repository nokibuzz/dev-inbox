/**
 * Masks secrets in text Dev Inbox stores or shows: command lines of `dev-inbox run` and agent messages
 * that go to the local file, to `events`, and to MCP clients (a model). Best effort, not a guarantee:
 * it catches the common shapes (passwords in URLs, --token flags, KEY=value, well-known token prefixes).
 */
const RULES: Array<[RegExp, string]> = [
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, '$1***@'],
  [/(--?(?:password|passwd|pass|pwd|token|secret|api[-_]?key|access[-_]?key|auth|credentials?)(?:=|\s+))(?!-)\S+/gi, '$1***'],
  [/\b([A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_?KEY|ACCESS_KEY|PRIVATE_KEY|AUTH)[A-Z0-9_]*=)\S+/g, '$1***'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 ***'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ATATT[A-Za-z0-9_=-]{20,})\b/g, '***'],
];

export function maskSecrets(text: string): string;
export function maskSecrets(text: string | undefined): string | undefined;
export function maskSecrets(text: string | undefined): string | undefined {
  if (!text) return text;
  return RULES.reduce((t, [re, to]) => t.replace(re, to), text);
}
