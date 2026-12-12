/**
 * DataTable's first render comes from the `initialSearch` prop.
 *
 * The hydration bug (#418) was the server rendering page 1 while the browser
 * rendered page N, because the state was read from `window.location`. The fix
 * reads it from the request's query string instead. These tests render on the
 * server, where `window` does not exist, and check that the markup already
 * reflects the URL: if it does, the client's first render (same prop, same
 * pure function) produces the same markup and hydration agrees.
 *
 * bun test
 */
import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToString } from "react-dom/server";
import DataTable from "../src/components/admin/DataTable";
import { getSection } from "../src/lib/admin/sections";

const pets = getSection("mascotas")!;

function render(initialSearch?: string, overrides: Partial<React.ComponentProps<typeof DataTable>> = {}) {
  return renderToString(
    <DataTable
      endpoint={pets.endpoint}
      columns={pets.columns}
      searchable={pets.searchable}
      defaultOrder={pets.defaultOrder}
      orderOptions={pets.orderOptions}
      filters={pets.filters}
      initialSearch={initialSearch}
      {...overrides}
    />
  );
}

/** The `value` of the <input> with this id, as React wrote it. */
function inputValue(html: string, id: string): string | null {
  const tag = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0];
  if (!tag) return null;
  return tag.match(/value="([^"]*)"/)?.[1] ?? "";
}

/** The selected <option> value inside the <select> with this id. */
function selectedOption(html: string, id: string): string | null {
  const select = html.match(new RegExp(`<select[^>]*id="${id}"[^>]*>([\\s\\S]*?)</select>`))?.[1];
  if (!select) return null;
  return select.match(/<option[^>]*value="([^"]*)"[^>]*selected=""/)?.[1] ?? null;
}

describe("DataTable SSR: state comes from initialSearch", () => {
  test("renders without window (no crash on the server)", () => {
    expect(typeof window).toBe("undefined");
    expect(() => render("?page=3")).not.toThrow();
  });

  test("the search box is seeded from ?q=", () => {
    expect(inputValue(render("?q=firulais"), "admin-search")).toBe("firulais");
  });

  test("deep-link filter is seeded on the server render (?type=gato)", () => {
    expect(selectedOption(render("?type=gato"), "filter-type")).toBe("gato");
  });

  test("no filter param leaves the select on 'Todos'", () => {
    expect(selectedOption(render(""), "filter-type")).toBe("");
  });

  test("params that are not declared filters are ignored", () => {
    const html = render("?user_id=abc&type=perro");
    expect(selectedOption(html, "filter-type")).toBe("perro");
  });

  test("?per_page= is seeded when allowed, else falls back to 25", () => {
    expect(selectedOption(render("?per_page=50"), "admin-per-page-top")).toBe("50");
    expect(selectedOption(render("?per_page=7"), "admin-per-page-top")).toBe("25");
    expect(selectedOption(render(""), "admin-per-page-top")).toBe("25");
  });

  test("?page=N enables 'Anterior' (it is disabled only on page 1)", () => {
    const prevDisabled = (html: string) =>
      /<button[^>]*disabled=""[^>]*>(?:(?!<\/button>)[\s\S])*Anterior/.test(html);
    expect(prevDisabled(render(""))).toBe(true);
    expect(prevDisabled(render("?page=3"))).toBe(false);
  });

  test("an invalid ?page= falls back to page 1", () => {
    const prevDisabled = (html: string) =>
      /<button[^>]*disabled=""[^>]*>(?:(?!<\/button>)[\s\S])*Anterior/.test(html);
    expect(prevDisabled(render("?page=0"))).toBe(true);
    expect(prevDisabled(render("?page=abc"))).toBe(true);
  });

  test("the same initialSearch always renders the same markup (hydration-stable)", () => {
    const search = "?q=luna&type=gato&page=2&per_page=50";
    expect(render(search)).toBe(render(search));
  });

  test("works without initialSearch (defaults)", () => {
    const html = render(undefined);
    expect(inputValue(html, "admin-search")).toBe("");
    expect(selectedOption(html, "filter-type")).toBe("");
  });

  test("a section with no filters still renders (no seeding loop)", () => {
    expect(() => render("?page=2", { filters: undefined })).not.toThrow();
  });
});

describe("[section].astro passes the request query string", () => {
  test("initialSearch={Astro.url.search} is wired", async () => {
    const source = await Bun.file(
      new URL("../src/pages/admin/[section].astro", import.meta.url)
    ).text();
    expect(source).toContain("initialSearch={Astro.url.search}");
    expect(source).toMatch(/export const prerender = false/);
  });
});
