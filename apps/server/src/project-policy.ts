import { realpath, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import type { ServerConfig } from './config.js';

export interface ProjectPolicy {
  isTrusted(workspace: string): boolean;
  agentsMayOpen(workspace: string): boolean;
  allowedWorkspaces: string[];
}

/** Resolve configured paths before starting and fail closed for absent or changed paths. */
export async function createProjectPolicy(projects: ServerConfig['projects']): Promise<ProjectPolicy> {
  const entries = new Map<string, { trusted: boolean; agentsMayOpen: boolean }>();
  for (const project of projects) {
    const canonical = await realpath(project.path);
    if (!(await stat(canonical)).isDirectory()) throw new Error(`Project is not a directory: ${project.path}`);
    if (entries.has(canonical)) throw new Error(`Duplicate project: ${canonical}`);
    entries.set(canonical, { trusted: project.trusted, agentsMayOpen: project.agentsMayOpen });
  }
  const find = (workspace: string) => {
    try { return entries.get(realpathSync(workspace)); } catch { return undefined; }
  };
  return {
    isTrusted: workspace => find(workspace)?.trusted === true,
    agentsMayOpen: workspace => { const p = find(workspace); return p?.trusted === true && p.agentsMayOpen; },
    allowedWorkspaces: [...entries].filter(([, p]) => p.trusted && p.agentsMayOpen).map(([path]) => path),
  };
}
