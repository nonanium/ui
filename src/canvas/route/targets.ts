import type { RouteTarget } from "./types.js";

const encode = (value: string) =>
  value.replace(/[^a-z0-9]/g, (c) => `_${c.charCodeAt(0).toString(16)}_`);
const reference = (node: string, port: string) => {
  const id = encode(node);
  return `n_${id.length}_${id}_${encode(port)}`;
};

const luaPrelude = `local input = ... or {}
local outputs = {}

local function filter(rows, keep)
  local result = {}
  for _, row in ipairs(rows) do
    if keep(row) then result[#result + 1] = row end
  end
  return result
end

local function map(rows, fn)
  local result = {}
  for i, row in ipairs(rows) do result[i] = fn(row) end
  return result
end

local function concat(...)
  local result = {}
  for _, rows in ipairs({ ... }) do
    if type(rows) == "table" then
      for _, row in ipairs(rows) do result[#result + 1] = row end
    else
      result[#result + 1] = rows
    end
  end
  return result
end

local function sort_by(rows, field, descending)
  local result = concat(rows)
  table.sort(result, function(a, b)
    if descending then return a[field] > b[field] end
    return a[field] < b[field]
  end)
  return result
end

local function limit(rows, count)
  local result = {}
  for i = 1, math.min(count, #rows) do result[i] = rows[i] end
  return result
end

local function emit(name, value) outputs[name] = value end`;

export const luaTarget: RouteTarget = {
  id: "lua",
  label: "Lua",
  reference,
  merge: (refs) =>
    refs.length === 1
      ? refs[0]
      : refs.length
        ? `concat(${refs.join(", ")})`
        : "{}",
  input: "input",
  output: (ref) => `emit("output", ${ref})`,
  assemble: (definitions, results) =>
    [
      luaPrelude,
      definitions.map((d) => `local ${d.reference} = ${d.code}`).join("\n"),
      results.map((r) => r.code).join("\n"),
      "return outputs",
    ]
      .filter(Boolean)
      .join("\n\n") + "\n",
};

export const luaString = (value: unknown) =>
  `"${String(value ?? "").replace(/["\\\x00-\x1f\x7f]/g, (c) =>
    c === '"' || c === "\\"
      ? `\\${c}`
      : `\\${String(c.charCodeAt(0)).padStart(3, "0")}`,
  )}"`;

export const sqlTarget: RouteTarget = {
  id: "sql",
  label: "SQL",
  reference,
  merge: (refs) =>
    refs.length === 1
      ? refs[0]
      : refs.length
        ? `(${refs.map((r) => `SELECT * FROM ${r}`).join(" UNION ALL ")}) AS merged`
        : "(SELECT NULL WHERE FALSE) AS empty",
  input: '"input"',
  output: (ref) => `-- output\nSELECT * FROM ${ref}`,
  assemble: (definitions, results) => {
    const ctes = definitions.length
      ? "WITH\n" +
        definitions
          .map(
            (d) =>
              `  ${d.reference} AS (\n    ${d.code.replace(/\n/g, "\n    ")}\n  )`,
          )
          .join(",\n") +
        "\n"
      : "";
    return results.map((r) => `${ctes}${r.code};`).join("\n\n") + "\n";
  },
};

export const sqlIdentifier = (value: unknown) => {
  const text = String(value ?? "");
  return `"${text.replace(/"/g, '""')}"`;
};

export const sqlLiteral = (value: unknown) => {
  const text = String(value ?? "");
  return /^-?\d+(\.\d+)?$/.test(text) ? text : `'${text.replace(/'/g, "''")}'`;
};
