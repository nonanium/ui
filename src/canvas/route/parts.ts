import { createElement } from "react";
import {
  ArrowDownUp,
  Database,
  Funnel,
  GitBranch,
  Hash,
  ListEnd,
  Merge,
  Scissors,
  TableProperties,
} from "../../icons/index.js";

import { luaString, sqlIdentifier, sqlLiteral } from "./targets.js";
import type { RouteParamDef, RoutePart } from "./types.js";

const rows = { id: "in", label: "Rows", type: "rows" };
const out = { id: "out", label: "Rows", type: "rows" };

const operators = ["=", "!=", ">", ">=", "<", "<=", "contains"];
const condition: RouteParamDef[] = [
  { key: "field", label: "Field", kind: "text", default: "status" },
  {
    key: "operator",
    label: "Operator",
    kind: "select",
    default: "=",
    options: operators.map((value) => ({ value })),
  },
  { key: "value", label: "Value", kind: "text", default: "active" },
];

type Params = Record<string, unknown>;
const isNumber = (value: unknown) =>
  /^-?\d+(\.\d+)?$/.test(String(value ?? ""));

function luaCondition({ field, operator, value }: Params, negate = false) {
  const op = operators.find((op) => op === operator) ?? "=";
  const left = `row[${luaString(field)}]`;
  const right = isNumber(value) ? String(value) : luaString(value);
  const test =
    op === "contains"
      ? `string.find(tostring(${left}), ${luaString(value)}, 1, true) ~= nil`
      : `${left} ${op === "!=" ? "~=" : op === "=" ? "==" : op} ${right}`;
  return negate ? `not (${test})` : test;
}

function sqlCondition({ field, operator, value }: Params, negate = false) {
  const op = operators.find((op) => op === operator) ?? "=";
  const test =
    op === "contains"
      ? `${sqlIdentifier(field)} LIKE ${sqlLiteral(`%${value}%`)}`
      : `${sqlIdentifier(field)} ${op === "!=" ? "<>" : op} ${sqlLiteral(value)}`;
  return negate ? `NOT (${test})` : test;
}

const rowLimit = (value: unknown) => {
  const count = Number(value);
  return Number.isFinite(count)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(count)))
    : 0;
};

const fieldList = (value: unknown) =>
  String(value ?? "")
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);

const icon = (component: Parameters<typeof createElement>[0]) =>
  createElement(component);

// Example data-pipeline parts that compile to Lua and SQL.
export const dataflowParts: RoutePart[] = [
  {
    type: "table",
    label: "Table",
    category: "Sources",
    description: "Read every row of a table.",
    icon: icon(Database),
    outputs: [out],
    params: [{ key: "table", label: "Table", kind: "text", default: "users" }],
    compile: {
      lua: ({ params }) => `query(${luaString(params.table)})`,
      sql: ({ params }) => `SELECT * FROM ${sqlIdentifier(params.table)}`,
    },
  },
  {
    type: "filter",
    label: "Funnel",
    category: "Transform",
    description: "Keep rows matching a condition.",
    icon: icon(Funnel),
    inputs: [rows],
    outputs: [out],
    params: condition,
    compile: {
      lua: ({ input, params }) =>
        `filter(${input()}, function(row) return ${luaCondition(params)} end)`,
      sql: ({ input, params }) =>
        `SELECT * FROM ${input()} WHERE ${sqlCondition(params)}`,
    },
  },
  {
    type: "branch",
    label: "Branch",
    category: "Flow",
    description: "Split rows by a condition.",
    icon: icon(GitBranch),
    inputs: [rows],
    outputs: [
      { id: "true", label: "Match", type: "rows" },
      { id: "false", label: "Else", type: "rows" },
    ],
    params: condition,
    compile: {
      lua: ({ input, params }) => ({
        true: `filter(${input()}, function(row) return ${luaCondition(params)} end)`,
        false: `filter(${input()}, function(row) return ${luaCondition(params, true)} end)`,
      }),
      sql: ({ input, params }) => ({
        true: `SELECT * FROM ${input()} WHERE ${sqlCondition(params)}`,
        false: `SELECT * FROM ${input()} WHERE ${sqlCondition(params, true)}`,
      }),
    },
  },
  {
    type: "pick",
    label: "Pick fields",
    category: "Transform",
    description: "Keep only the listed fields.",
    icon: icon(TableProperties),
    inputs: [rows],
    outputs: [out],
    params: [
      {
        key: "fields",
        label: "Fields",
        kind: "text",
        default: "id, name",
        placeholder: "id, name",
      },
    ],
    compile: {
      lua: ({ input, params }) =>
        `map(${input()}, function(row) return { ${fieldList(params.fields)
          .map((f) => `[${luaString(f)}] = row[${luaString(f)}]`)
          .join(", ")} } end)`,
      sql: ({ input, params }) =>
        `SELECT ${fieldList(params.fields).map(sqlIdentifier).join(", ") || "*"} FROM ${input()}`,
    },
  },
  {
    type: "sort",
    label: "Sort",
    category: "Transform",
    icon: icon(ArrowDownUp),
    inputs: [rows],
    outputs: [out],
    params: [
      { key: "field", label: "Field", kind: "text", default: "created_at" },
      {
        key: "descending",
        label: "Descending",
        kind: "boolean",
        default: true,
      },
    ],
    compile: {
      lua: ({ input, params }) =>
        `sort_by(${input()}, ${luaString(params.field)}, ${params.descending ? "true" : "false"})`,
      sql: ({ input, params }) =>
        `SELECT * FROM ${input()} ORDER BY ${sqlIdentifier(params.field)} ${params.descending ? "DESC" : "ASC"}`,
    },
  },
  {
    type: "limit",
    label: "Limit",
    category: "Transform",
    icon: icon(Scissors),
    inputs: [rows],
    outputs: [out],
    params: [{ key: "count", label: "Rows", kind: "number", default: 10 }],
    compile: {
      lua: ({ input, params }) =>
        `limit(${input()}, ${rowLimit(params.count)})`,
      sql: ({ input, params }) =>
        `SELECT * FROM ${input()} LIMIT ${rowLimit(params.count)}`,
    },
  },
  {
    type: "merge",
    label: "Merge",
    category: "Flow",
    description: "Combine every connected stream.",
    icon: icon(Merge),
    inputs: [rows],
    outputs: [out],
    compile: {
      lua: ({ input }) => input(),
      sql: ({ input }) => `SELECT * FROM ${input()}`,
    },
  },
  {
    type: "count",
    label: "Count",
    category: "Aggregate",
    description: "Number of rows.",
    icon: icon(Hash),
    inputs: [rows],
    outputs: [{ id: "out", label: "Count", type: "number" }],
    compile: {
      lua: ({ input }) => `#${input()}`,
      sql: ({ input }) => `SELECT COUNT(*) AS count FROM ${input()}`,
    },
  },
  {
    type: "output",
    label: "Output",
    category: "Sinks",
    description: "Name a result of the route.",
    icon: icon(ListEnd),
    sink: true,
    inputs: [{ id: "in", label: "Value", type: "any" }],
    params: [{ key: "name", label: "Name", kind: "text", default: "result" }],
    compile: {
      lua: ({ input, params }) => `emit(${luaString(params.name)}, ${input()})`,
      sql: ({ input, params }) =>
        `-- ${String(params.name).replace(/[\r\n]/g, " ")}\nSELECT * FROM ${input()}`,
    },
  },
];
