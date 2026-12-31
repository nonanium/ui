import { useId } from "react";

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "../../cmp/accordion";
import { Input } from "../../cmp/input";
import { Label } from "../../cmp/label";
import { LabeledSwitch } from "../../cmp/settings-fields";
import { Tabs, TabsList, TabsTrigger } from "../../cmp/tabs";
import { useNonaniumSettings, type IconSet } from "../../settings";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../cmp/select";
import { LabeledSlider, Slider } from "../../cmp/slider";
import { ThemeActions, ThemeSelector } from "../BaseThemeSelector";
import { useTheme } from "../Provider";
import type { ThemeFontFamily, ThemeMonoFontFamily } from "../types";
import { CustomCssPicker } from "./CustomCssPicker";
import { IconPicker } from "./IconPicker";
import { PolarityPicker } from "./PolarityPicker";
import { RulesEditor } from "./RulesEditor";
import { TokenEditor } from "./TokenEditor";

const FONT_OPTIONS: { value: ThemeFontFamily; label: string }[] = [
  { value: "system", label: "System" },
  { value: "public-sans", label: "Public Sans" },
  { value: "dm-sans", label: "DM Sans" },
  { value: "lexend", label: "Lexend" },
  { value: "inter", label: "Inter" },
  { value: "roboto", label: "Roboto" },
  { value: "open-sans", label: "Open Sans" },
  { value: "noto-sans", label: "Noto Sans" },
  { value: "source-serif-4", label: "Source Serif 4" },
  { value: "atkinson-hyperlegible-next", label: "Atkinson Hyperlegible Next" },
  { value: "opendyslexic", label: "OpenDyslexic" },
];

const MONO_FONT_OPTIONS: { value: ThemeMonoFontFamily; label: string }[] = [
  { value: "system", label: "System monospace" },
  { value: "jetbrains-mono", label: "JetBrains Mono" },
  { value: "fira-code", label: "Fira Code" },
  { value: "source-code-pro", label: "Source Code Pro" },
  { value: "roboto-mono", label: "Roboto Mono" },
  { value: "geist-mono", label: "Geist Mono" },
  { value: "noto-sans-mono", label: "Noto Sans Mono" },
];

