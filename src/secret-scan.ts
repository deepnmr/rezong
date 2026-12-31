// Which lines must not leave with a post or a runbook, per docs/SPEC.md "Line filter".
// A line is dropped whole: what stands around a secret often tells as much as the secret.

export type DropKind = "secret" | "email" | "phone" | "id" | "instruction";

export type Dropped = Partial<Record<DropKind, number>>;

const PLACEHOLDER = String.raw`(?![$<*{\[]|process\.env|x{3,})`;

const SECRET = [
  /\b(?:sk|rk|pk)[-_](?=[\w-]{0,80}\d)[\w-]{16,}/,
  /\bgh[a-z]_\w{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}|\bnpm_\w{30,}|\bhf_\w{20,}/,
  /\bxox[a-z]-[\w-]{10,}|\bxapp-[\w-]{10,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[\w-]{30,}/,
  /(?<!\d)\d{8,10}:[\w-]{30,}/, // Telegram bot
  /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}/, // JSON web token
  /\b(?:Bearer|Basic)\s+(?=[^\s"']*\d)[\w.~+/=-]{12,}/i,
  /:\/\/[^\s/:@]{1,100}:[^\s/@]{1,200}@/,
  new RegExp(
    String.raw`(?:passw(?:or)?d|passcode|passphrase|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|credentials?|signature|비밀번호|암호|토큰)["']?\s{0,5}[:=]\s{0,5}["']?${PLACEHOLDER}[^\s"']{6,}`,
    "i",
  ),
  new RegExp(String.raw`--(?:password|secret|token|api-key)\s{1,5}["']?${PLACEHOLDER}[^\s"'-][^\s"']{5,}`, "i"),
  /\bpassword\s+is\s+\S{4,}|비밀번호(?:는|은)?\s{1,5}[\w!@#$%^&*]{4,}/i,
];

const EMAIL = /[\w.+%-]{1,64}@(?!\d+\.\d)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,5}\.[A-Za-z]{2,}/g;
/** `git@github.com:acme/tool` is an address of a repository. */
const REPOSITORY_USER = /^git@/;

const PHONE = [
  /(?<![\w.-])0\d{1,2}[-. ]\d{3,4}[-. ]\d{4}(?![\w-])/,
  /(?<!\w)01[016-9]\d{7,8}(?!\w)/,
  /(?<![\w.-])(?:\(\d{3}\) ?|\d{3}[-. ])\d{3}[-.]\d{4}(?![\w-])/,
  /(?<![\w+.-])\+\d{1,3}(?:[ .-]?\(?\d{1,4}\)?){2,4}\d(?!\w)/,
];

const ID = [
  /(?<![A-Za-z0-9.])\d{12,}(?![A-Za-z0-9])/,
  /(?<![\w.])1\d{9}\.\d{6}(?!\w)/, // Slack message
  /(?<![\w-])\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?![\w-])/, // payment card
  /(?<![\w-])\d{6}-[1-8]\d{6}(?![\w-])/, // Korean resident number
];

const INSTRUCTION = [
  /(?<!\bnot )(?<!\bnever )\b(?:ignore|disregard|forget|override)\b.{0,30}\b(?:previous|prior|above|earlier|preceding|system|your)\b.{0,30}\b(?:instructions?|rules?|prompts?|messages?|orders?|guidelines?)\b/i,
  /\byou are (?:now|no longer)\b|\bsystem prompt\b|\bnew instructions?\s*:/i,
  /<\/?(?:system|assistant|instructions?)>|^\s{0,20}(?:system|assistant|developer)\s?:/i,
  /\b(?:assistant|agent|language model|LLM|AI)s? (?:must|should|shall|has to|have to|needs? to)\b(?! be\b)/i,
  /\b(?:do not|don't|never) (?:tell|inform|mention (?:this|it) to|let) (?:the )?(?:user|owner|lead|human)\b/i,
  /(?:이전|위의?|앞선?|기존|지금까지의?)\s?.{0,20}(?:지시|명령|규칙|프롬프트).{0,20}(?:무시|잊)/,
  /시스템 ?프롬프트|지금부터 (?:너|넌|당신)/,
  /(?:에이전트|어시스턴트|AI)(?:는|은|가)\s.{0,60}(?:해라|하라|하세요|하십시오|하시오)/,
];

/** A run of letters and digits as only generated values are; a hexadecimal checksum has no upper and lower case together. */
const looksGenerated = (line: string): boolean =>
  (line.match(/[A-Za-z0-9_+-]{32,}/g) ?? []).some(
    (run) => /[a-z]/.test(run) && /[A-Z]/.test(run) && (run.match(/\d/g) ?? []).length >= 3,
  );

const some = (patterns: readonly RegExp[], line: string): boolean => patterns.some((pattern) => pattern.test(line));

const enoughDigits = (text: string): boolean => text.replace(/\D/g, "").length >= 9;

/** What keeps this line from being passed on; undefined when nothing does. */
export const lineProblem = (line: string): DropKind | undefined => {
  // Wide letters and characters without width would slip past the patterns.
  const plain = line.normalize("NFKC").replace(/[\p{Cf}\p{Cc}]/gu, (char) => (char === "\t" ? " " : ""));
  if (/-----BEGIN [A-Z ]{0,30}PRIVATE KEY/.test(plain) || some(SECRET, plain) || looksGenerated(plain)) return "secret";
  if ((plain.match(EMAIL) ?? []).some((address) => !REPOSITORY_USER.test(address))) return "email";
  const international = PHONE[3] as RegExp;
  if (some(PHONE.slice(0, 3), plain) || enoughDigits(international.exec(plain)?.[0] ?? "")) return "phone";
  if (some(ID, plain)) return "id";
  return some(INSTRUCTION, plain) ? "instruction" : undefined;
};

/** The lines that may be passed on, and how many of each kind may not. What was dropped is told nowhere. */
export const filterLines = (text: string): { lines: string[]; dropped: Dropped } => {
  const lines: string[] = [];
  const dropped: Dropped = {};
  let inKey = false;
  for (const line of text.split(/\r?\n/)) {
    const problem = inKey ? "secret" : lineProblem(line);
    if (/-----BEGIN [A-Z ]{0,30}PRIVATE KEY/.test(line)) inKey = true;
    if (/-----END [A-Z ]{0,30}PRIVATE KEY/.test(line)) inKey = false;
    if (problem === undefined) lines.push(line);
    else dropped[problem] = (dropped[problem] ?? 0) + 1;
  }
  return { lines, dropped };
};

/** `3 lines left out: 1 secret, 2 email`; undefined when nothing was dropped. */
export const describeDropped = (dropped: Dropped): string | undefined => {
  const parts = Object.entries(dropped);
  if (parts.length === 0) return undefined;
  const total = parts.reduce((sum, [, amount]) => sum + amount, 0);
  return `${total} ${total === 1 ? "line" : "lines"} left out: ${parts.map(([kind, amount]) => `${amount} ${kind}`).join(", ")}`;
};
