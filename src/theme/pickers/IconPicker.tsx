import { useRef, useState } from "react";
import { Upload } from "../../icons/index.js";

import { Button } from "../../cmp/button";

import { convertThemeIcon } from "../icon";

export function IconPicker({
  logo,
  onLogoChange,
}: {
  logo: string;
  onLogoChange: (logo: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const dataUrl = await convertThemeIcon(file);
      setError("");
      onLogoChange(dataUrl);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not process the image.",
      );
    }
  };

  return (
    <>
      <Button
        variant="outline"
        size="icon"
        aria-label="Change icon"
        title="Change icon"
        className="group relative shrink-0 overflow-hidden p-0"
        onClick={() => inputRef.current?.click()}
      >
        <img src={logo} alt="" className="size-full object-contain" />
        <span className="absolute inset-0 hidden items-center justify-center bg-background/70 group-hover:flex group-focus-visible:flex">
          <Upload className="size-4" />
        </span>
      </Button>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(event) => {
          void handleFile(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      {error && <p className="order-last text-sm text-destructive">{error}</p>}
    </>
  );
}
