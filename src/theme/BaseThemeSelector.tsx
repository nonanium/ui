import { useEffect, useRef, useState } from "react";
import { Download, Plus, Trash2, Upload } from "../icons/index.js";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../cmp/alert-dialog";
import { Button } from "../cmp/button";
import { cn } from "../lib/utils";
import { DEFAULT_THEME_DESIGN, isBuiltinThemeId } from "./presets";
import { useTheme } from "./Provider";
import { createRuleId } from "./rule-presets";
import type { Theme, ThemeRule, ThemeTokens } from "./types";

export type ThemeSelectorProps = {
  className?: string;
};

function isTokens(value: unknown): value is ThemeTokens {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.entries(value).every(
      ([name, entry]) =>
        /^--[\w-]+$/.test(name) &&
        typeof entry === "string" &&
        !/[{};]/.test(entry),
    )
  );
}

/** Validates an exported theme file. Throws a readable error when invalid. */
function parseThemeFile(text: string): Omit<Theme, "id"> {
  const data = JSON.parse(text) as Partial<Theme> | null;
  if (
    typeof data?.title !== "string" ||
    !isTokens(data.tokens?.light) ||
    !isTokens(data.tokens?.dark)
  )
    throw new Error("This file is not a theme export.");
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  const rules = (Array.isArray(data.rules) ? data.rules : []).flatMap(
    (rule: Partial<ThemeRule> | null): ThemeRule[] =>
      typeof rule?.selector === "string" &&
      typeof rule.declarations === "string"
        ? [
            {
              id: createRuleId(),
              label: str(rule.label),
              group: str(rule.group),
              mode:
                rule.mode === "light" || rule.mode === "dark"
                  ? rule.mode
                  : "both",
              selector: rule.selector,
              declarations: rule.declarations,
              ...(typeof rule.layer === "string" && { layer: rule.layer }),
            },
          ]
        : [],
  );
  const design = { ...DEFAULT_THEME_DESIGN, ...data.design };

  return {
    title: data.title,
    logo: str(data.logo),
    tokens: { light: data.tokens.light, dark: data.tokens.dark },
    design: {
      fontScale:
        typeof design.fontScale === "number"
          ? Math.min(Math.max(design.fontScale, 0.875), 1.2)
          : DEFAULT_THEME_DESIGN.fontScale,
      fontFamily: design.fontFamily,
      monoFontFamily: design.monoFontFamily,
    },
    rules,
    customCss: str(data.customCss),
    ...(isBuiltinThemeId(data.baseThemeId) && {
      baseThemeId: data.baseThemeId,
    }),
  };
}

function exportTheme(theme: Theme) {
  const { id: _id, ...data } = theme;
  // Built-in logos are app asset URLs that don't resolve elsewhere.
  if (!data.logo.startsWith("data:")) data.logo = "";
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = `${theme.title.trim().replace(/[^\w-]+/g, "-") || "theme"}.theme.json`;
  link.click();
  URL.revokeObjectURL(url);
}

function ThemeCard({
  theme,
  selected,
  onSelect,
}: {
  theme: Theme;
  selected: boolean;
  onSelect: () => void;
}) {
  const { resolvedPolarity } = useTheme();

  return (
    <button
      type="button"
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-xl border p-1.5 text-left outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring",
        selected && "border-primary ring-1 ring-primary",
      )}
      onClick={onSelect}
    >
      <div
        className="flex h-16 gap-1.5 overflow-hidden rounded-lg border p-1.5"
        style={{
          ...Object.fromEntries(
            [
              ...Object.entries(theme.tokens.light),
              ...(resolvedPolarity === "dark"
                ? Object.entries(theme.tokens.dark)
                : []),
            ].filter(([, value]) => value.trim()),
          ),
          background: "var(--background)",
          borderColor: "var(--border)",
        }}
      >
        <div
          className="w-1/4 rounded-md"
          style={{ background: "var(--sidebar)" }}
        />
        <div
          className="flex flex-1 flex-col justify-between rounded-md p-1.5"
          style={{ background: "var(--card)" }}
        >
          <span
            className="text-xs font-semibold"
            style={{ color: "var(--card-foreground)" }}
          >
            Aa
          </span>
          <div className="flex gap-1">
            <span
              className="h-2 w-6 rounded-full"
              style={{ background: "var(--primary)" }}
            />
            <span
              className="h-2 w-3 rounded-full"
              style={{ background: "var(--muted)" }}
            />
          </div>
        </div>
      </div>
      <span className="flex min-w-0 items-center gap-1.5 px-0.5 text-sm">
        {theme.logo && (
          <img
            src={theme.logo}
            alt=""
            className="size-4 shrink-0 rounded-sm object-contain"
          />
        )}
        <span className="truncate">{theme.title}</span>
      </span>
    </button>
  );
}

