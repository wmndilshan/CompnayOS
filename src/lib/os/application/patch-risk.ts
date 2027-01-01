/** Says from the bytes of a patch whether a second pair of eyes is mandatory.
 *  Only facts count: no model and no claim of the author takes part. */

export interface PatchRisk {
  level: "normal" | "high";
  reasons: string[];
}

const SENSITIVE: [RegExp, string][] = [
  [/(^|[/._-])(auth|authn|authz|oauth|login|sessions?|passwords?|permissions?|polic(y|ies)|security|crypto|crypt(ography)?|secrets?|credentials?|sandbox|csrf|jwt|acl|rbac)([/._-]|$)/, "access control or secrets"],
  [/(^|\/)(migrations?|schema)(\/|\.)|\.sql$/, "stored data"],
  [/^\.(github|gitlab|circleci)\/|(^|\/)(\.gitlab-ci\.yml|jenkinsfile|dockerfile[^/]*|docker-compose[^/]*|[^/]+\.tf)$|(^|\/)(deploy|k8s|helm|terraform)\//, "how software is built or delivered"],
  [/(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|cargo\.(toml|lock)|go\.(mod|sum)|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|gemfile(\.lock)?)$/, "dependencies"],
];
const TEST = /(^|\/)(tests?|__tests__|spec|e2e)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+$/;
const MAX_FILES = 25;
const MAX_LINES = 1_000;

export function patchRisk(body: string, checks: number): PatchRisk {
  const reasons = new Set<string>();
  const paths = new Set<string>();
  let path = "";
  let lines = 0;
  let testLines = 0;
  let inHunk = false;
  for (const line of body.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      // Both names of a rename, whichever of them is the sensitive one.
      const names = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
      path = names?.[2] ?? line.slice(11);
      for (const name of names ? [names[1], names[2]] : [path]) paths.add(name);
    } else if (line.startsWith("@@")) inHunk = true;
    else if (!inHunk) {
      if (line.startsWith("deleted file mode") && TEST.test(path.toLowerCase())) reasons.add(`${path} is deleted, a test`);
      if (line.startsWith("new file mode 120000") || /^(new|new file) mode 100755/.test(line)) reasons.add(`${path} becomes executable or a link`);
    } else if (/^[+-]/.test(line)) {
      if (TEST.test(path.toLowerCase())) testLines += line[0] === "+" ? 1 : -1;
      else lines++;
    }
  }
  for (const name of paths) for (const [pattern, what] of SENSITIVE) if (pattern.test(name.toLowerCase()) && !TEST.test(name.toLowerCase())) reasons.add(`${name} concerns ${what}`);
  if (testLines < 0) reasons.add(`tests lose ${-testLines} lines`);
  if (paths.size > MAX_FILES) reasons.add(`${paths.size} files change`);
  if (lines > MAX_LINES) reasons.add(`${lines} lines change outside the tests`);
  if (!checks) reasons.add("no automatic check covers it");
  return { level: reasons.size ? "high" : "normal", reasons: [...reasons].slice(0, 8) };
}
