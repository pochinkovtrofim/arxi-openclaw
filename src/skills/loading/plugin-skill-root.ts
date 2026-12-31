export type PluginSkillRoot = {
  dir: string;
  rejectHardlinks: boolean;
  /** The plugin's manifest reserves the names of the skills under this root. */
  reserved?: true;
};

export type ResolvedPluginSkillRoot = PluginSkillRoot & {
  terminal?: true;
  linkTargets?: string[];
};

export function comparePluginSkillDirNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
