/**
 * The Add Model picker used to turn any failed request into an empty result.
 * fetchConnections() stored [] on a 401 / 5xx / network error, and [] (unlike null)
 * beats the parent page's activeProviders, so only the no-auth providers (OpenCode
 * Free) stayed visible and nothing said that a request had failed.
 *
 * ModelSelectModal.js is JSX, which Vitest cannot import here, so the loading rules
 * live in a plain module (tested directly) and the modal's use of them is checked
 * against its source text, the same way the other modal tests do.
 */

import { describe, it, expect, beforeAll, vi } from "vitest";
import fs from "fs";
import { loadPickerJson, loadPickerData, summarizePickerFailures } from "@/shared/utils/pickerData.js";

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe("loadPickerJson", () => {
  it("returns the picked value when the request succeeds", async () => {
    const fetchImpl = async () => response(200, { connections: [{ provider: "kiro-cli" }] });
    const result = await loadPickerJson("/api/providers", (d) => d.connections || [], fetchImpl);
    expect(result).toEqual({ ok: true, value: [{ provider: "kiro-cli" }] });
  });

  it("treats an empty body as a real empty result, not a failure", async () => {
    const fetchImpl = async () => response(200, {});
    const result = await loadPickerJson("/api/providers", (d) => d.connections || [], fetchImpl);
    expect(result).toEqual({ ok: true, value: [] });
  });

  it("reports an HTTP error as a failure with its status, never as an empty list", async () => {
    const fetchImpl = async () => response(401, { error: "Unauthorized" });
    const result = await loadPickerJson("/api/providers", (d) => d.connections || [], fetchImpl);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(401);
    expect(result).not.toHaveProperty("value");
  });

  it("reports a rejected fetch as a failure with status 0", async () => {
    const fetchImpl = async () => { throw new TypeError("fetch failed"); };
    const result = await loadPickerJson("/api/combos", (d) => d.combos || [], fetchImpl);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(0);
    expect(result).not.toHaveProperty("value");
  });

  it("reports an unreadable body as a failure", async () => {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError("Unexpected token <"); },
    });
    const result = await loadPickerJson("/api/combos", (d) => d.combos || [], fetchImpl);
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("value");
  });
});

describe("loadPickerData", () => {
  const routes = (table) => async (url) => {
    const entry = table[url];
    if (entry instanceof Error) throw entry;
    return entry;
  };
  const req = (key, url, pick, apply) => ({ key, url, pick, apply });

  it("applies every successful response and reports no failures", async () => {
    const applied = {};
    const failures = await loadPickerData(
      [
        req("providers", "/p", (d) => d.connections || [], (v) => { applied.providers = v; }),
        req("combos", "/c", (d) => d.combos || [], (v) => { applied.combos = v; }),
      ],
      {
        fetchImpl: routes({
          "/p": response(200, { connections: [{ provider: "kiro-cli" }] }),
          "/c": response(200, { combos: [{ name: "a" }] }),
        }),
      },
    );
    expect(failures).toEqual({});
    expect(applied).toEqual({ providers: [{ provider: "kiro-cli" }], combos: [{ name: "a" }] });
  });

  it("never applies a failed request, so data already held survives (the OpenCode-only list)", async () => {
    const applyProviders = vi.fn();
    const failures = await loadPickerData(
      [req("providers", "/p", (d) => d.connections || [], applyProviders)],
      { fetchImpl: routes({ "/p": response(401, { error: "Unauthorized" }) }) },
    );
    expect(applyProviders).not.toHaveBeenCalled();
    expect(failures).toEqual({ providers: 401 });
  });

  it("still applies the requests that worked when others fail", async () => {
    const applyCombos = vi.fn();
    const applyNodes = vi.fn();
    const failures = await loadPickerData(
      [
        req("combos", "/c", (d) => d.combos || [], applyCombos),
        req("nodes", "/n", (d) => d.nodes || [], applyNodes),
      ],
      {
        fetchImpl: routes({
          "/c": response(200, { combos: [] }),
          "/n": new TypeError("fetch failed"),
        }),
      },
    );
    expect(applyCombos).toHaveBeenCalledWith([]);
    expect(applyNodes).not.toHaveBeenCalled();
    expect(failures).toEqual({ nodes: 0 });
  });

  it("applies and reports nothing once the caller has cancelled", async () => {
    const apply = vi.fn();
    const failures = await loadPickerData(
      [
        req("providers", "/p", (d) => d.connections || [], apply),
        req("combos", "/c", (d) => d.combos || [], apply),
      ],
      {
        isCancelled: () => true,
        fetchImpl: routes({ "/p": response(200, { connections: [1] }), "/c": response(500, {}) }),
      },
    );
    expect(apply).not.toHaveBeenCalled();
    expect(failures).toEqual({});
  });
});

