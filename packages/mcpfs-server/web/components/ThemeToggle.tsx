import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { useThemePreference, type ThemePreference } from "../theme";

interface ThemeSegmentedControlProps {
  readonly compact?: boolean;
}

const THEME_OPTIONS: ReadonlyArray<{
  readonly id: ThemePreference;
  readonly label: string;
  readonly Icon: typeof MonitorIcon;
}> = [
  { id: "system", label: "System", Icon: MonitorIcon },
  { id: "light", label: "Light", Icon: SunIcon },
  { id: "dark", label: "Dark", Icon: MoonIcon },
];

export function ThemeSegmentedControl({ compact = false }: ThemeSegmentedControlProps) {
  const { preference, setPreference } = useThemePreference();

  return (
    <div
      className={compact ? "theme-segment theme-segment-compact" : "theme-segment"}
      role="radiogroup"
      aria-label="Theme"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {THEME_OPTIONS.map(({ id, label, Icon }) => {
        const active = preference === id;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={label}
            title={label}
            className="theme-segment-btn"
            data-active={active ? "true" : undefined}
            onClick={() => setPreference(id)}
          >
            <Icon size={compact ? 13 : 14} aria-hidden="true" />
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
}
