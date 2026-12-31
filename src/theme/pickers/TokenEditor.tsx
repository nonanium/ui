import { useEffect, useId, useState } from "react";
import {
  ChevronDown,
  Plus,
  RotateCcw,
  TriangleAlert,
  X,
} from "../../icons/index.js";

import { Button } from "../../cmp/button";
import { Input } from "../../cmp/input";
import { Label } from "../../cmp/label";
import { cn } from "../../lib/utils";
import { findTheme } from "../presets";
import { useTheme } from "../Provider";
import type { ResolvedThemePolarity, ThemeTokens } from "../types";
import {
  contrastRatio,
  prefersDarkText,
  resolveCssColor,
  rgbaToHex,
  type RgbaColor,
} from "../utils";

import { ColorSwatch } from "./ColorPicker";

type TokenRow = { name: string; foreground?: string };

const FAMILIES: { label: string; main?: string; rows: TokenRow[] }[] = [
  {
    label: "Surfaces",
    main: "--background",
    rows: [
      { name: "--background", foreground: "--foreground" },
      { name: "--card", foreground: "--card-foreground" },
      { name: "--popover", foreground: "--popover-foreground" },
      { name: "--muted", foreground: "--muted-foreground" },
      { name: "--border" },
      { name: "--input" },
      { name: "--markdown-code-background" },
    ],
  },
  {
    label: "Primary",
    main: "--primary",
    rows: [
      { name: "--primary", foreground: "--primary-foreground" },
      { name: "--primary-foreground-alt" },
      { name: "--ring" },
    ],
  },
  {
    label: "Accent",
    main: "--accent",
    rows: [
      { name: "--accent", foreground: "--accent-foreground" },
      { name: "--secondary", foreground: "--secondary-foreground" },
    ],
  },
  {
    label: "Destructive",
    main: "--destructive",
    rows: [{ name: "--destructive", foreground: "--destructive-foreground" }],
  },
  {
    label: "Sidebar",
    main: "--sidebar",
    rows: [
      { name: "--sidebar", foreground: "--sidebar-foreground" },
      { name: "--sidebar-primary", foreground: "--sidebar-primary-foreground" },
      { name: "--sidebar-accent", foreground: "--sidebar-accent-foreground" },
      { name: "--sidebar-border" },
      { name: "--sidebar-ring" },
    ],
  },
  {
    label: "Charts",
    rows: [1, 2, 3, 4, 5].map((index) => ({ name: `--chart-${index}` })),
  },
];

function rowTokenNames({ name, foreground }: TokenRow) {
  return foreground ? [name, foreground] : [name];
}

const KNOWN_TOKEN_NAMES = FAMILIES.flatMap(({ rows }) =>
  rows.flatMap(rowTokenNames),
);

const WHITE = { r: 255, g: 255, b: 255, a: 1 };

function over(top: RgbaColor, bottom: RgbaColor) {
  return {
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  };
}

/** Tokens a quick color writes, derived from it with CSS so they follow later edits. */
function deriveTokens(name: string, color: string): ThemeTokens {
  const rgba = resolveCssColor(color);
  const dark =
    !rgba ||
    prefersDarkText(over(rgba, resolveCssColor("var(--background)") ?? WHITE));
  const edge = dark ? "black" : "white";
  const mix = (amount: number, other = "var(--foreground)") =>
    `color-mix(in oklch, var(--background) ${amount}%, ${other})`;

  if (name === "--background")
    return {
      "--background": color,
      "--foreground": mix(8, edge),
      "--card": mix(95),
      "--card-foreground": "var(--foreground)",
      "--popover": "var(--card)",
      "--popover-foreground": "var(--foreground)",
      "--secondary": mix(88),
      "--secondary-foreground": "var(--foreground)",
      "--muted": mix(93),
      "--muted-foreground": mix(42),
      "--accent": mix(88),
      "--accent-foreground": "var(--foreground)",
      "--border": mix(85),
      "--input": mix(80),
      "--sidebar": mix(96, edge),
      "--sidebar-foreground": "var(--foreground)",
      "--sidebar-accent": "var(--accent)",
      "--sidebar-accent-foreground": "var(--accent-foreground)",
      "--sidebar-border": "var(--border)",
      "--markdown-code-background": "var(--card)",
    };

  const foreground = `color-mix(in oklch, var(${name}) ${dark ? 15 : 8}%, ${edge})`;
  if (name === "--primary")
    return {
      "--primary": color,
      "--primary-foreground": foreground,
      "--primary-foreground-alt":
        "color-mix(in oklch, var(--primary) 75%, var(--foreground))",
      "--ring": "var(--primary)",
      "--sidebar-primary": "var(--primary)",
      "--sidebar-primary-foreground": "var(--primary-foreground)",
      "--sidebar-ring": "var(--ring)",
    };
  return { [name]: color, [`${name}-foreground`]: foreground };
}

const TOKEN_LABELS: Record<string, string> = {
  "--primary-foreground-alt": "Primary text",
  "--markdown-code-background": "Code background",
};

