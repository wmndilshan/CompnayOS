/** Removes credentials from text before it reaches a model provider or the
 *  stored conversation. Files known to hold secrets are already withheld by the
 *  worker; this catches the ones pasted into code, logs and messages. */
const KNOWN_FORMATS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bxai-[A-Za-z0-9]{40,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /(?<=\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]{1,100}:)[^\s@/]{3,200}(?=@)/g,
];
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|DATABASE_URL|SETUP_CODE/;

/** This process's own secrets, whatever they look like. */
export function ownSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && value && value.length >= 12)
    .map(([, value]) => value!);
}

export function scrubSecrets(text: string, secrets: string[] = ownSecrets()): string {
  let clean = text;
  for (const secret of secrets) clean = clean.replaceAll(secret, "[secret removed]");
  for (const format of KNOWN_FORMATS) clean = clean.replace(format, "[secret removed]");
  return clean;
}
