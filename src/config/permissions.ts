import type { PermissionsPreset } from '../types/index.ts';

type PermissionsBlock = { allow?: string[]; defaultMode?: string };
type PermissionSettings = {
  permissions?: PermissionsBlock;
  skipDangerousModePermissionPrompt?: boolean;
};

// Read, Glob, Grep require no permission in Claude Code — they're free tools.
// Only Bash, Edit, Write, WebFetch, WebSearch, NotebookEdit gate prompts.
const PRESETS: Record<PermissionsPreset, PermissionsBlock> = {
  // File edits/writes skip prompts; Bash still prompts.
  conservative: { allow: ['Edit', 'Write'] },
  // All typical dev ops skip prompts; network tools still prompt.
  moderate: { allow: ['Bash', 'Edit', 'Write'] },
  // Bypass all permission prompts — Docker provides the trust boundary.
  permissive: { defaultMode: 'bypassPermissions' },
};

export function expandPermissionsPreset(
  preset: PermissionsPreset | undefined,
): PermissionSettings {
  if (!preset) {
    return {};
  }
  return {
    permissions: PRESETS[preset],
    // Choosing the preset is the consent; with ephemeral state Claude would
    // otherwise ask again on every start.
    ...(preset === 'permissive'
      ? { skipDangerousModePermissionPrompt: true }
      : {}),
  };
}
