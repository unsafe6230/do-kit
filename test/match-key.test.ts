import { describe, expect, test } from "bun:test";
import { matchKeyPattern } from "../src/index.ts";

describe("matchKeyPattern", () => {
  test("wildcard * matches any key", () => {
    expect(matchKeyPattern("*", "")).toBe(true);
    expect(matchKeyPattern("*", "ro:123")).toBe(true);
    expect(matchKeyPattern("*", "anything.at+all[0]")).toBe(true);
  });

  test("ro:* allows only keys with the ro: prefix", () => {
    expect(matchKeyPattern("ro:*", "ro:123")).toBe(true);
    expect(matchKeyPattern("ro:*", "ro:")).toBe(true);
    expect(matchKeyPattern("ro:*", "ro:a.b-c_d/e")).toBe(true);
    expect(matchKeyPattern("ro:*", "other:123")).toBe(false);
    expect(matchKeyPattern("ro:*", "ro")).toBe(false);
    expect(matchKeyPattern("ro:*", "xro:123")).toBe(false);
  });

  test("matching is anchored to the whole key", () => {
    expect(matchKeyPattern("abc", "abc")).toBe(true);
    expect(matchKeyPattern("abc", "xabc")).toBe(false);
    expect(matchKeyPattern("abc", "abcx")).toBe(false);
    expect(matchKeyPattern("a*c", "ab")).toBe(false);
    expect(matchKeyPattern("", "")).toBe(true);
    expect(matchKeyPattern("", "anything")).toBe(false);
  });

  test("regex metacharacters are treated literally", () => {
    expect(matchKeyPattern("repo:v1.2+3[x]", "repo:v1.2+3[x]")).toBe(true);
    expect(matchKeyPattern("repo:v1.2+3[x]", "repo:v1X2+3[x]")).toBe(false);
    expect(matchKeyPattern("a.b", "axb")).toBe(false);
    expect(matchKeyPattern("a+b", "aab")).toBe(false);
    expect(matchKeyPattern("a(b|c)", "a(b|c)")).toBe(true);
    expect(matchKeyPattern("a(b|c)", "ab")).toBe(false);
    expect(matchKeyPattern("a{2}", "a{2}")).toBe(true);
    expect(matchKeyPattern("a{2}", "aa")).toBe(false);
    expect(matchKeyPattern("^a$", "^a$")).toBe(true);
    expect(matchKeyPattern("^a$", "a")).toBe(false);
    expect(matchKeyPattern("a?b", "a?b")).toBe(true);
    expect(matchKeyPattern("a?b", "ab")).toBe(false);
    expect(matchKeyPattern("a\\b", "a\\b")).toBe(true);
    expect(matchKeyPattern("a\\b", "ab")).toBe(false);
  });

  test("multiple wildcards and literal metacharacters combine", () => {
    expect(matchKeyPattern("a.*.c[0]+", "a.b.c[0]+")).toBe(true);
    expect(matchKeyPattern("a.*.c[0]+", "a.b.c[0]")).toBe(false);
    expect(matchKeyPattern("a.b*c", "aXbYc")).toBe(false);
    expect(matchKeyPattern("a.b*c", "a.bYc")).toBe(true);
    expect(matchKeyPattern("a*b*c", "abc")).toBe(true);
    expect(matchKeyPattern("a*b*c", "aXbYbZc")).toBe(true);
    expect(matchKeyPattern("a*b*c", "ab")).toBe(false);
    expect(matchKeyPattern("**", "any.key+[1]")).toBe(true);
  });
});
