import { z } from "zod";
import type { ToolRuntime } from "./registry";
import type { WhiteboardEvidence } from "./whiteboard-evidence";
import type { WhiteboardStore } from "../whiteboard/types";
import { WhiteboardError } from "../whiteboard/types";

const kinds = ["record", "thread", "commitment", "watch"] as const;
// A path, a title and a one-line summary are what an agent needs to choose; the rest of a
// summary (its source object and hash) only spends the round's context.
/** A provenance value as its text; anything that is not text is named, never stringified. */
function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function navigable(document: {
  readonly id: string;
  readonly path: string;
  readonly kind: string;
  readonly title: string;
  readonly status: string;
  readonly updatedAt: string;
  readonly score?: number | null;
}) {
  return {
    id: document.id,
    path: document.path,
    kind: document.kind,
    title: document.title,
    status: document.status,
    updatedAt: document.updatedAt,
    ...(document.score === undefined ? {} : { score: document.score }),
  };
}
const statuses = ["active", "open", "in_progress", "done", "cancelled", "archived"] as const;
const writeFields = {
  path: { type: "string" },
  kind: { enum: kinds },
  title: { type: "string" },
  text: { type: "string" },
  status: { enum: statuses },
} as const;
const textSchema = z.string().max(180_000);

const writeSchema = z
  .object({
    path: z.string().min(1).max(512),
    kind: z.enum(kinds),
    title: z.string().trim().min(1).max(200),
    text: textSchema,
    status: z.enum(statuses).optional(),
  })
  .strict();

export type WhiteboardToolDeps = {
  readonly whiteboard: WhiteboardStore;
  readonly evidence: WhiteboardEvidence;
};

