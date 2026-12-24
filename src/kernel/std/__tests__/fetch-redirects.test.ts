import { describe, expect, test } from "bun:test";
import { fetchFollowingRedirects, type RedirectRule } from "@/kernel/std/fetch-redirects.ts";

interface Hop {
  url: string;
  method: string;
  body: string | null;
  redirect: RequestInit["redirect"];
}

function redirectOnce(status: number) {
  const hops: Hop[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    hops.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : null,
      redirect: init?.redirect,
    });
    if (hops.length === 1) return new Response(null, { status, headers: { Location: "/next" } });
    return new Response("done");
  };
  return { hops, fetchImpl };
}

const followAll: RedirectRule = () => "follow";

describe("redirects judged by the caller", () => {
  test.each([
    [307, "POST", "payload"],
    [308, "POST", "payload"],
    [303, "GET", null],
    [302, "GET", null],
  ])("a %s answering a POST repeats as %s", async (status, method, body) => {
    const { hops, fetchImpl } = redirectOnce(status);

    await fetchFollowingRedirects({
      fetchImpl,
      url: "https://origin.example/start",
      init: { method: "POST", body: "payload", headers: { "Content-Type": "text/plain" } },
      rule: followAll,
    });

    expect(hops[1]).toEqual({
      url: "https://origin.example/next",
      method,
      body,
      redirect: "manual",
    });
  });

  test("the runtime never follows on its own, and a refused hop is never sent", async () => {
    const { hops, fetchImpl } = redirectOnce(307);

    await expect(
      fetchFollowingRedirects({
        fetchImpl,
        url: "https://origin.example/start",
        init: { method: "POST", body: "payload" },
        rule: () => "refuse",
      }),
    ).rejects.toThrow("redirect from https://origin.example to https://origin.example refused");
    expect(hops.map((hop) => hop.redirect)).toEqual(["manual"]);
  });

  test("a redirect loop stops", async () => {
    const fetchImpl = async () => new Response(null, { status: 302, headers: { Location: "/" } });

    await expect(
      fetchFollowingRedirects({
        fetchImpl,
        url: "https://origin.example/",
        init: {},
        rule: followAll,
      }),
    ).rejects.toThrow("too many redirects");
  });
});
