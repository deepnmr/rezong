// Shell-like quoting for done texts: where a signal ends, and which words a signal is made of.

type Mark = {
  char: string;
  /** How the character is quoted: not at all, inside '…' or "…", or by a backslash. */
  quote: "" | "'" | '"' | "\\";
  /** A quoting character itself, which is no part of the word. */
  syntax: boolean;
};

export type Word = { text: string; marks: readonly Mark[] };

const CLOSER: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** Splits a text at every ` and ` outside quotes and brackets; each part carries its raw text and its words. */
export const splitSignals = (text: string): { parts: { raw: string; words: Word[] }[] } | { error: string } => {
  const marks: Mark[] = [];
  const open: string[] = [];
  const cuts: { from: number; to: number }[] = [];
  let quote: "" | "'" | '"' = "";

  for (let at = 0; at < text.length; at++) {
    const char = text[at] as string;
    if (quote !== "") {
      if (char === quote) {
        marks.push({ char, quote, syntax: true });
        quote = "";
      } else if (quote === '"' && char === "\\" && /["\\$`]/.test(text[at + 1] ?? "")) {
        marks.push({ char, quote, syntax: true }, { char: text[++at] as string, quote: "\\", syntax: false });
      } else marks.push({ char, quote, syntax: false });
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      marks.push({ char, quote, syntax: true });
      continue;
    }
    if (char === "\\" && at + 1 < text.length) {
      marks.push({ char, quote: "", syntax: true }, { char: text[++at] as string, quote: "\\", syntax: false });
      continue;
    }
    if (open.length === 0) {
      const joint = /^\s+and\s+/.exec(text.slice(at, at + 200))?.[0];
      if (joint !== undefined) {
        cuts.push({ from: at, to: at + joint.length });
        for (const joined of joint) marks.push({ char: joined, quote: "", syntax: false });
        at += joint.length - 1;
        continue;
      }
    }
    if (char in CLOSER) open.push(char);
    else if (open.length > 0 && char === CLOSER[open.at(-1) as string]) open.pop();
    marks.push({ char, quote: "", syntax: false });
  }

  const unclosed = quote !== "" ? quote : open.at(-1);
  if (unclosed !== undefined) return { error: `unclosed ${unclosed} in "${text}"` };

  const parts: { raw: string; words: Word[] }[] = [];
  let from = 0;
  for (const cut of [...cuts, { from: text.length, to: text.length }]) {
    const raw = text.slice(from, cut.from).trim();
    if (raw !== "") parts.push({ raw, words: wordsOf(marks.slice(from, cut.from)) });
    from = cut.to;
  }
  return { parts };
};

const wordsOf = (marks: readonly Mark[]): Word[] => {
  const words: Word[] = [];
  let current: Mark[] = [];
  const finish = (): void => {
    if (current.length === 0) return;
    const text = current.map((mark) => (mark.syntax ? "" : mark.char)).join("");
    words.push({ text, marks: current });
    current = [];
  };
  for (const mark of marks) {
    if (mark.quote === "" && !mark.syntax && /\s/.test(mark.char)) finish();
    else current.push(mark);
  }
  finish();
  return words;
};

/** What in these words only a shell would act on (a pipe, a variable, a glob …), or undefined. */
export const shellSyntax = (words: readonly Word[]): string | undefined => {
  const assignment = /^[A-Za-z_]\w*=/.exec(words[0]?.text ?? "")?.[0];
  if (assignment !== undefined && words[0]?.marks[0]?.quote === "") return assignment;
  for (const { marks } of words) {
    if (marks[0]?.char === "~" && marks[0].quote === "") return "~";
    for (const [at, { char, quote, syntax }] of marks.entries()) {
      if (syntax || quote === "'" || quote === "\\") continue;
      if (char === "`" || (char === "$" && /[A-Za-z0-9_{(?@#*]/.test(marks[at + 1]?.char ?? ""))) return char;
      if (quote === "" && "|&;<>()*?".includes(char)) return char;
    }
  }
  return undefined;
};