/** Cuts a body down to what the caller asked for; the document and its id stay intact. */
function sliceDocument<T extends { readonly text: string }>(
  document: T,
  heading: string | undefined,
  head: number | undefined,
): T {
  let text = document.text;
  if (heading !== undefined) {
    const lines = text.split("\n");
    const start = lines.findIndex((line) => /^#+\s/.test(line) && line.includes(heading));
    if (start >= 0) {
      const next = lines.findIndex((line, index) => index > start && /^#+\s/.test(line));
      text = lines.slice(start, next < 0 ? undefined : next).join("\n");
    }
  }
  if (head !== undefined) text = text.split("\n").slice(0, head).join("\n");
  return { ...document, text };
}

/** Agents share the same filesystem and citation receipts as the HTTP surface. */
export function whiteboardTools(deps: WhiteboardToolDeps): ToolRuntime[] {
  const remember = (runId: string, ids: readonly string[]) => deps.evidence.record(runId, ids);
  return [
    {
      name: "whiteboard_list",
      description:
        "화이트보드를 길찾기합니다. group은 경로 앞부분(예: records/inbox, records/courses), source는 출처(type), query는 순위 검색, after/before는 갱신 시각 범위입니다. path·title·상태와 총 개수를 반환합니다.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          kind: { enum: kinds },
          group: { type: "string", description: "경로 앞부분, 예: records/inbox/2026/11" },
          source: { type: "string", description: "출처 종류, 예: gmail, calendar, canvas" },
          after: { type: "string", description: "ISO 시각, 이 시각 이후 갱신된 문서" },
          before: { type: "string", description: "ISO 시각, 이 시각 이전에 갱신된 문서" },
          limit: { type: "number", minimum: 1, maximum: 200 },
        },
      },
      action: "read",
      conversation: true,
      execute: async (args, context) => {
        const input = z
          .object({
            query: z.string().max(500).optional(),
            kind: z.enum(kinds).optional(),
            group: z.string().min(1).max(512).optional(),
            source: z.string().min(1).max(64).optional(),
            after: z.string().min(1).optional(),
            before: z.string().min(1).optional(),
            limit: z.number().int().min(1).max(200).default(50),
          })
          .strict()
          .parse(args);
        const documents = deps.whiteboard.list({
          limit: input.limit,
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.group === undefined ? {} : { group: input.group }),
          ...(input.source === undefined ? {} : { source: input.source }),
          ...(input.after === undefined ? {} : { after: input.after }),
          ...(input.before === undefined ? {} : { before: input.before }),
        });
        remember(
          context.runId,
          documents.map((document) => document.id),
        );
        return JSON.stringify({
          documents: documents.map(navigable),
          total: documents[0]?.total ?? 0,
        });
      },
    },
    {
      name: "whiteboard_map",
      description:
        "화이트보드 지도입니다. group 아래의 하위 그룹별 개수, 최근 문서, 전체 개수를 한 번에 돌려줍니다. 조사를 시작할 때 먼저 부르세요.",
      parameters: {
        type: "object",
        properties: {
          group: { type: "string", description: "생략하면 화이트보드 루트" },
        },
      },
      action: "read",
      conversation: true,
      execute: async (args, context) => {
        const input = z
          .object({ group: z.string().min(1).max(512).optional() })
          .strict()
          .parse(args);
        const map = deps.whiteboard.map(input.group === undefined ? {} : { group: input.group });
        remember(
          context.runId,
          map.recent.map((document) => document.id),
        );
        return JSON.stringify({
          total: map.total,
          groups: map.groups,
          recent: map.recent.map(navigable),
        });
      },
    },
    {
      name: "whiteboard_grep",
      description:
        "화이트보드 본문에서 문자 그대로(또는 정규식) 찾습니다. 결과는 path:줄번호:내용이며 앞뒤 한 줄을 함께 돌려줍니다. 정확한 문장·숫자를 확인할 때 씁니다.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          regex: { type: "boolean", description: "true면 정규식으로 해석합니다" },
          group: { type: "string" },
          max: { type: "number", minimum: 1, maximum: 50 },
        },
        required: ["pattern"],
      },
      action: "read",
      conversation: true,
      execute: async (args, context) => {
        const input = z
          .object({
            pattern: z.string().min(1).max(200),
            regex: z.boolean().default(false),
            group: z.string().min(1).max(512).optional(),
            max: z.number().int().min(1).max(50).default(20),
          })
          .strict()
          .parse(args);
        const matcher = input.regex
          ? new RegExp(input.pattern, "i")
          : new RegExp(input.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        const candidates = deps.whiteboard.list({
          ...(input.group === undefined ? {} : { group: input.group }),
          limit: 200,
        });
        const matches: { path: string; line: number; text: string; context: string[] }[] = [];
        for (const candidate of candidates) {
          if (matches.length >= input.max) break;
          const document = deps.whiteboard.read(candidate.id);
          if (document === null) continue;
          const lines = document.text.split("\n");
          for (const [index, line] of lines.entries()) {
            if (!matcher.test(line)) continue;
            matches.push({
              path: document.path,
              line: index + 1,
              text: line.slice(0, 300),
              context: lines
                .slice(Math.max(0, index - 1), index + 2)
                .map((item) => item.slice(0, 200)),
            });
            if (matches.length >= input.max) break;
          }
          remember(context.runId, [candidate.id]);
        }
        return JSON.stringify({ matches, scanned: candidates.length });
      },
    },
    {
      name: "whiteboard_aggregate",
      description:
        "문서의 값을 결정적으로 셉니다: count(개수), by_bucket(일/주/월 버킷), top_n(필드별 상위), occurrences(정규식 일치 수). 읽지 않고 숫자만 필요할 때 씁니다.",
      parameters: {
        type: "object",
        properties: {
          op: { enum: ["count", "by_bucket", "top_n", "occurrences"] },
          group: { type: "string" },
          source: { type: "string" },
          field: {
            type: "string",
            description: "top_n 대상: source.type, source.accountLabel, kind, status",
          },
          pattern: {
            type: "string",
            description: "occurrences 대상 정규식(문자열을 셀 때는 특수문자 이스케이프)",
          },
          bucket: { enum: ["day", "week", "month"], description: "by_bucket 단위, 기본 day" },
          after: { type: "string" },
          before: { type: "string" },
        },
        required: ["op"],
      },
      action: "read",
      conversation: true,
      execute: async (args) => {
        const input = z
          .object({
            op: z.enum(["count", "by_bucket", "top_n", "occurrences"]),
            group: z.string().min(1).max(512).optional(),
            source: z.string().min(1).max(64).optional(),
            field: z.enum(["source.type", "source.accountLabel", "kind", "status"]).optional(),
            pattern: z.string().min(1).max(200).optional(),
            bucket: z.enum(["day", "week", "month"]).default("day"),
            after: z.string().min(1).optional(),
            before: z.string().min(1).optional(),
          })
          .strict()
          .parse(args);
        const documents = deps.whiteboard.list({
          limit: 200,
          ...(input.group === undefined ? {} : { group: input.group }),
          ...(input.source === undefined ? {} : { source: input.source }),
          ...(input.after === undefined ? {} : { after: input.after }),
          ...(input.before === undefined ? {} : { before: input.before }),
        });
        if (input.op === "count") return JSON.stringify({ count: documents.length });
        if (input.op === "top_n") {
          const key = (document: (typeof documents)[number]) => {
            if (input.field === "source.type") return textOr(document.source["type"], "(없음)");
            if (input.field === "source.accountLabel")
              return textOr(document.source["accountLabel"], "(없음)");
            return document[input.field ?? "kind"];
          };
          const counts = new Map<string, number>();
          for (const document of documents)
            counts.set(key(document), (counts.get(key(document)) ?? 0) + 1);
          const top = [...counts.entries()]
            .toSorted((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
            .slice(0, 20)
            .map(([value, count]) => ({ value, count }));
          return JSON.stringify({ total: documents.length, top });
        }
        if (input.op === "occurrences") {
          if (input.pattern === undefined) throw new WhiteboardError("pattern_required");
          const matcher = new RegExp(input.pattern, "gi");
          let total = 0;
          const byPath: { path: string; count: number }[] = [];
          for (const document of documents) {
            const text = deps.whiteboard.read(document.id)?.text ?? "";
            const count = text.match(matcher)?.length ?? 0;
            total += count;
            if (count > 0) byPath.push({ path: document.path, count });
          }
          return JSON.stringify({ total, documents: byPath.length, byPath });
        }
        const buckets = new Map<string, number>();
        for (const document of documents) {
          const date = new Date(document.updatedAt);
          if (Number.isNaN(date.getTime())) continue;
          const iso = date.toISOString();
          const key = input.bucket === "month" ? iso.slice(0, 7) : iso.slice(0, 10);
          buckets.set(key, (buckets.get(key) ?? 0) + 1);
        }
        return JSON.stringify({
          bucket: input.bucket,
          buckets: [...buckets.entries()]
            .toSorted((left, right) => left[0].localeCompare(right[0]))
            .map(([value, count]) => ({ value, count })),
        });
      },
    },
    {
      name: "whiteboard_read",
      description:
        "화이트보드 문서 하나의 본문을 읽습니다. id 대신 path로도 찾을 수 있고, heading으로 한 절만, head로 앞부분만 읽을 수 있습니다.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          path: { type: "string", description: "목록이 준 path. id가 없을 때 씁니다" },
          heading: { type: "string", description: "한 절만 읽을 때 그 절의 제목" },
          head: { type: "number", description: "앞에서부터 읽을 줄 수" },
        },
      },
      action: "read",
      conversation: true,
      execute: async (args, context) => {
        const input = z
          .object({
            id: z.string().min(1).optional(),
            path: z.string().min(1).max(512).optional(),
            heading: z.string().min(1).max(200).optional(),
            head: z.number().int().min(1).max(2000).optional(),
          })
          .strict()
          .refine((value) => value.id !== undefined || value.path !== undefined)
          .parse(args);
        // A caller may address the document by id or by its path; `read` takes the id.
        const id =
          input.id ?? (input.path === undefined ? null : deps.whiteboard.idForPath(input.path));
        const found = id === null ? null : deps.whiteboard.read(id);
        if (found === null) {
          return JSON.stringify({
            error: "document_not_found",
            ...(input.id === undefined ? {} : { id: input.id }),
            ...(input.path === undefined ? {} : { path: input.path }),
          });
        }
        const document = sliceDocument(found, input.heading, input.head);
        remember(context.runId, [document.id]);
        return JSON.stringify(document);
      },
    },
    {
      name: "whiteboard_write",
      description:
        "화이트보드의 지정한 종류 루트 아래에 새 Markdown 문서를 만듭니다. 기존 경로는 덮지 않고 whiteboard_update를 씁니다.",
      parameters: {
        type: "object",
        properties: writeFields,
        required: ["path", "kind", "title", "text"],
      },
      action: "edit",
      conversation: true,
      execute: async (args, context) => {
        const input = writeSchema.parse(args);
        const document = deps.whiteboard.write({
          path: input.path,
          kind: input.kind,
          title: input.title,
          text: input.text,
          ...(input.status === undefined ? {} : { status: input.status }),
          source: { type: "agent", id: context.runId },
        });
        remember(context.runId, [document.id]);
        return JSON.stringify({ document });
      },
    },
    {
      name: "whiteboard_update",
      description:
        "사용자나 에이전트가 쓴 문서의 본문/상태를 갱신합니다. 마지막으로 읽은 hash가 현재 hash와 같아야 합니다.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          expectedHash: { type: "string" },
          text: { type: "string" },
          status: { enum: statuses },
        },
        required: ["id", "expectedHash"],
      },
      action: "edit",
      conversation: true,
      execute: async (args, context) => {
        const input = z
          .object({
            id: z.string().min(1),
            expectedHash: z.string().regex(/^[a-f0-9]{64}$/),
            text: textSchema.optional(),
            status: z.enum(statuses).optional(),
          })
          .strict()
          .refine((value) => value.text !== undefined || value.status !== undefined)
          .parse(args);
        const current = deps.whiteboard.read(input.id);
        if (!current) throw new WhiteboardError("document_not_found");
        const owner = current.source["type"];
        if (owner !== "user" && owner !== "agent") {
          throw new WhiteboardError("operational_document_read_only");
        }
        const document = deps.whiteboard.update({
          id: input.id,
          expectedHash: input.expectedHash,
          ...(input.text === undefined ? {} : { text: input.text }),
          ...(input.status === undefined ? {} : { status: input.status }),
        });
        remember(context.runId, [document.id]);
        return JSON.stringify({ document });
      },
    },
  ];
}
