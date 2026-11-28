import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { z } from "zod";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../src/events/log";
import { saveItems } from "../src/integrations/sync-store";
import { DEFAULT_GOOGLE_ACCOUNT_ID } from "../src/integrations/accounts";
import { migrate } from "../src/store/db";
import { createWhiteboardTools } from "../src/runtime/whiteboard-tools";
import { createWhiteboardEvidence } from "../src/tools/whiteboard-evidence";
import { whiteboardTools } from "../src/tools/whiteboard";
import { WHITEBOARD_SCHEMA_SQL } from "../src/whiteboard/store";

/**
 * The agent's whiteboard surface (2026-11-28): a map that orients in one call, ranked search,
 * grep with context, section reads, aggregate counting — the "more than bare grep" the owner
 * asked for, on the round budget a run actually has.
 */

const mapShape = z.object({
  total: z.number(),
  groups: z.array(z.object({ path: z.string(), count: z.number() })),
  recent: z.array(z.object({ path: z.string() })),
});
const listShape = z.object({
  documents: z.array(z.object({ title: z.string(), score: z.number().nullable() })),
  total: z.number(),
});
const grepShape = z.object({
  matches: z.array(
    z.object({
      path: z.string(),
      line: z.number(),
      text: z.string(),
      context: z.array(z.string()),
    }),
  ),
});
const totalShape = z.object({ total: z.number(), documents: z.number().optional() });
const topShape = z.object({
  top: z.array(z.object({ value: z.string(), count: z.number() })),
});
const bucketShape = z.object({ buckets: z.array(z.object({ value: z.string() })) });
const readShape = z.object({
  id: z.string().optional(),
  text: z.string().optional(),
  error: z.string().optional(),
});

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "whiteboard-tools-"));
  const db = new Database(":memory:");
  migrate(db);
  db.exec(WHITEBOARD_SCHEMA_SQL);
  const events = new EventLog(db);
  const { whiteboard } = createWhiteboardTools({
    db,
    root: join(directory, "board"),
    search: {
      tinyfish: { baseUrl: "http://127.0.0.1:1", apiKey: null, cliEnabled: false },
      firecrawl: { baseUrl: "http://127.0.0.1:1", apiKey: null, cliEnabled: false },
      duckduckgo: { baseUrl: "http://127.0.0.1:1" },
      cliEnabled: false,
    },
  });
  const evidence = createWhiteboardEvidence();
  const tools = new Map(whiteboardTools({ whiteboard, evidence }).map((tool) => [tool.name, tool]));
  // Tool output is JSON; the caller says the shape it expects and it is parsed at the boundary.
  const call = async <T>(
    schema: z.ZodType<T>,
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    const body: unknown = JSON.parse(await tool.execute(args, { runId: "run-1" }));
    return schema.parse(body);
  };
  return {
    db,
    events,
    whiteboard,
    call,
    cleanup: () => {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("the map counts every group and names the most recent documents", async () => {
  const fixture = setup();
  try {
    saveItems(
      fixture.db,
      DEFAULT_GOOGLE_ACCOUNT_ID,
      "gmail",
      [
        {
          id: "m1",
          source: "gmail",
          title: "회의 초대",
          at: "2026-11-27T01:00:00.000Z",
          detail: "",
          url: null,
        },
        {
          id: "m2",
          source: "gmail",
          title: "배포 알림",
          at: "2026-11-28T01:00:00.000Z",
          detail: "",
          url: null,
        },
      ],
      Date.parse("2026-11-28T02:00:00.000Z"),
    );
    // When an agent asks for the map before exploring.
    const map = await fixture.call(mapShape, "whiteboard_map", {});
    // Then counts match the database and the newest inbox item is surfaced.
    const rows = fixture.db
      .query<{ path: string }, []>(
        "SELECT path FROM whiteboard_documents WHERE path LIKE 'records/inbox/%'",
      )
      .all();
    // The root map lists first-level groups; the inbox is one level down under `records`.
    const records = map.groups.find((group) => group.path === "records");
    expect(rows.length).toBe(2);
    expect(records?.count).toBeGreaterThanOrEqual(rows.length);
    expect(map.total).toBeGreaterThanOrEqual(rows.length);
    expect(map.recent.length).toBeGreaterThan(0);
    const below = await fixture.call(mapShape, "whiteboard_map", { group: "records" });
    expect(below.groups.find((group) => group.path === "records/inbox")?.count).toBe(rows.length);
    // And drilling into a group answers that group's children only.
    const drilled = await fixture.call(mapShape, "whiteboard_map", { group: "records/inbox" });
    expect(drilled.groups.length).toBeGreaterThan(0);
    expect(drilled.groups.every((group) => group.path.startsWith("records/inbox/"))).toBe(true);
  } finally {
    fixture.cleanup();
  }
});

test("search ranks by relevance and reports how many matched", async () => {
  const fixture = setup();
  try {
    for (const [index, text] of ["회의 안건 정리", "회의", "점심 메뉴"].entries())
      fixture.whiteboard.write({
        path: `threads/notes/note-${index}`,
        kind: "thread",
        title: text,
        text,
        source: { type: "user" },
      });
    const result = await fixture.call(listShape, "whiteboard_list", { query: "회의", limit: 1 });
    // Both documents match even though only one is returned, and the page is ranked.
    expect(result.total).toBe(2);
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0]?.title).toBe("회의");
    expect(typeof result.documents[0]?.score).toBe("number");
  } finally {
    fixture.cleanup();
  }
});

