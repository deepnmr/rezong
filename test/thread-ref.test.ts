import { describe, expect, test } from "bun:test";

import { formatThreadRef, parseThreadRef } from "../src/messenger/thread-ref.ts";

describe("thread refs", () => {
  test("one form for every platform, and it reads back to the same parts", () => {
    const refs = {
      "telegram:-1001/7": { platform: "telegram", channel: "-1001", thread: "7" },
      "telegram:77": { platform: "telegram", channel: "77" },
      "slack:C0AB/1700000000.000100": { platform: "slack", channel: "C0AB", thread: "1700000000.000100" },
      "slack:D01": { platform: "slack", channel: "D01" },
      "discord:112233445566778899/998877665544332211": {
        platform: "discord",
        channel: "112233445566778899",
        thread: "998877665544332211",
      },
    } as const;
    for (const [text, parts] of Object.entries(refs)) {
      expect(parseThreadRef(text)).toEqual(parts);
      expect(formatThreadRef(parts)).toBe(text);
    }
  });

  test("the Telegram refs of older lanes are still read", () => {
    expect(parseThreadRef("-1001:7")).toEqual({ platform: "telegram", channel: "-1001", thread: "7" });
    expect(parseThreadRef("-1001")).toEqual({ platform: "telegram", channel: "-1001" });
    expect(parseThreadRef("77")).toEqual({ platform: "telegram", channel: "77" });
  });

  test("what names no place is refused: other shapes, a bare Discord or Slack id, a path in an id", () => {
    const wrong = ["", "abc", "irc:1", "telegram:", "telegram:-100/x", "telegram:-100/0", "telegram:-100:7", "slack:#general",
      "slack:C1/abc", "1700000000.000100", "112233445566778899", "discord:1/../../users", "discord:1/2/3"];
    for (const text of wrong) expect(() => parseThreadRef(text)).toThrow("not a thread");
  });
});
