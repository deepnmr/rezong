import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { later, Ledger } from "../src/messenger/ledger.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => {
  state.done();
});

test("ids compare by value: a longer Discord id and a later Slack ts are later", () => {
  expect(later("1000", "999")).toBe(true);
  expect(later("1700000000.000200", "1700000000.000100")).toBe(true);
  expect(later("1700000000.000100", "0")).toBe(true);
  expect(later("999", "999")).toBe(false);
});

describe("Ledger", () => {
  test("a position is never lowered, and platforms do not mix", () => {
    const ledger = new Ledger(state.config.stateDir, "discord");
    expect(ledger.position("1")).toBeUndefined();
    ledger.advance("1", "", "1000", 5);
    ledger.advance("1", "", "999", 6);
    expect(ledger.position("1")).toEqual({ start: "1000", after: "1000" });
    expect(new Ledger(state.config.stateDir, "slack").position("1")).toBeUndefined();
  });

  test("two processes that keep it open see and keep each other's threads", () => {
    const receiver = new Ledger(state.config.stateDir, "slack");
    receiver.advance("C1", "", "1700000000.000100", 1);
    expect(receiver.threads(0)).toEqual([]);
    const sender = new Ledger(state.config.stateDir, "slack");
    sender.joined("C1", "1600000000.000100", "1700000005.000100", 2);
    expect(receiver.threads(0)).toEqual([
      { channel: "C1", thread: "1600000000.000100", start: "1700000005.000100", after: "1700000005.000100", at: 2 },
    ]);
    receiver.advance("C1", "", "1700000009.000100", 3);
    expect(sender.threads(0).length).toBe(1);
    expect(sender.position("C1")?.after).toBe("1700000009.000100");
  });

  test("writing again into a known thread does not jump over what is unread there", () => {
    const ledger = new Ledger(state.config.stateDir, "slack");
    ledger.joined("C1", "1700000000.000100", "1700000001.000100", 1);
    ledger.joined("C1", "1700000000.000100", "1700000009.000100", 2);
    expect(ledger.position("C1", "1700000000.000100")?.after).toBe("1700000001.000100");
    expect(ledger.threads(2).length).toBe(1); // but it counts as in use
  });

  test("in a thread younger than the start of listening, everything after its first message is new", () => {
    const ledger = new Ledger(state.config.stateDir, "slack");
    ledger.advance("C1", "", "1700000000.000100", 1);
    ledger.joined("C1", "1700000002.000100", "1700000009.000100", 1);
    expect(ledger.position("C1", "1700000002.000100")?.after).toBe("1700000002.000100");
  });

  test("a thread nobody used for long is not listed", () => {
    const ledger = new Ledger(state.config.stateDir, "slack");
    ledger.joined("C1", "1.000100", "2.000100", 100);
    expect(ledger.threads(101)).toEqual([]);
  });
});
