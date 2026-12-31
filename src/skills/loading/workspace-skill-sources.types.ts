import type { WorkspaceSkillStatusFacts } from "../discovery/status.types.js";
import type { SkillEntry } from "../types.js";
import type { PluginSkillRoot } from "./plugin-skill-root.js";

export type ResolvedSkillDiscoveryLimits = {
  maxCandidatesPerRoot: number;
  maxSkillsLoadedPerSource: number;
  maxSkillFileBytes: number;
};

/** The plugin that ships a reserved skill keeps its name against every other source. */
type DiscoveredSkillEntry = SkillEntry & { reserved?: true };

/** Native discovery facts from the workspace host; Gateway retains filtering and policy. */
export type WorkspaceSkillSources = {
  entries: Array<DiscoveredSkillEntry & { sourceOrder?: number }>;
  executionEntries: DiscoveredSkillEntry[];
  runtime: { platform: string; bins: string[] };
  status?: WorkspaceSkillStatusFacts;
};

export type WorkspaceSkillSourceRequest = {
  sourcePlan: WorkspaceSkillSourcePlan;
  bundledSkillName?: string;
  executionWorkspaceDir?: string;
  limits: ResolvedSkillDiscoveryLimits;
  additionalBins: string[];
  status?: { skillCardKey?: string };
};

export type WorkspaceSkillSource = {
  dir: string;
  source: string;
  pluginId?: string;
  otherOwnerDirs?: string[];
  worktree?: boolean;
  tier: "extra" | "bundled" | "workshop" | "managed" | "personal" | "workspace";
  rejectHardlinks?: boolean;
  reserved?: true;
  /** Original root precedence, retained when discovery is split between hosts. */
  order?: number;
};

export type WorkspaceSkillSourcePlan = {
  workspaceDir: string;
  allowSymlinkTargets?: string[];
  roots: WorkspaceSkillSource[];
  pluginSkillsDir?: string;
  pluginSkillRoots: PluginSkillRoot[];
  managedSkillsDir: string;
  bundledSkillsDir?: string;
  stateDir?: string;
  userHomeDir?: string;
};
