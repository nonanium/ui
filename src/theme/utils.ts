import type { HslColor, ResolvedThemePolarity, ThemePolarity } from "./types";

export const COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)";
export const THEME_VALUES: ThemePolarity[] = ["dark", "light", "system"];
export const COLOR_PICKER_FALLBACK = "#2f9b9b";

export function isTheme(value: string | null): value is ThemePolarity {
  if (value === null) return false;
  return THEME_VALUES.includes(value as ThemePolarity);
}

export function isHexColor(value: string | null): value is string {
  return value !== null && /^#[0-9a-f]{6}$/i.test(value);
}

export function getSystemTheme(): ResolvedThemePolarity {
  if (typeof window === "undefined") return "light";
  if (window.matchMedia(COLOR_SCHEME_QUERY).matches) return "dark";
  return "light";
}

export function disableTransitionsTemporarily() {
  const style = document.createElement("style");
  style.appendChild(
    document.createTextNode(
      "*,*::before,*::after{-webkit-transition:none!important;transition:none!important}",
    ),
  );
  document.head.appendChild(style);

  return () => {
    window.getComputedStyle(document.body);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        style.remove();
      });
    });
  };
}

export function hexToHsl(hex: string): HslColor {
  // Tolerate #rrggbbaa by ignoring the alpha channel.
  const withoutAlpha = /^#[0-9a-f]{8}$/i.test(hex) ? hex.slice(0, 7) : hex;
  const value = isHexColor(withoutAlpha) ? withoutAlpha : COLOR_PICKER_FALLBACK;
  const red = Number.parseInt(value.slice(1, 3), 16) / 255;
  const green = Number.parseInt(value.slice(3, 5), 16) / 255;
  const blue = Number.parseInt(value.slice(5, 7), 16) / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  const delta = max - min;

  if (delta === 0) return { h: 0, s: 0, l: Math.round(lightness * 100) };

  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  let hue = 0;

  if (max === red) hue = ((green - blue) / delta) % 6;
  else if (max === green) hue = (blue - red) / delta + 2;
  else hue = (red - green) / delta + 4;

  return {
    h: Math.round((hue * 60 + 360) % 360),
    s: Math.round(saturation * 100),
    l: Math.round(lightness * 100),
  };
}

export function hslToHex({ h, s, l }: HslColor) {
  const saturation = Math.min(Math.max(s, 0), 100) / 100;
  const lightness = Math.min(Math.max(l, 0), 100) / 100;
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const section = (((h % 360) + 360) % 360) / 60;
  const x = chroma * (1 - Math.abs((section % 2) - 1));
  const [red, green, blue] =
    section < 1
      ? [chroma, x, 0]
      : section < 2
        ? [x, chroma, 0]
        : section < 3
          ? [0, chroma, x]
          : section < 4
            ? [0, x, chroma]
            : section < 5
              ? [x, 0, chroma]
              : [chroma, 0, x];
  const match = lightness - chroma / 2;
  return `#${[red, green, blue]
    .map((channel) =>
      Math.round((channel + match) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

export function readStoredValue<T extends string>(
  key: string | null | undefined,
  validate: (value: string | null) => value is T,
  fallback: T,
  storage?: import("../settings").NonaniumStorage,
) {
  if (!key || typeof window === "undefined") return fallback;

  const value = (storage ?? localStorage).getItem(key);
  return validate(value) ? value : fallback;
}

export function saveStoredValue(
  key: string | null | undefined,
  value: string,
  storage?: import("../settings").NonaniumStorage,
) {
  if (!key || typeof window === "undefined") return;
  (storage ?? localStorage).setItem(key, value);
}

export type RgbaColor = { r: number; g: number; b: number; a: number };
export type HsvaColor = { h: number; s: number; v: number; a: number };

let colorProbe: {
  element: HTMLSpanElement;
  context: CanvasRenderingContext2D;
} | null = null;

/** Resolves any CSS color, including var() and color-mix(), against the document root. */
export function resolveCssColor(css: string): RgbaColor | null {
  if (typeof document === "undefined" || !css.trim()) return null;
  if (!colorProbe) {
    const element = document.createElement("span");
    element.style.display = "none";
    const context = document
      .createElement("canvas")
      .getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    colorProbe = { element, context };
  }
  const { element, context } = colorProbe;
  if (!element.isConnected) document.body.appendChild(element);
  element.style.color = "";
  element.style.color = css;
  if (!element.style.color) return null;

  const computed = getComputedStyle(element).color;
  const rgb = computed.match(/^rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)$/);
  if (rgb) {
    const [r, g, b] = rgb.slice(1, 4).map(Number);
    return { r, g, b, a: rgb[4] === undefined ? 1 : Number(rgb[4]) };
  }

  context.clearRect(0, 0, 1, 1);
  context.fillStyle = computed;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
  return { r, g, b, a: a / 255 };
}

export function rgbaToHex({ r, g, b, a }: RgbaColor) {
  const channels = [r, g, b, ...(a < 1 ? [Math.round(a * 255)] : [])];
  return `#${channels.map((value) => Math.round(value).toString(16).padStart(2, "0")).join("")}`;
}

export function rgbaToHsva({ r, g, b, a }: RgbaColor): HsvaColor {
  const [red, green, blue] = [r / 255, g / 255, b / 255];
  const max = Math.max(red, green, blue);
  const delta = max - Math.min(red, green, blue);
  let hue = 0;
  if (delta !== 0) {
    if (max === red) hue = ((green - blue) / delta) % 6;
    else if (max === green) hue = (blue - red) / delta + 2;
    else hue = (red - green) / delta + 4;
  }
  return {
    h: (hue * 60 + 360) % 360,
    s: max === 0 ? 0 : delta / max,
    v: max,
    a,
  };
}

export function hsvaToRgba({ h, s, v, a }: HsvaColor): RgbaColor {
  const channel = (offset: number) => {
    const k = (offset + h / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255);
  };
  return { r: channel(5), g: channel(3), b: channel(1), a };
}

function relativeLuminance({ r, g, b }: RgbaColor) {
  const [red, green, blue] = [r, g, b].map((value) => {
    const channel = value / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** WCAG contrast ratio between two opaque colors. */
export function contrastRatio(first: RgbaColor, second: RgbaColor) {
  const [light, dark] = [
    relativeLuminance(first),
    relativeLuminance(second),
  ].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

/** Whether black text reads better than white text on this color. */
export function prefersDarkText(color: RgbaColor) {
  const black = { r: 0, g: 0, b: 0, a: 1 };
  const white = { r: 255, g: 255, b: 255, a: 1 };
  return contrastRatio(color, black) >= contrastRatio(color, white);
}