test("grep returns the line with its context, and aggregate counts without reading", async () => {
  const fixture = setup();
  try {
    fixture.whiteboard.write({
      path: "threads/notes/handoff",
      kind: "thread",
      title: "인수인계",
      text: "준비\n발표는 14시…입니다\n뒤풀이",
      source: { type: "user" },
    });
    const grep = await fixture.call(grepShape, "whiteboard_grep", { pattern: "14시" });
    expect(grep.matches).toHaveLength(1);
    expect(grep.matches[0]?.text).toBe("발표는 14시…입니다");
    expect(grep.matches[0]?.context).toEqual(["준비", "발표는 14시…입니다", "뒤풀이"]);
    expect(grep.matches[0]?.line).toBe(2);
    // A literal pattern with regex characters is matched as text: "14시." needs a literal dot.
    const literal = await fixture.call(grepShape, "whiteboard_grep", { pattern: "14시." });
    expect(literal.matches).toHaveLength(0);
    // The same pattern read as a regex matches the ellipsis instead: opt-in, as documented.
    const asRegex = await fixture.call(grepShape, "whiteboard_grep", {
      pattern: "14시.",
      regex: true,
    });
    expect(asRegex.matches).toHaveLength(1);

    fixture.whiteboard.write({
      path: "threads/notes/second",
      kind: "thread",
      title: "둘째",
      text: "발표는 14시…입니다",
      source: { type: "agent" },
    });
    const occurrences = await fixture.call(totalShape, "whiteboard_aggregate", {
      op: "occurrences",
      pattern: "14시",
    });
    expect(occurrences.total).toBe(2);
    expect(occurrences.documents).toBe(2);
    // `occurrences` reads its pattern as a regular expression on purpose (its parameter says
    // so): "14시." matches the ellipsis, and an escaped dot would count none.
    const dotted = await fixture.call(totalShape, "whiteboard_aggregate", {
      op: "occurrences",
      pattern: "14시.",
    });
    expect(dotted.total).toBe(2);
    const escaped = await fixture.call(totalShape, "whiteboard_aggregate", {
      op: "occurrences",
      pattern: "14시\\.",
    });
    expect(escaped.total).toBe(0);
    const sources = await fixture.call(topShape, "whiteboard_aggregate", {
      op: "top_n",
      field: "source.type",
    });
    expect(sources.top).toEqual(
      expect.arrayContaining([
        { value: "user", count: 1 },
        { value: "agent", count: 1 },
      ]),
    );
    const buckets = await fixture.call(bucketShape, "whiteboard_aggregate", {
      op: "by_bucket",
      bucket: "month",
    });
    expect(buckets.buckets.every((bucket) => /^\d{4}-\d{2}$/.test(bucket.value))).toBe(true);
  } finally {
    fixture.cleanup();
  }
});

test("a document can be read by path, one section at a time, or just its head", async () => {
  const fixture = setup();
  try {
    const written = fixture.whiteboard.write({
      path: "threads/briefings/2026-11-28-0730",
      kind: "thread",
      title: "아침 브리핑",
      text: "## 오늘\n회의 세 개\n\n## 내일\n없음",
      source: { type: "user" },
    });
    const byPath = await fixture.call(readShape, "whiteboard_read", { path: written.path });
    expect(byPath.id).toBe(written.id);
    const section = await fixture.call(readShape, "whiteboard_read", {
      id: written.id,
      heading: "내일",
    });
    expect(section.text).toBe("## 내일\n없음");
    const head = await fixture.call(readShape, "whiteboard_read", { id: written.id, head: 2 });
    expect(head.text).toBe(written.text.split("\n").slice(0, 2).join("\n"));
    const missing = await fixture.call(readShape, "whiteboard_read", { path: "briefings/nope" });
    expect(missing.error).toBe("document_not_found");
  } finally {
    fixture.cleanup();
  }
});
