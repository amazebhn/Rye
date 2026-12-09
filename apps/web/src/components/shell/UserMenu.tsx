import React from "react";
import { Check, ChevronsUpDown, Monitor, Moon, Settings as SettingsIcon, Sun, SunMoon, User, UserRound } from "lucide-react";
import CodeMenu from "../code/CodeMenu";
import SubmenuRow from "../shared/SubmenuRow";
import { firstName, useUserProfile } from "../../utils/profile";
import { useThemePreference, type ThemePreference } from "../../utils/theme";
import { openAppPath, settingsPath } from "../../utils/routes";

const THEMES: ReadonlyArray<{ value: ThemePreference; label: string; Icon: typeof Sun }> = [
  { value: "system", label: "System", Icon: Monitor },
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
];

/** Your initial on a quiet disc (as Tasks draws you), or a person when there is no name yet. */
function UserDisc({ name }: { name: string }) {
  const initial = firstName(name).slice(0, 1).toUpperCase();
  return (
    <span className="sidebar-user-disc" aria-hidden="true">
      {initial || <User size={12} />}
    </span>
  );
}

/** Theme ▸ in the profile menu: the current choice, and a submenu beside the menu (the shared SubmenuRow). */
function ThemeRow({ onDone }: { onDone: () => void }) {
  const [theme, setTheme] = useThemePreference();
  const current = THEMES.find((t) => t.value === theme) ?? THEMES[0];
  return (
    <SubmenuRow
      icon={<SunMoon size={15} aria-hidden="true" />}
      label="Theme"
      value={current.label}
      menuLabel="Theme"
      subClassName="sidebar-user-submenu"
      anchor="bottom"
    >
      {() =>
        THEMES.map(({ value, label, Icon }) => (
          <button
            key={value}
            type="button"
            role="menuitemradio"
            aria-checked={theme === value}
            className="sidebar-dropdown-item"
            onClick={() => { setTheme(value); onDone(); }}
          >
            <Icon size={15} aria-hidden="true" />
            <span className="submenu-row-label">{label}</span>
            <Check size={14} className={theme === value ? "" : "is-hidden"} aria-hidden="true" />
          </button>
        ))
      }
    </SubmenuRow>
  );
}

/**
 * The sidebar's foot: who you are, opening a menu with the theme and the way into Settings (which used to be a nav
 * item). More goes here later: keep each entry a row of the app's menu.
 */
export default function UserMenu({ active, onOpenSettings }: { active: boolean; onOpenSettings: () => void }) {
  const { name } = useUserProfile();
  const shown = name.trim() || "You";

  return (
    <CodeMenu
      label="Your profile and settings"
      title={name.trim() ? `${name.trim()}: profile, theme and settings` : "Profile, theme and settings"}
      align="left"
      above
      rootClassName="sidebar-user"
      triggerClassName={`sidebar-user-btn${active ? " is-current" : ""}`}
      menuClassName="sidebar-user-menu"
      trigger={
        <>
          <UserDisc name={name} />
          <span className="sidebar-user-name">{shown}</span>
          <ChevronsUpDown size={14} className="sidebar-user-caret" aria-hidden="true" />
        </>
      }
    >
      {(close) => (
        <>
          {name.trim() && <p className="code-menu-heading sidebar-user-heading" title={name.trim()}>{name.trim()}</p>}
          <button
            type="button"
            role="menuitem"
            className="sidebar-dropdown-item"
            onClick={() => { close(); openAppPath(settingsPath("profile")); }}
          >
            <UserRound size={15} aria-hidden="true" />
            <span className="submenu-row-label">Profile</span>
          </button>
          <ThemeRow onDone={close} />
          <div className="sidebar-user-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="sidebar-dropdown-item"
            onClick={() => { close(); onOpenSettings(); }}
          >
            <SettingsIcon size={15} aria-hidden="true" />
            <span className="submenu-row-label">Settings</span>
          </button>
        </>
      )}
    </CodeMenu>
  );
}
