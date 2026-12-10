import { useGT } from "gt-react";

import { Switch } from "../ui/switch";
import {
  setUiExtensionEnabled,
  useUiExtensionEnabled,
  type UiExtensionId,
} from "../uiExtensions/useUiExtensionEnabled";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function ExtensionRow({
  id,
  title,
  description,
}: {
  id: UiExtensionId;
  title: string;
  description: string;
}) {
  const enabled = useUiExtensionEnabled(id);
  return (
    <SettingsRow
      title={title}
      description={description}
      control={
        <Switch
          aria-label={title}
          checked={enabled}
          onCheckedChange={(checked) => setUiExtensionEnabled(id, checked)}
        />
      }
    />
  );
}

export function LocalUiExtensionsSection() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  return (
    <SettingsSection {...searchableSetting("local-ui-extensions")}>
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        {gt(
          "These controls change only this app on this device. They are not shared with servers or peers.",
        )}
      </p>
      <ExtensionRow
        id="edge-glow"
        title={gt("Chat edge glow")}
        description={gt(
          "Tint the chat edge when a turn needs attention, encounters an error, or finishes.",
        )}
      />
      <ExtensionRow
        id="effort-slider"
        title={gt("Reasoning effort slider")}
        description={gt("Choose among the current model’s supported effort levels with a slider.")}
      />
      <ExtensionRow
        id="desk-pet"
        title={gt("Desk pet")}
        description={gt(
          "Show a small paper bird above the composer that reflects the current chat’s activity.",
        )}
      />
    </SettingsSection>
  );
}