describe("summarizePickerFailures", () => {
  it("returns null when nothing failed", () => {
    expect(summarizePickerFailures({})).toBeNull();
    expect(summarizePickerFailures(undefined)).toBeNull();
  });

  it("flags an expired session when any request came back 401", () => {
    const summary = summarizePickerFailures({ providers: 401, combos: 401 });
    expect(summary.sessionExpired).toBe(true);
    expect(summary.message).toMatch(/session/i);
    expect(summary.message).toContain("connections");
    expect(summary.message).toContain("combos");
  });

  it("names what failed without blaming the session for other errors", () => {
    const summary = summarizePickerFailures({ custom: 500, nodes: 0 });
    expect(summary.sessionExpired).toBe(false);
    expect(summary.message).not.toMatch(/session/i);
    expect(summary.message).toContain("custom models");
    expect(summary.message).toContain("provider nodes");
  });

  it("includes the HTTP status, or 'network error' for status 0, to aid diagnosis", () => {
    const summary = summarizePickerFailures({ custom: 500, nodes: 0 });
    expect(summary.message).toContain("HTTP 500");
    expect(summary.message).toContain("network error");
  });
});

describe("ModelSelectModal keeps the parent's connections when loading fails", () => {
  let src;
  beforeAll(() => {
    const fileUrl = new URL("../../src/shared/components/ModelSelectModal.js", import.meta.url);
    src = fs.readFileSync(fileUrl, "utf-8");
  });

  it("loads through the shared helper", () => {
    expect(src).toContain("loadPickerData");
    expect(src).toContain("summarizePickerFailures");
    expect(src).toMatch(/from "@\/shared\/utils\/pickerData"/);
  });

  it("never replaces the connection list with [] after a failed request", () => {
    expect(src).not.toMatch(/setFetchedConnections\(\[\]\)/);
  });

  it("still falls back to activeProviders until a request has succeeded", () => {
    expect(src).toMatch(/fetchedConnections !== null \? fetchedConnections : \(activeProviders \|\| \[\]\)/);
  });

  it("tells the user the list may be incomplete and offers a retry", () => {
    expect(src).toContain('data-testid="picker-load-warning"');
    expect(src).toContain('role="alert"');
    expect(src).toContain("retryLoad");
  });

  it("re-fetches every live catalog on Retry, not only the side requests", () => {
    // The live catalogs key on connection ids, which do not change when the parent's
    // list and the refetched list agree, so without a reload key a catalog that failed
    // once would stay on the stale static fallback after a successful Retry.
    const callSites = src.match(/=\s*useLiveProviderModels\(/g) || [];
    const withReload = src.match(/=\s*useLiveProviderModels\(isOpen, \w+, "[^"]+", loadAttempt\)/g) || [];
    expect(callSites.length).toBeGreaterThan(0);
    expect(withReload.length).toBe(callSites.length);
    expect(src).toMatch(/\}, \[isOpen, idsKey, label, reloadKey\]\)/);
  });
});
