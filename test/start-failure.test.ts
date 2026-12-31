import { expect, test } from "bun:test";

import { startFailure } from "../src/start-failure.ts";

const KEY = "rate-limit-exceeded-fix";
const PROMPT = `ulw. You are the ${KEY} lane. Your job is written in /s/lanes/${KEY}.brief.md: read all of it, then carry it out.`;

test("what shells and providers print is found", () => {
  for (const line of [
    "sh: 1: nmr: not found",
    "Error: No API key found for openai",
    '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    "OAuth token has expired. Please log in again.",
    '429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}',
    "You have exceeded your per-minute token limit",
    "429 You exceeded your current quota, please check your plan and billing details.",
    "Rate limit reached for gpt-5 in organization org-1 on requests per min (RPM): Limit 3, Used 3",
    "RateLimitError: 429 status code (no body)",
    "HTTP/1.1 429 Too Many Requests",
    "RESOURCE_EXHAUSTED: Resource has been exhausted (e.g. check quota).",
    "Quota exceeded for metric generate_content_requests",
    '{"error":{"code":"insufficient_quota"}}',
    "5-hour limit reached - resets 3pm",
    "Weekly limit reached",
    "You've hit your usage limit",
    "Your credit balance is too low to access the API",
    '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    "Error: model_not_found",
    "Unknown provider: antropic",
  ])
    expect([line, startFailure(`$ nmr\n${line}\n$`, PROMPT)]).toEqual([line, line]);
});

test("names, source code, settings and a skipped extension are no failure", () => {
  for (const line of [
    `You are the ${KEY} lane`,
    "reading /notes/quota_exceeded.md",
    "lane quota-exceeded is next",
    "opened api-key-missing-docs",
    "if (error instanceof RateLimitError) await retry();",
    'case "rate_limit_error":',
    "// 429 Too Many Requests",
    'response.status(429).send("Too Many Requests")',
    "const QUOTA_EXCEEDED = 1;",
    "MESSAGE = 'usage limit reached'",
    "set a rate limit of 10 per minute",
    "usage limit: 40% used",
    "the limit is generous",
    "Warning: Failed to load extension \"/x/index.js\": Cannot find module '/x/gone.mjs'",
  ])
    expect([line, startFailure(line, PROMPT)]).toEqual([line, undefined]);
});

test("the typed prompt says nothing, wherever its rows were cut, and hides nothing after it", () => {
  for (let width = 12; width < 90; width += 7) {
    const rows = `$ nmr --model m '${PROMPT}'`.match(new RegExp(`.{1,${width}}`, "g")) ?? [];
    expect(startFailure(rows.join("\n"), PROMPT)).toBeUndefined();
    expect(startFailure([...rows, "Weekly limit reached"].join("\n"), PROMPT)).toBe("Weekly limit reached");
  }
});

test("a line the session already held before a reopen is no news", () => {
  const earlier = JSON.stringify({ text: "Weekly limit reached" });
  expect(startFailure("Weekly limit reached", PROMPT, earlier)).toBeUndefined();
});
