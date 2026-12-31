// What stands in the input of an agent, read off its screen, per docs/SPEC.md "Reports to the lead".

export type InputLine = "empty" | "text" | "unknown";

/** numaru draws its input between two such rules; a scrolled one carries ` ↑ 3 more `. */
const RULE = /^─{3,}(?: [↑↓] \d+ more )?─*$/;
/** Other agents: a prompt sign at the start of the line, perhaps inside a frame. */
const PROMPT = /^[│┃|]?\s*[>❯›»](?:\s+(.*?))?\s*[│┃|]?$/;
/** Below the input there is room for a few status lines, not for a page of output. */
const LINES_BELOW = 8;

/**
 * Whether the input at the end of the screen holds text. `unknown` when no input can be made out; a caller
 * that would type into it has to take that for text. A hint shown in an empty input counts as text too.
 */
export const inputLine = (screen: string): InputLine => {
  const lines = screen.split("\n").map((line) => line.trim());
  while (lines.at(-1) === "") lines.pop();
  const nearEnd = (at: number): boolean => at >= 0 && lines.length - 1 - at <= LINES_BELOW;

  const bottom = lines.findLastIndex((line) => RULE.test(line));
  const prompt = lines.findLastIndex((line) => PROMPT.test(line));
  if (nearEnd(bottom) && prompt < bottom) {
    const top = lines.slice(0, bottom).findLastIndex((line) => RULE.test(line));
    if (top < 0 || bottom - top < 2) return "unknown";
    const scrolled = [lines[top], lines[bottom]].some((line) => line?.includes("more") === true);
    return scrolled || lines.slice(top + 1, bottom).some((line) => line !== "") ? "text" : "empty";
  }
  if (!nearEnd(prompt)) return "unknown";
  return (PROMPT.exec(lines[prompt] as string)?.[1] ?? "") === "" ? "empty" : "text";
};