function FontSelect<Font extends string>({
  id,
  label,
  value,
  options,
  onSelect,
}: {
  id: string;
  label: string;
  value: Font;
  options: { value: Font; label: string }[];
  onSelect: (value: Font) => void;
}) {
  return (
    <div className="grid gap-2 text-sm">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value}
        onValueChange={(next) => {
          if (next !== null) onSelect(next);
        }}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue>
            {options.find((option) => option.value === value)?.label}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function ThemeCustomizer() {
  const soundId = useId();
  const typingSoundId = useId();
  const { settings, updateSettings } = useNonaniumSettings();
  const fontId = useId();
  const monoFontId = useId();
  const { selectedTheme, resolvedPolarity, updateSelectedStyle } = useTheme();
  const sounds = [
    {
      id: soundId,
      label: "Interaction sounds",
      enabled: settings.sounds?.enabled === true,
      volume: settings.sounds?.volume ?? 0.25,
      onEnabledChange: (enabled: boolean) =>
        updateSettings({ sounds: { ...settings.sounds, enabled } }),
      onVolumeChange: (volume: number) =>
        updateSettings({ sounds: { ...settings.sounds, volume } }),
    },
    {
      id: typingSoundId,
      label: "Typing sounds",
      enabled: settings.sounds?.typingEnabled === true,
      volume: settings.sounds?.typingVolume ?? 0.35,
      onEnabledChange: (typingEnabled: boolean) =>
        updateSettings({ sounds: { ...settings.sounds, typingEnabled } }),
      onVolumeChange: (typingVolume: number) =>
        updateSettings({ sounds: { ...settings.sounds, typingVolume } }),
    },
  ];

  return (
    <div className="@container flex w-full min-w-0 flex-col gap-6">
      <section className="flex min-w-0 flex-col gap-4">
        <h2 className="font-heading font-semibold">Mode</h2>
        <PolarityPicker />
      </section>

      <section className="flex min-w-0 flex-col gap-4">
        <h2 className="font-heading font-semibold">Icons</h2>
        <Tabs
          value={settings.iconSet ?? "lucide"}
          onValueChange={(value) =>
            updateSettings({ iconSet: value as IconSet })
          }
        >
          <TabsList>
            <TabsTrigger value="lucide">Lucide</TabsTrigger>
            <TabsTrigger value="pierre">Pierre</TabsTrigger>
          </TabsList>
        </Tabs>
      </section>

      <section className="flex min-w-0 flex-col gap-4">
        <h2 className="font-heading font-semibold">Theme</h2>
        <ThemeSelector />
        <div className="flex flex-wrap items-center gap-2">
          <IconPicker
            logo={selectedTheme.logo}
            onLogoChange={(logo) => updateSelectedStyle({ logo })}
          />
          <Input
            aria-label="Theme name"
            className="min-w-0 flex-1 @md:max-w-xs"
            value={selectedTheme.title}
            onChange={(event) =>
              updateSelectedStyle({ title: event.target.value })
            }
          />
          <ThemeActions />
        </div>
      </section>

      <Accordion defaultValue={["colors"]}>
        <AccordionItem value="colors">
          <AccordionTrigger>Colors</AccordionTrigger>
          <AccordionContent className="pt-2">
            <TokenEditor mode={resolvedPolarity} />
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="typography">
          <AccordionTrigger>Typography</AccordionTrigger>
          <AccordionContent className="grid gap-6 pt-2 @2xl:grid-cols-3">
            <FontSelect
              id={fontId}
              label="Font"
              value={selectedTheme.design.fontFamily}
              options={FONT_OPTIONS}
              onSelect={(value) =>
                updateSelectedStyle((theme) => ({
                  design: { ...theme.design, fontFamily: value },
                }))
              }
            />
            <FontSelect
              id={monoFontId}
              label="Monospace font"
              value={selectedTheme.design.monoFontFamily}
              options={MONO_FONT_OPTIONS}
              onSelect={(value) =>
                updateSelectedStyle((theme) => ({
                  design: { ...theme.design, monoFontFamily: value },
                }))
              }
            />
            <LabeledSlider
              label="Font scale"
              value={selectedTheme.design.fontScale}
              min={0.875}
              max={1.2}
              step={0.025}
              formatValue={(v) => `${Math.round(v * 100)}%`}
              onValueChange={(value) =>
                updateSelectedStyle((theme) => ({
                  design: { ...theme.design, fontScale: value },
                }))
              }
            />
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="sounds">
          <AccordionTrigger>Sounds</AccordionTrigger>
          <AccordionContent className="flex flex-col gap-4 pt-2">
            {sounds.map((sound) => (
              <div
                key={sound.id}
                className="grid grid-cols-[minmax(0,1fr)_8rem] items-center gap-x-6 @md:grid-cols-[12rem_12rem]"
              >
                <LabeledSwitch
                  id={sound.id}
                  label={sound.label}
                  checked={sound.enabled}
                  onCheckedChange={sound.onEnabledChange}
                />
                {sound.enabled && (
                  <Slider
                    aria-label={`${sound.label} volume`}
                    value={[Math.round(sound.volume * 100)]}
                    min={0}
                    max={100}
                    step={1}
                    onValueChange={(value) =>
                      sound.onVolumeChange(
                        (Array.isArray(value) ? value[0] : value) / 100,
                      )
                    }
                  />
                )}
              </div>
            ))}
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="rules">
          <AccordionTrigger>Component styles</AccordionTrigger>
          <AccordionContent className="pt-2">
            <RulesEditor />
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="css">
          <AccordionTrigger>Custom CSS</AccordionTrigger>
          <AccordionContent className="pt-2">
            <CustomCssPicker />
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  );
}

export const StylePicker = ThemeCustomizer;
