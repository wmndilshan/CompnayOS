/** Finds what looks like a credential in text, by its form. It sees known key
 *  formats, private keys, passwords in addresses, and values assigned to names
 *  like `password` or `API_KEY`. It does not see a secret without such a form,
 *  or one that a program has encoded or split. */

const NAMES = "pass(?:word|wd|phrase)|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential";
const FORMS: { kind: string; form: RegExp; holds?: (value: string) => boolean }[] = [
  { kind: "private key", form: /()(-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,30}PRIVATE KEY-----|$))/g },
  { kind: "access key", form: /(\b)((?:AKIA|ASIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,}|glpat-[\w-]{20,}|xox[abprs]-[\w-]{10,}|sk_live_[A-Za-z0-9]{16,}|sk-[\w-]{20,}|AIza[\w-]{35}|npm_[A-Za-z0-9]{36}|pypi-[\w-]{50,})/g, holds: (v) => /\d/.test(v) },
  { kind: "signed token", form: /(\b)(eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,})/g },
  { kind: "password in an address", form: /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/'"`]{0,100}:)([^\s@/'"`]{1,200})(?=@)/gi, holds: (v) => !/^[$<{%]/.test(v) },
  // As in an .env file, where a value needs no quotes and is often short.
  { kind: "assigned secret", form: new RegExp(`(^[ \\t+-]{0,8}(?:export )?[A-Z0-9_]{0,60}(?:${NAMES.toUpperCase().replace(/\(\?:/g, "(?:")})[A-Z0-9_]{0,60}=["']?)([^\\s"'\`]{8,})`, "gm"), holds: (v) => !/^[$<{]|[()[\]]|^\d+$|^[A-Za-z_]\w*(?:\.\w+)+;?$/.test(v) },
  { kind: "assigned secret", form: new RegExp(`((?:${NAMES})s?["']?\\s{0,3}[:=]\\s{0,3}["'\`])([\\w+/=.~!@#$%^&*-]{16,})(?=["'\`])`, "gi"), holds: (v) => /\d/.test(v) && /[a-z]/i.test(v) && entropy(v) >= 3.3 },
];

/** Bits for each character: words have about 3, random text has more. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  return -[...counts.values()].reduce((sum, n) => sum + (n / text.length) * Math.log2(n / text.length), 0);
}

export function hideSecrets(text: string, found?: (kind: string, at: number) => void): string {
  for (const { kind, form, holds } of FORMS)
    text = text.replace(form, (all, before: string, value: string, at: number) => {
      if (value.startsWith("[hidden: ") || (holds && !holds(value))) return all;
      found?.(kind, at + before.length);
      return `${before}[hidden: ${kind}]`;
    });
  return text;
}

/** What kinds of credentials a text seems to hold. Never their values. */
export function secretKinds(text: string): string[] {
  const kinds = new Set<string>();
  hideSecrets(text, (kind) => kinds.add(kind));
  return [...kinds];
}

/** Files of a patch in which an added line seems to hold a credential. */
export function secretsAdded(patch: string): { path: string; kinds: string[] }[] {
  return patch.split(/^diff --git /m).slice(1).flatMap((part) => {
    const added = part.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++ ")).map((l) => l.slice(1)).join("\n");
    const kinds = secretKinds(added);
    return kinds.length ? [{ path: /^\+\+\+ "?b\/(.*?)"?$/m.exec(part)?.[1] ?? "a file", kinds }] : [];
  });
}
