import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { AnalysisRecord, ProjectRecord, ProjectTaskRecord } from "../control/types.js";
import { buildGitContext } from "../context/builder.js";
import { scanRepository } from "../core/repository-scanner.js";
import { assertExecutionAllowed } from "../safety/store.js";
import { runManagedProcess } from "../runtime/process-runner.js";
import { findExecutable } from "../utils/command.js";
import { buildCodexInvocation, assertSafeCodexInvocation } from "../agents/codex-adapter.js";
import { prepareAgentSandbox } from "../agents/sandbox-preflight.js";
import { runAgentSecurityPreflight } from "../agents/security-preflight.js";
import { openControlPlane } from "../control/control-plane.js";
import type { SuperIaTask } from "../core/types.js";

export type AnalysisStatus = AnalysisRecord["status"];
export interface AnalysisReport extends Record<string, unknown> {
  context: string;
  files: string[];
  problems: string[];
  plan: string[];
  risks: string[];
  raw?: string;
}
export interface AnalysisJob {
  id: string;
  projectId: string;
  directory: string;
  status: AnalysisStatus;
  progress: string;
  runId?: string;
  report?: AnalysisReport;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

function fakeTask(project: ProjectRecord, taskId: string, directory: string): SuperIaTask {
  return {
    id: taskId,
    title: "Analyse lecture seule du cockpit",
    goal: "Produire un rapport structuré du dépôt : contexte, fichiers concernés, problèmes, plan d'opérations et risques.",
    status: "ready",
    priority: "normal",
    repositoryRoot: project.root,
    baseBranch: project.defaultBranch ?? "main",
    branchName: "analysis/read-only",
    worktreePath: directory === resolve(project.root) ? undefined : directory,
    tags: ["read-only", "cockpit-analysis"],
    dependencies: [],
    acceptanceCriteria: [],
    allowedPaths: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    checks: [],
    notes: [],
  };
}

function parseReport(raw: string): AnalysisReport {
  try {
    const parsed = JSON.parse(raw) as Partial<AnalysisReport>;
    if (typeof parsed.context === "string" && Array.isArray(parsed.files) && Array.isArray(parsed.problems) && Array.isArray(parsed.plan) && Array.isArray(parsed.risks)) {
      return {
        context: parsed.context,
        files: parsed.files.filter((item): item is string => typeof item === "string"),
        problems: parsed.problems.filter((item): item is string => typeof item === "string"),
        plan: parsed.plan.filter((item): item is string => typeof item === "string"),
        risks: parsed.risks.filter((item): item is string => typeof item === "string"),
      };
    }
  } catch {
    // Le rapport brut reste visible si Codex n'a pas respecté le schéma.
  }
  return { context: "Rapport non structuré", files: [], problems: [], plan: [], risks: ["Le chef n'a pas produit le JSON demandé."], raw };
}

async function runAnalysis(job: AnalysisJob, project: ProjectRecord, task: ProjectTaskRecord | undefined): Promise<void> {
  const persist = async (values: Partial<AnalysisJob>): Promise<void> => {
    Object.assign(job, values);
    const control = await openControlPlane();
    try { control.updateAnalysis(job.id, values); } finally { control.close(); }
  };
  await persist({ status: "running", progress: "Validation du dépôt et construction du contexte…" });
  await assertExecutionAllowed();
  await scanRepository(job.directory);
  const taskId = task?.id ?? `ANALYSIS-${job.id}`;
  const context = await buildGitContext(job.directory, {
    taskId,
    query: "cockpit analyse architecture fichiers problèmes risques plan opérations",
    goal: "Analyse strictement lecture seule avec rapport JSON structuré.",
  });
  const codex = await findExecutable("codex");
  if (!codex) throw new Error("Codex CLI est absent du PATH.");
  const invocation = await buildCodexInvocation({
    command: codex,
    task: fakeTask(project, taskId, job.directory),
    context,
    cwd: job.directory,
    mode: "plan",
  });
  invocation.stdin += `\n\nRéponds UNIQUEMENT avec un objet JSON valide suivant ce schéma exact : {"context":"string","files":["string"],"problems":["string"],"plan":["string"],"risks":["string"]}. Ne modifie aucun fichier et n'exécute aucune commande qui écrit ou détruit.\n`;
  assertSafeCodexInvocation(invocation);
  await persist({ progress: "Préflight sécurité et sandbox lecture seule…" });
  const security = await runAgentSecurityPreflight({ cwd: job.directory, projectId: project.id, taskId, provider: invocation.provider, dryRun: false });
  const sandbox = await prepareAgentSandbox({ projectId: project.id, taskId, provider: invocation.provider, mode: "plan", workspaceRoot: job.directory, writablePaths: [invocation.lastMessagePath], dryRun: false });
  await persist({ progress: "Analyse Codex en cours…" });
  const control = await openControlPlane();
  try {
    const result = await runManagedProcess({ projectId: project.id, taskId, provider: invocation.provider, command: invocation.command, args: invocation.args, cwd: job.directory, stdin: invocation.stdin, timeoutMs: 15 * 60_000, metadata: { analysisId: job.id, mode: "plan", securityPreflight: security, sandboxPreflight: sandbox.preflight }, env: sandbox.env, allowedEnvKeys: ["CODEX_HOME", ...sandbox.allowedEnvKeys], sandbox: sandbox.sandbox }, control);
    await persist({ runId: result.runId });
    if (result.status !== "completed") throw new Error(`Analyse Codex terminée avec le statut ${result.status}.`);
    const raw = await readFile(invocation.lastMessagePath, "utf8");
    await persist({ status: "completed", progress: "Rapport disponible.", report: parseReport(raw) });
  } finally {
    control.close();
  }
}

export async function createAnalysis(project: ProjectRecord, tasks: ProjectTaskRecord[], requestedDirectory: string): Promise<AnalysisJob> {
  const requested = await realpath(resolve(requestedDirectory));
  const projectRoot = await realpath(resolve(project.root));
  const task = tasks.find((candidate) => candidate.worktreePath && resolve(candidate.worktreePath) === requested);
  if (requested !== projectRoot && !task) {
    throw new Error("Dossier refusé : seuls la racine du projet et les worktrees déclarés sont autorisés.");
  }
  const job: AnalysisJob = {
    id: `ANL-${randomUUID().slice(0, 12)}`,
    projectId: project.id,
    directory: requested,
    status: "queued",
    progress: "Analyse placée en file…",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const control = await openControlPlane();
  try { control.createAnalysis(job); } finally { control.close(); }
  void runAnalysis(job, project, task).catch(async (error: unknown) => {
    const values = { status: "failed" as const, progress: "Analyse interrompue.", error: error instanceof Error ? error.message : String(error) };
    Object.assign(job, values);
    const failedControl = await openControlPlane();
    try { failedControl.updateAnalysis(job.id, values); } finally { failedControl.close(); }
  });
  return job;
}

export async function getPersistentAnalysis(id: string): Promise<AnalysisJob | undefined> {
  const control = await openControlPlane();
  try { return control.getAnalysis(id) as AnalysisJob; } catch { return undefined; } finally { control.close(); }
}

export async function listAnalyses(): Promise<AnalysisJob[]> {
  const control = await openControlPlane();
  try { return control.listAnalyses() as AnalysisJob[]; } finally { control.close(); }
}