export function ThemeSelector({ className }: ThemeSelectorProps) {
  const {
    builtinThemes,
    customThemes,
    selectedThemeId,
    selectTheme,
    duplicateTheme,
  } = useTheme();
  const gridRef = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(1);
  const [expanded, setExpanded] = useState(false);

  // Count the tracks CSS actually laid out, so spacing presets and rounding can't disagree.
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const observer = new ResizeObserver(() =>
      setColumns(getComputedStyle(grid).gridTemplateColumns.split(" ").length),
    );
    observer.observe(grid);
    return () => observer.disconnect();
  }, []);

  const themes = [...builtinThemes, ...customThemes];
  const slots = Math.max(1, columns * 2 - 2);
  const overflowing = themes.length > slots + 1;
  if (expanded && !overflowing) setExpanded(false);
  let visible = themes;
  if (overflowing && !expanded) {
    visible = themes.slice(0, slots);
    const selected = themes.find((theme) => theme.id === selectedThemeId);
    if (selected && !visible.includes(selected))
      visible = [...visible.slice(0, -1), selected];
  }

  return (
    <div
      ref={gridRef}
      className={cn(
        "grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2",
        className,
      )}
    >
      <button
        type="button"
        className="flex min-w-0 flex-col gap-2 rounded-xl border border-dashed p-1.5 text-left text-muted-foreground outline-none hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => duplicateTheme(selectedThemeId)}
      >
        <span className="flex h-16 items-center justify-center">
          <Plus className="size-5" />
        </span>
        <span className="px-0.5 text-sm">New theme</span>
      </button>
      {visible.map((theme) => (
        <ThemeCard
          key={theme.id}
          theme={theme}
          selected={theme.id === selectedThemeId}
          onSelect={() => selectTheme(theme.id)}
        />
      ))}
      {overflowing && (
        <button
          type="button"
          className="flex min-w-0 items-center justify-center rounded-xl border border-dashed p-1.5 text-sm text-muted-foreground outline-none hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? "Show less" : `+${themes.length - visible.length} more`}
        </button>
      )}
    </div>
  );
}

/** Export, import and delete for the selected theme. */
export function ThemeActions() {
  const {
    customThemes,
    selectedTheme,
    selectedThemeId,
    deleteTheme,
    importTheme,
    isBuiltinTheme,
  } = useTheme();
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [importError, setImportError] = useState("");
  const importRef = useRef<HTMLInputElement>(null);
  const pendingTheme = customThemes.find(
    (theme) => theme.id === pendingDeleteId,
  );

  const latestImportTheme = useRef(importTheme);
  latestImportTheme.current = importTheme;

  const handleImport = async (file: File | undefined) => {
    if (!file) return;
    setImportError("");
    try {
      const theme = parseThemeFile(await file.text());
      latestImportTheme.current(theme);
    } catch (cause) {
      setImportError(
        cause instanceof SyntaxError
          ? "This file is not valid JSON."
          : cause instanceof Error
            ? cause.message
            : "Could not import this theme.",
      );
    }
  };

  return (
    <>
      <Button
        variant="outline"
        aria-label="Export"
        onClick={() => exportTheme(selectedTheme)}
      >
        <Download data-icon="inline-start" />
        <span className="hidden @md:inline">Export</span>
      </Button>
      <Button
        variant="outline"
        aria-label="Import"
        onClick={() => importRef.current?.click()}
      >
        <Upload data-icon="inline-start" />
        <span className="hidden @md:inline">Import</span>
      </Button>
      <Button
        variant="destructive"
        aria-label="Delete"
        className={isBuiltinTheme(selectedThemeId) ? "invisible" : undefined}
        onClick={() => setPendingDeleteId(selectedThemeId)}
      >
        <Trash2 data-icon="inline-start" />
        <span className="hidden @md:inline">Delete</span>
      </Button>
      <input
        ref={importRef}
        type="file"
        accept="application/json,.json"
        className="hidden"
        onChange={(event) => {
          void handleImport(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      {importError && (
        <p className="basis-full text-sm text-destructive">{importError}</p>
      )}

      <AlertDialog
        open={pendingTheme !== undefined}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {pendingTheme?.title}?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes the theme with all its settings. This
              cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep theme</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (pendingDeleteId) deleteTheme(pendingDeleteId);
                setPendingDeleteId(null);
              }}
            >
              Delete theme
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