function formatTokenName(name: string) {
  if (TOKEN_LABELS[name]) return TOKEN_LABELS[name];
  const words = name.replace(/^--/, "").split("-");
  return words
    .map((part, index) =>
      index === 0 ? part.charAt(0).toUpperCase() + part.slice(1) : part,
    )
    .join(" ");
}

function useResolvedTokens(themeColorsKey: string) {
  const [colors, setColors] = useState<Record<string, RgbaColor | null>>({});
  useEffect(() => {
    const root = getComputedStyle(document.documentElement);
    setColors(
      Object.fromEntries(
        KNOWN_TOKEN_NAMES.map((name) => [
          name,
          root.getPropertyValue(name).trim()
            ? resolveCssColor(`var(${name})`)
            : null,
        ]),
      ),
    );
  }, [themeColorsKey]);
  return colors;
}

function RawValueField({
  name,
  value,
  onValueChange,
  onReset,
}: {
  name: string;
  value: string;
  onValueChange: (value: string) => void;
  onReset?: () => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-1">
      <Label className="font-mono text-xs text-muted-foreground" htmlFor={id}>
        {name}
      </Label>
      <div className="flex items-center gap-1">
        <Input
          id={id}
          value={value}
          placeholder="Default"
          spellCheck={false}
          className="font-mono text-xs"
          onChange={(event) => onValueChange(event.target.value)}
        />
        {onReset && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Reset ${name}`}
            title="Reset to template"
            onClick={onReset}
          >
            <RotateCcw />
          </Button>
        )}
      </div>
    </div>
  );
}

function TokenRowField({
  row,
  tokens,
  isChanged,
  colors,
  palette,
  setToken,
  resetTokens,
  onRemove,
}: {
  row: TokenRow;
  tokens: ThemeTokens;
  isChanged: (names: string[]) => boolean;
  colors: Record<string, RgbaColor | null>;
  palette: { color: string; label: string }[];
  setToken: (name: string, value: string) => void;
  resetTokens: (names: string[]) => void;
  onRemove?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const { foreground } = row;
  const names = rowTokenNames(row);
  const label = formatTokenName(row.name);
  const changed = isChanged(names);
  const background = colors[row.name];
  const text = foreground ? colors[foreground] : null;
  const page = colors["--background"] ?? WHITE;
  const surface = background && over(background, page);
  const ratio =
    surface && text ? contrastRatio(surface, over(text, surface)) : null;

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/60">
      <div className="flex min-w-0 items-center gap-2">
        <div className="flex w-14 shrink-0 -space-x-2">
          <ColorSwatch
            label={label}
            color={`var(${row.name})`}
            palette={palette}
            onColorChange={(color) => setToken(row.name, color)}
          />
          {foreground && (
            <ColorSwatch
              label={formatTokenName(foreground)}
              color={`var(${foreground})`}
              palette={palette}
              onColorChange={(color) => setToken(foreground, color)}
            />
          )}
        </div>
        <button
          type="button"
          aria-expanded={editing}
          className="min-w-0 truncate text-left text-sm"
          onClick={() => setEditing((open) => !open)}
        >
          {label}
        </button>
        {text && (
          <span
            className="shrink-0 rounded-sm px-1.5 text-sm font-medium"
            title={`Text on ${label.toLowerCase()}`}
            style={{
              background: `var(${row.name})`,
              color: `var(${foreground})`,
            }}
          >
            Aa
          </span>
        )}
        {ratio !== null && ratio < 4.5 && (
          <span
            className="flex shrink-0 items-center gap-1 text-xs text-destructive"
            title="Text on this color may be hard to read. Aim for at least 4.5:1."
          >
            <TriangleAlert className="size-3.5" />
            {ratio.toFixed(1)}:1
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center">
          {changed && !onRemove && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Reset ${label}`}
              title="Reset to template"
              onClick={() => resetTokens(names)}
            >
              <RotateCcw />
            </Button>
          )}
          {onRemove && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Remove ${label}`}
              onClick={onRemove}
            >
              <X />
            </Button>
          )}
        </div>
      </div>
      {editing && (
        <div className="grid gap-2 pb-1 @md:grid-cols-2">
          {names.map((name) => (
            <RawValueField
              key={name}
              name={name}
              value={tokens[name] ?? ""}
              onValueChange={(value) => setToken(name, value)}
              onReset={
                !onRemove && isChanged([name])
                  ? () => resetTokens([name])
                  : undefined
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function TokenEditor({ mode }: { mode: ResolvedThemePolarity }) {
  const { selectedTheme, updateSelectedStyle, builtinThemes } = useTheme();
  const [open, setOpen] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState("");
  const tokens = selectedTheme.tokens[mode];
  const baseTokens =
    findTheme(builtinThemes, selectedTheme.baseThemeId ?? selectedTheme.id)
      ?.tokens[mode] ?? null;
  const extraNames = Object.keys(tokens).filter(
    (name) => !KNOWN_TOKEN_NAMES.includes(name),
  );
  const colors = useResolvedTokens(
    `${mode}:${JSON.stringify([tokens, selectedTheme.rules, selectedTheme.customCss])}`,
  );
  const palette = [
    ...FAMILIES.flatMap((family) => (family.main ? [family.main] : [])),
    ...KNOWN_TOKEN_NAMES,
  ]
    .flatMap((name) => {
      const color = colors[name];
      return color?.a === 1
        ? [{ color: rgbaToHex(color), label: formatTokenName(name) }]
        : [];
    })
    .filter(
      (entry, index, all) =>
        all.findIndex((other) => other.color === entry.color) === index,
    )
    .slice(0, 8);

  const setTokens = (patch: ThemeTokens, removed: string[] = []) => {
    updateSelectedStyle((style) => {
      const next = { ...style.tokens[mode], ...patch };
      for (const name of removed) delete next[name];
      return { tokens: { ...style.tokens, [mode]: next } };
    });
  };
  const setToken = (name: string, value: string) =>
    setTokens({ [name]: value });
  const isChanged = (names: string[]) =>
    baseTokens !== null &&
    names.some((name) => (tokens[name] ?? "") !== (baseTokens[name] ?? ""));
  const resetTokens = (names: string[]) => {
    if (!baseTokens) return;
    setTokens(
      Object.fromEntries(
        names
          .filter((name) => name in baseTokens)
          .map((name) => [name, baseTokens[name]]),
      ),
      names.filter((name) => !(name in baseTokens)),
    );
  };

  const addToken = () => {
    const name = newName.trim();
    if (!/^--[A-Za-z0-9-]+$/.test(name)) {
      setError("Variable names must look like --my-variable.");
      return;
    }
    if (name in tokens) {
      setError(`${name} already exists.`);
      return;
    }
    setError("");
    setNewName("");
    setToken(name, "");
  };

  const families: typeof FAMILIES = [
    ...FAMILIES,
    { label: "Variables", rows: extraNames.map((name) => ({ name })) },
  ];
  const rowProps = {
    tokens,
    isChanged,
    colors,
    palette,
    setToken,
    resetTokens,
  };

  return (
    <div className="flex min-w-0 flex-col">
      {families.map((family) => {
        const isOpen = open === family.label;
        const custom = family.label === "Variables";
        const { main } = family;
        const resetNames = main
          ? [
              ...new Set([
                ...family.rows.flatMap(rowTokenNames),
                ...Object.keys(deriveTokens(main, "")),
              ]),
            ]
          : [];
        return (
          <div
            key={family.label}
            className="flex flex-col border-b border-border/60 last-of-type:border-b-0"
          >
            <div className="flex min-h-12 items-center gap-3 py-1.5">
              {main ? (
                <ColorSwatch
                  label={family.label}
                  color={`var(${main})`}
                  palette={palette}
                  onColorChange={(color) =>
                    setTokens(deriveTokens(main, color))
                  }
                  onReset={() => resetTokens(resetNames)}
                  canReset={isChanged(resetNames)}
                />
              ) : (
                <span className="size-8 shrink-0" />
              )}
              <button
                type="button"
                aria-expanded={isOpen}
                className="flex min-w-0 flex-1 items-center gap-3 self-stretch text-left text-sm font-medium"
                onClick={() => setOpen(isOpen ? null : family.label)}
              >
                <span className="w-24 shrink-0 truncate">{family.label}</span>
                <span className="flex min-w-0 gap-1 overflow-hidden">
                  {family.rows.map((row) => (
                    <span
                      key={row.name}
                      className="size-3.5 shrink-0 rounded-full border border-foreground/20"
                      style={{ background: `var(${row.name})` }}
                    />
                  ))}
                  {custom && (
                    <Plus className="size-3.5 text-muted-foreground" />
                  )}
                </span>
                <ChevronDown
                  className={cn(
                    "ml-auto size-4 shrink-0 text-muted-foreground",
                    isOpen && "rotate-180",
                  )}
                />
              </button>
            </div>
            {isOpen && (
              <div className="flex flex-col gap-1 pb-2 pl-8">
                <div className="grid grid-cols-[repeat(auto-fill,minmax(min(16rem,100%),1fr))] gap-x-4">
                  {family.rows.map((row) => (
                    <TokenRowField
                      key={row.name}
                      row={row}
                      {...rowProps}
                      onRemove={
                        custom ? () => setTokens({}, [row.name]) : undefined
                      }
                    />
                  ))}
                </div>
                {custom && (
                  <div className="flex flex-col gap-1.5 p-2">
                    <div className="flex items-center gap-2">
                      <Input
                        value={newName}
                        placeholder="--my-variable"
                        spellCheck={false}
                        aria-label="New variable name"
                        className="max-w-45 font-mono text-xs"
                        onChange={(event) => setNewName(event.target.value)}
                      />
                      <Button variant="outline" onClick={addToken}>
                        <Plus data-icon="inline-start" />
                        Add variable
                      </Button>
                    </div>
                    {error && (
                      <p className="text-sm text-destructive">{error}</p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
      {isChanged(KNOWN_TOKEN_NAMES) && (
        <Button
          variant="ghost"
          className="mt-2 w-fit"
          onClick={() => resetTokens(KNOWN_TOKEN_NAMES)}
        >
          <RotateCcw data-icon="inline-start" />
          Reset colors
        </Button>
      )}
    </div>
  );
}
