import { useEffect, useRef, useState } from "react";
import { Undo2 } from "../../icons/index.js";

import { Button } from "../../cmp/button";
import { Textarea } from "../../cmp/textarea";
import { useTheme } from "../Provider";

function hasBalancedBlocks(css: string) {
  return css.split("{").length === css.split("}").length;
}

export function CustomCssPicker() {
  const { selectedTheme, isBuiltinTheme, updateSelectedStyle } = useTheme();
  const customCss = selectedTheme.customCss;
  const [editStart, setEditStart] = useState({
    id: selectedTheme.id,
    css: customCss,
  });
  const forking = useRef(false);
  const canUndo =
    editStart.id === selectedTheme.id && customCss !== editStart.css;

  // Keep the undo point when the theme only changed because this edit forked a template.
  useEffect(() => {
    setEditStart((start) =>
      forking.current
        ? { ...start, id: selectedTheme.id }
        : { id: selectedTheme.id, css: selectedTheme.customCss },
    );
    forking.current = false;
  }, [selectedTheme.id]);
  const valid = hasBalancedBlocks(customCss);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {!valid && <p className="text-destructive">Invalid Syntax</p>}
      <Textarea
        value={customCss}
        onFocus={() => setEditStart({ id: selectedTheme.id, css: customCss })}
        onChange={(event) => {
          forking.current = isBuiltinTheme(selectedTheme.id);
          updateSelectedStyle({ customCss: event.currentTarget.value });
        }}
        placeholder={":root {\n  --primary: oklch(0.6 0.2 260);\n}"}
        spellCheck={false}
        className="min-h-80 resize-y font-mono text-xs leading-relaxed"
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-fit"
        disabled={!canUndo}
        onClick={() => {
          updateSelectedStyle({ customCss: editStart.css });
        }}
      >
        <Undo2 data-icon="inline-start" /> Undo edits
      </Button>
    </div>
  );
}
