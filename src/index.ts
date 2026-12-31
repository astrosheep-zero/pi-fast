import { getAgentDir, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseServiceTierSettings, type ServiceTierSettings } from "./core/index.ts";
import { createFastExtension } from "./extension.ts";

export { createFastExtension, STATE_ENTRY_TYPE, STATUS_KEY, type FastExtensionOptions } from "./extension.ts";
export * from "./core/index.ts";

function loadGlobalServiceTierSettings(): ServiceTierSettings {
  try {
    // Global Pi settings only: project settings must not alter authenticated provider routing.
    const raw = SettingsManager.create(process.cwd(), getAgentDir(), {
      projectTrusted: false,
    }).getGlobalSettings() as unknown;
    return parseServiceTierSettings(raw);
  } catch {
    return { providers: {} };
  }
}

export default function (pi: ExtensionAPI): void {
  createFastExtension({ loadSettings: loadGlobalServiceTierSettings })(pi);
}
