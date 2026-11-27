// Loading rules for the model pickers' side requests.
//
// A request that failed must not look like a request that returned nothing. The Add
// Model picker used to store [] on any 401 / 5xx / network error, which hid every
// connected provider and left only the no-auth ones (OpenCode Free), with no hint
// that anything had gone wrong.

/**
 * GET `url` and return `{ ok: true, value: pick(json) }`, or `{ ok: false, status }`
 * when the request failed (status 0 = network error or unreadable body). A failure
 * never carries a value, so callers cannot mistake it for an empty result.
 */
export async function loadPickerJson(url, pick, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url);
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, value: pick(await res.json()) };
  } catch {
    return { ok: false, status: 0 };
  }
}

/**
 * Run the picker's requests in parallel. Each is `{ key, url, pick, apply }`: a response
 * that worked is handed to `apply` as soon as it lands, so the list fills in
 * progressively, and one that failed is never applied, so whatever the caller already
 * holds stays. Resolves to `{ key: status }` for the failures (`{}` when all worked).
 * Once `isCancelled()` turns true nothing more is applied or reported.
 */
export async function loadPickerData(requests, { fetchImpl = fetch, isCancelled = () => false } = {}) {
  const failures = {};
  await Promise.all(requests.map(async ({ key, url, pick, apply }) => {
    const result = await loadPickerJson(url, pick, fetchImpl);
    if (isCancelled()) return;
    if (result.ok) apply(result.value);
    else failures[key] = result.status;
  }));
  return isCancelled() ? {} : failures;
}

const REQUEST_LABELS = {
  providers: "connections",
  combos: "combos",
  nodes: "provider nodes",
  custom: "custom models",
  disabled: "disabled models",
};

const describeStatus = (status) => (status === 0 ? "network error" : `HTTP ${status}`);

/**
 * Turn `{ requestKey: status }` for the requests that failed into the warning text,
 * or null when nothing failed. A 401 means the dashboard session lapsed (it lasts
 * 24h, and a page that was already open keeps rendering after that), which needs a
 * sign-in rather than a retry.
 */
export function summarizePickerFailures(failures) {
  const entries = Object.entries(failures || {});
  if (entries.length === 0) return null;
  const what = entries
    .map(([key, status]) => `${REQUEST_LABELS[key] || key} (${describeStatus(status)})`)
    .join(", ");
  const sessionExpired = entries.some(([, status]) => status === 401);
  return {
    sessionExpired,
    message: sessionExpired
      ? `Your dashboard session may have expired, so this list can be incomplete. Could not load: ${what}.`
      : `Could not load ${what}, so this list can be incomplete.`,
  };
}
