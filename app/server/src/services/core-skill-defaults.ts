import {
  PAPERCLIP_OPERATIONAL_SKILL_KEY,
  readPaperclipSkillSyncPreference,
  writePaperclipSkillSyncPreference,
} from "@paperclipai/adapter-utils/server-utils";
import type { AgentDesiredSkillEntry } from "@paperclipai/shared";
import { findActiveServerAdapter } from "../adapters/index.js";
import { ONBOARDING_FIRST_TASK_SKILL_KEY, PAPERCLIP_CORE_SKILL_KEYS } from "./company-skills.js";

/**
 * The core Paperclip skills (instructions for working in Paperclip, not authority) an agent on this
 * adapter should start with, or undefined when the adapter cannot take skills. Used for a CEO or the
 * board-onboarding first agent on hire, and (GH-16) for every agent approved through an invite join.
 */
export function coreSkillSelectionsForAdapter(
  adapterType: string,
  adapterConfig?: Record<string, unknown>,
  options: { withOnboardingFirstTask?: boolean } = {},
): AgentDesiredSkillEntry[] | undefined {
  if (adapterType === "paperclip_runner" && ["openai_dot", "grok_bot"].includes(String(adapterConfig?.provider))) return undefined;
  const adapter = findActiveServerAdapter(adapterType);
  if (!adapter?.listSkills && !adapter?.syncSkills) return undefined;
  const keys = options.withOnboardingFirstTask
    ? [...PAPERCLIP_CORE_SKILL_KEYS, ONBOARDING_FIRST_TASK_SKILL_KEY]
    : PAPERCLIP_CORE_SKILL_KEYS;
  return keys
    .filter((key) => adapterType !== "paperclip_runner" || key !== PAPERCLIP_OPERATIONAL_SKILL_KEY)
    .map((key) => ({ key, versionId: null }));
}

/** Adds the core skills to an adapter config's skill preference, keeping any skills it already asks for first. */
export function withCoreSkillDefaults(adapterType: string, adapterConfig: Record<string, unknown>) {
  const core = coreSkillSelectionsForAdapter(adapterType, adapterConfig);
  if (!core) return adapterConfig;
  const current = readPaperclipSkillSyncPreference(adapterConfig).desiredSkillEntries;
  const merged = [...current];
  for (const entry of core) if (!merged.some((existing) => existing.key === entry.key)) merged.push(entry);
  return writePaperclipSkillSyncPreference(adapterConfig, merged);
}
