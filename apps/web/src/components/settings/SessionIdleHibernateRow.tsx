import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { msg, useGT, useMessages } from "gt-react";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const SESSION_IDLE_HIBERNATE_OPTIONS = [
  { value: "default", minutes: null, label: msg("Default (2–30 min)") },
  { value: "1", minutes: 1, label: msg("1 minute") },
  { value: "2", minutes: 2, label: msg("2 minutes") },
  { value: "5", minutes: 5, label: msg("5 minutes") },
  { value: "15", minutes: 15, label: msg("15 minutes") },
  { value: "30", minutes: 30, label: msg("30 minutes") },
  { value: "60", minutes: 60, label: msg("1 hour") },
  { value: "120", minutes: 120, label: msg("2 hours") },
  { value: "0", minutes: 0, label: msg("Never", { $context: "idle session hibernation timeout" }) },
] as const;

function sessionIdleHibernateOptionValue(minutes: number | null): string {
  return minutes === null ? "default" : String(minutes);
}

export function SessionIdleHibernateRow() {
  const setting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const gt = useGT();
  const messages = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["sessionIdleHibernateMinutes"]);
  const currentValue = mixed
    ? null
    : sessionIdleHibernateOptionValue(settings.sessionIdleHibernateMinutes);

  if (
    !connectedEnvironments.every(
      (target) => target.serverConfig?.environment.capabilities.threadHibernate === true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      settingKeys={["sessionIdleHibernateMinutes"]}
      mixed={mixed}
      {...setting("session-idle-hibernate")}
      description={gt(
        "Release idle provider processes after this period to free memory. Context restores automatically on your next message.",
      )}
      resetAction={
        settings.sessionIdleHibernateMinutes !==
        DEFAULT_UNIFIED_SETTINGS.sessionIdleHibernateMinutes ? (
          <SettingResetButton
            ariaLabel={gt("Reset idle session hibernation timeout to default")}
            onClick={() =>
              updateSettings({
                sessionIdleHibernateMinutes: DEFAULT_UNIFIED_SETTINGS.sessionIdleHibernateMinutes,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={currentValue}
          onValueChange={(value) => {
            const option = SESSION_IDLE_HIBERNATE_OPTIONS.find(
              (candidate) => candidate.value === value,
            );
            if (option !== undefined) {
              updateSettings({ sessionIdleHibernateMinutes: option.minutes });
            }
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-56"
            aria-label={gt("Hibernate idle sessions")}
          >
            <SelectValue>
              {(value: string | null) => {
                if (value === null) return gt("Mixed");
                const option = SESSION_IDLE_HIBERNATE_OPTIONS.find(
                  (candidate) => candidate.value === value,
                );
                if (option !== undefined) return messages(option.label);
                const parsed = Number(value);
                return Number.isFinite(parsed) && parsed > 0
                  ? gt("{minutes} min", { minutes: parsed })
                  : undefined;
              }}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {SESSION_IDLE_HIBERNATE_OPTIONS.map((option) => (
              <SelectItem hideIndicator key={option.value} value={option.value}>
                {messages(option.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
