// Which line on a new lane's screen says that its agent did not start, per docs/SPEC.md "Launch".

const FAILURES = [
  /\bcannot find (?:module|package)\b|\bmodule not found\b/i,
  /\bcommand not found\b|:\s+not found$/i,
  /\b(?:no|missing|invalid|incorrect) (?:api key|x-api-key|credentials)\b|\bapi[ _-]?key\b.{0,40}\b(?:missing|not found|not set|required|invalid)\b/i,
  /\bnot logged in\b|\bauthentication[ _](?:failed|error)\b|\b401 unauthorized\b|\boauth token (?:has |is )?(?:expired|revoked)\b/i,
  /\b(?:rate|usage|request|token|spending|session|hour|hourly|daily|weekly|monthly)s?[ _-]limits?[ _](?:(?:was|is|has been) )?(?:reached|exceeded|hit)\b/i,
  /\b(?:hit|reached|exceeds?|exceeded) (?:your|the|this)\b.{0,60}\b(?:limit|quota)s?\b/i,
  /\brate_limit_error\b|\bRateLimitError:|\brate limited by\b/i,
  /\b429\b.{0,12}\b(?:too many requests|status code)\b|\berror\b.{0,20}\btoo many requests\b/i,
  /\bquota[ _]?exceeded\b|\binsufficient[ _]quota\b|\b(?:quota|resource)s?[ _](?:(?:has been|is|are) )?exhausted\b/i,
  /\bcredit balance is too low\b|\binsufficient (?:credits?|balance|funds)\b|\b402 payment required\b/i,
  /\boverloaded_error\b/i,
  /\b(?:unknown|no such|invalid) (?:model|provider)\b|\bmodel\b.{0,80}\b(?:not found|does not exist|not available|not supported)\b|\bmodel_not_(?:found|available)\b/i,
];

/** Paths, addresses, and lane keys or file names such as rate-limit-exceeded-fix hold these words without saying them. */
const NAMES = /[^\s'"`(]*\/[^\s'"`):]*|(?<![\w-])(?!x-api-key\b)[\w.]+(?:-[\w.]+){2,}/g;
const SOURCE_CODE = /^(?:(?:const|let|var|if|else|case|import|export|throw|return|class|function|def|for|await|expect)\b|\/\/|#|[\w.]+\(|\w+ = )/;
/** The agent starts without an extension that does not load. */
const SKIPPED_EXTENSION = /\bfailed to load extension\b/i;

/** Takes the typed prompt off the screen, wherever its rows were cut. */
const withoutPrompt = (screen: string, prompt: string): string => {
  const typed = prompt.slice(Math.max(0, prompt.indexOf("You are the "))).replace(/\s+/g, "");
  const characters = [...typed].map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return screen.replace(new RegExp(characters.join("\\s*"), "g"), " ");
};

/** `earlier` is the session file from before a reopen: the limit that stopped the lane then is no news. */
export const startFailure = (screen: string, prompt: string, earlier = ""): string | undefined =>
  withoutPrompt(screen, prompt)
    .split("\n")
    .map((line) => line.trim())
    .find((line) => {
      if (SKIPPED_EXTENSION.test(line) || SOURCE_CODE.test(line)) return false;
      const said = line.replace(NAMES, "");
      return FAILURES.some((known) => known.test(said)) && !earlier.includes(JSON.stringify(line).slice(1, -1));
    });
