/**
 * listRows / searchUsers against a page past the end.
 *
 * Uses the real supabase-js client with a fake fetch that behaves like
 * PostgREST: with `Prefer: count=exact`, an offset at or past the total answers
 * 416 / PGRST103 "Requested range not satisfiable". That way the test checks
 * the status and error code supabase-js actually surfaces, not a hand-made mock.
 *
 * bun test
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createClient } from "@supabase/supabase-js";
import type { TableConfig } from "../src/lib/admin/tables";

interface Recorded {
  method: string;
  offset: number | null;
  limit: number | null;
  params: URLSearchParams;
}

let rows: Record<string, unknown>[] = [];
let requests: Recorded[] = [];
/** Lets a test make the next request(s) answer with a different status. */
let override: ((req: Recorded) => Response | null) | null = null;

function fakePostgrest(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input.toString());
  const method = (init?.method ?? "GET").toUpperCase();
  const params = url.searchParams;
  const offset = params.has("offset") ? Number(params.get("offset")) : null;
  const limit = params.has("limit") ? Number(params.get("limit")) : null;
  const req: Recorded = { method, offset, limit, params };
  requests.push(req);

  const forced = override?.(req);
  if (forced) return Promise.resolve(forced);

  // Only eq filters are modelled; that is all listRows sends besides or().
  let matched = rows;
  for (const [key, value] of params) {
    if (value.startsWith("eq.")) {
      matched = matched.filter((row) => String(row[key]) === value.slice(3));
    }
  }
  const total = matched.length;
  const from = offset ?? 0;

  if (from > 0 && from >= total) {
    return Promise.resolve(
      new Response(
        JSON.stringify({
          code: "PGRST103",
          details: `An offset of ${from} was requested, but there are only ${total} rows.`,
          hint: null,
          message: "Requested range not satisfiable",
        }),
        {
          status: 416,
          headers: { "content-type": "application/json", "content-range": `*/${total}` },
        }
      )
    );
  }

  const slice = matched.slice(from, limit === null ? undefined : from + limit);
  const end = slice.length ? `${from}-${from + slice.length - 1}` : "*";
  return Promise.resolve(
    new Response(method === "HEAD" ? null : JSON.stringify(slice), {
      status: 200,
      headers: { "content-type": "application/json", "content-range": `${end}/${total}` },
    })
  );
}

const client = createClient("http://fake.supabase.local", "service-role-test", {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: fakePostgrest as typeof fetch },
});

mock.module("../src/lib/supabase/admin", () => ({ getAdminClient: () => client }));

const { listRows, searchUsers } = await import("../src/lib/admin/queries");

const CONFIG: TableConfig = {
  key: "pets",
  select: "id, name, type, created_at",
  defaultOrder: "created_at",
  orderColumns: ["created_at", "name"],
  searchColumns: ["name"],
  filters: { type: { column: "type" } },
};

function makeRows(n: number, type = "perro") {
  return Array.from({ length: n }, (_, i) => ({
    id: `${type}-${i + 1}`,
    user_id: `${type}-${i + 1}`,
    name: `Mascota ${i + 1}`,
    type,
    created_at: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
  }));
}

const url = (search: string) => new URL(`http://localhost/api/admin/pets${search}`);

beforeEach(() => {
  rows = makeRows(60);
  requests = [];
  override = null;
});

afterEach(() => {
  override = null;
});

describe("listRows: page in range", () => {
  test("serves the requested page in a single request", async () => {
    const result = await listRows("pets", url("?page=2&per_page=25"), CONFIG);
    expect(result.page).toBe(2);
    expect(result.pageCount).toBe(3);
    expect(result.count).toBe(60);
    expect(result.rows.map((r) => r.id)).toEqual(makeRows(60).slice(25, 50).map((r) => r.id));
    expect(requests).toHaveLength(1);
    expect(requests[0].offset).toBe(25);
  });

  test("the last, partial page is not treated as out of range", async () => {
    const result = await listRows("pets", url("?page=3&per_page=25"), CONFIG);
    expect(result.page).toBe(3);
    expect(result.rows).toHaveLength(10);
    expect(requests).toHaveLength(1);
  });

  test("an empty table on page 1 returns no rows and pageCount 1", async () => {
    rows = [];
    const result = await listRows("pets", url(""), CONFIG);
    expect(result).toMatchObject({ rows: [], count: 0, page: 1, pageCount: 1 });
    expect(requests).toHaveLength(1);
  });
});

