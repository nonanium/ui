import { Tabs, TabsList, TabsTrigger } from "../../cmp/tabs";
import type { ThemePolarity } from "../types";
import { useTheme } from "../Provider";

export function PolarityPicker() {
  const { themePolarity, setThemePolarity, resolvedPolarity } = useTheme();

  return (
    <Tabs
      value={themePolarity}
      onValueChange={(value) => setThemePolarity(value as ThemePolarity)}
    >
      <TabsList>
        <TabsTrigger value="system">
          {themePolarity === "system"
            ? `System (${resolvedPolarity})`
            : "System"}
        </TabsTrigger>
        <TabsTrigger value="light">Light</TabsTrigger>
        <TabsTrigger value="dark">Dark</TabsTrigger>
      </TabsList>
    </Tabs>
  );
}