describe("listRows: page past the end (416 / PGRST103)", () => {
  test("falls back to the last page instead of throwing", async () => {
    const result = await listRows("pets", url("?page=9&per_page=25"), CONFIG);
    expect(result.page).toBe(3);
    expect(result.pageCount).toBe(3);
    expect(result.count).toBe(60);
    expect(result.rows.map((r) => r.id)).toEqual(makeRows(60).slice(50).map((r) => r.id));
  });

  test("makes exactly: failed page, HEAD count, last page", async () => {
    await listRows("pets", url("?page=9&per_page=25"), CONFIG);
    expect(requests.map((r) => r.method)).toEqual(["GET", "HEAD", "GET"]);
    expect(requests[0].offset).toBe(200);
    expect(requests[2].offset).toBe(50);
  });

  test("the recount keeps the filters, so the last page is the filtered one", async () => {
    rows = [...makeRows(60, "perro"), ...makeRows(30, "gato")];
    const result = await listRows("pets", url("?type=gato&page=5&per_page=25"), CONFIG);
    expect(result.count).toBe(30);
    expect(result.page).toBe(2);
    expect(result.rows).toHaveLength(5);
    expect(result.rows.every((r) => r.type === "gato")).toBe(true);
    // The filter travels on all three requests, the HEAD count included.
    for (const req of requests) expect(req.params.get("type")).toBe("eq.gato");
  });

  test("the recount keeps the search term", async () => {
    await listRows("pets", url("?q=Mascota&page=9"), CONFIG);
    expect(requests).toHaveLength(3);
    for (const req of requests) expect(req.params.get("or")).toContain("name.ilike");
  });

  test("the retried page keeps the requested order", async () => {
    await listRows("pets", url("?order=name&dir=asc&page=9"), CONFIG);
    expect(requests[2].params.get("order")).toBe("name.asc");
  });

  test("everything deleted since the link was made: page 1, no rows", async () => {
    // Two rows left of a table that had 60 when the link was shared.
    rows = makeRows(2);
    const result = await listRows("pets", url("?page=3"), CONFIG);
    expect(result).toMatchObject({ page: 1, pageCount: 1, count: 2 });
    expect(result.rows).toHaveLength(2);
  });

  test("a filter that now matches nothing lands on page 1", async () => {
    const result = await listRows("pets", url("?type=gato&page=4"), CONFIG);
    expect(result).toMatchObject({ rows: [], count: 0, page: 1, pageCount: 1 });
  });

  test("a failing recount is still reported as an error", async () => {
    override = (req) =>
      req.method === "HEAD"
        ? new Response(null, { status: 500 })
        : null;
    await expect(listRows("pets", url("?page=9"), CONFIG)).rejects.toThrow(/Failed to count pets/);
  });
});

describe("listRows: other errors are not swallowed", () => {
  test("a 400 from PostgREST throws without retrying", async () => {
    override = () =>
      new Response(JSON.stringify({ code: "42703", message: "column does not exist" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    await expect(listRows("pets", url("?page=9"), CONFIG)).rejects.toThrow(
      /Failed to read pets: column does not exist/
    );
    expect(requests).toHaveLength(1);
  });

  test("a PGRST103 body is recognised even with another status", async () => {
    let first = true;
    override = () => {
      if (!first) return null;
      first = false;
      return new Response(
        JSON.stringify({ code: "PGRST103", message: "Requested range not satisfiable" }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    };
    const result = await listRows("pets", url("?page=2"), CONFIG);
    expect(result.page).toBe(3);
  });
});

describe("searchUsers: page past the end", () => {
  test("clamps to the last page of the merged results", async () => {
    const result = await searchUsers("user_profiles", url("?q=Mascota&page=10"), CONFIG, []);
    expect(result.count).toBe(60);
    expect(result.page).toBe(3);
    expect(result.pageCount).toBe(3);
    expect(result.rows).toHaveLength(10);
  });

  test("an in-range page is untouched", async () => {
    const result = await searchUsers("user_profiles", url("?q=Mascota&page=2"), CONFIG, []);
    expect(result.page).toBe(2);
    expect(result.rows).toHaveLength(25);
  });

  test("no matches gives page 1 of 1", async () => {
    rows = [];
    const result = await searchUsers("user_profiles", url("?q=nadie&page=4"), CONFIG, []);
    expect(result).toMatchObject({ rows: [], count: 0, page: 1, pageCount: 1 });
  });
});
