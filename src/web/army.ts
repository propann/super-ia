import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { providerCatalog } from "../providers/catalog.js";
import { findExecutable } from "../utils/command.js";
import { openControlPlane } from "../control/control-plane.js";

const execFileAsync = promisify(execFile);
const SESSION = process.env.SUPERIA_ARMY_SESSION ?? "superia-army";
const WINDOWS = ["chief", "coder", "tester", "reviewer"] as const;

export interface ArmyAgent {
  id: string;
  providerId: string;
  label: string;
  provider: string;
  role: string;
  group: string;
  active: boolean;
  terminal: string;
  preview: string;
  authStatus: "authenticated" | "not-authenticated" | "inactive";
  authReason: string;
  missionStatus: "active" | "disabled";
  disabledReason?: "limit" | "authentication" | "unavailable" | "manual";
  availableForMissions: boolean;
  projectId?: string;
  workdir?: string;
  mode?: "analysis" | "code" | "review";
}

export interface ProviderBadge {
  id: string;
  shortName: string;
  status: "active" | "to-connect" | "limit" | "disabled";
  reason: string;
  detected: boolean;
}

type DefaultAgent = Omit<ArmyAgent, "active" | "terminal" | "preview" | "authStatus" | "authReason" | "missionStatus" | "disabledReason" | "availableForMissions">;
const defaults: Record<string, DefaultAgent> = {
  chief: { id: "chief", providerId: "codex-cli", label: "Codex-1", provider: "Codex", role: "Coordination et découpage", group: "Direction" },
  coder: { id: "coder", providerId: "claude-code", label: "Claude-1", provider: "Claude Code", role: "Implémentation", group: "Développement" },
  tester: { id: "tester", providerId: "gemini-cli", label: "Gemini-1", provider: "Gemini CLI", role: "Tests et reproduction", group: "Qualité" },
  reviewer: { id: "reviewer", providerId: "mistral-vibe", label: "Vibe-1", provider: "Mistral Vibe", role: "Revue indépendante", group: "Qualité" },
};

const ids = new Set(Object.keys(defaults));
interface ExtraInstance {
  id: string;
  providerId: string;
  label: string;
  role: string;
  group: string;
  prompt: string;
  enabled: boolean;
  projectId?: string;
  workdir?: string;
  mode?: "analysis" | "code" | "review";
}
const instancePath = () => process.env.SUPERIA_ARMY_INSTANCES ?? join(process.cwd(), ".superia", "army.instances.json");
const secretPattern = /(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|token\s*[:=]\s*\S+|api[_ -]?key\s*[:=]\s*\S+)/gi;
const authWarnings = /(not authenticated|unauthenticated|login required|sign in|log in|authenticate|api key required|connect your account|non authentifié|connexion requise)/i;
const limitWarnings = /(rate limit|quota|usage limit|limit reached|too many requests|exceeded|épuisé|limite d.?utilisation)/i;
const connectionWarnings = /(connection (?:error|refused|failed|lost)|network error|unable to connect|timed out|timeout|disconnected|connexion impossible|erreur réseau|déconnecté)/i;

function redact(value: string): string {
  return value.replace(secretPattern, "[SECRET MASQUÉ]").slice(-4_000);
}

function configPath(): string {
  return process.env.SUPERIA_ARMY_CONFIG ?? join(process.cwd(), ".superia", "army.conf");
}

async function readConfig(): Promise<Record<string, string>> {
  try {
    const raw = await readFile(configPath(), "utf8");
    const values: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const match = /^([A-Z]+_(?:ROLE|GROUP|PROMPT))='((?:[^'\\]|\\.)*)'$/.exec(line.trim());
      if (match) values[match[1]] = match[2].replaceAll("\\'", "'");
    }
    return values;
  } catch { return {}; }
}

async function readExtraInstances(): Promise<ExtraInstance[]> {
  try {
    const parsed = JSON.parse(await readFile(instancePath(), "utf8")) as { version?: number; instances?: ExtraInstance[] };
    return Array.isArray(parsed.instances) ? parsed.instances.filter((item) => item && typeof item.id === "string") : [];
  } catch { return []; }
}

async function writeExtraInstances(instances: ExtraInstance[]): Promise<void> {
  const target = instancePath();
  await mkdir(join(target, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${target}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, instances }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, target);
}

function safeValue(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} doit être une chaîne.`);
  const clean = value.trim();
  if (!clean || clean.length > (field === "prompt" ? 4_000 : 120)) throw new Error(`${field} est vide ou trop long.`);
  if (/[\r\n\0]/.test(clean) || secretPattern.test(clean)) throw new Error(`${field} contient un secret ou un caractère interdit.`);
  secretPattern.lastIndex = 0;
  return clean;
}

export async function configureAgent(id: string, input: { role?: unknown; group?: unknown; prompt?: unknown }): Promise<void> {
  const role = safeValue(input.role, "role");
  const group = safeValue(input.group, "group");
  const prompt = safeValue(input.prompt, "prompt");
  if (!ids.has(id)) {
    const extras = await readExtraInstances();
    const index = extras.findIndex((item) => item.id === id);
    if (index < 0) throw new Error("Agent inconnu.");
    extras[index] = { ...extras[index], role, group, prompt };
    await writeExtraInstances(extras);
    return;
  }
  const values = await readConfig();
  values[`${id.toUpperCase()}_ROLE`] = role;
  values[`${id.toUpperCase()}_GROUP`] = group;
  values[`${id.toUpperCase()}_PROMPT`] = prompt;
  const lines = ["# Configuration locale de l'armée. Aucun secret.", "# Relancer l'armée pour appliquer un prompt à une nouvelle console."];
  for (const agent of WINDOWS) {
    const key = agent.toUpperCase();
    lines.push(`${key}_ROLE='${(values[`${key}_ROLE`] ?? defaults[agent].role).replaceAll("'", "\\'")}'`);
    lines.push(`${key}_GROUP='${(values[`${key}_GROUP`] ?? defaults[agent].group).replaceAll("'", "\\'")}'`);
    lines.push(`${key}_PROMPT='${(values[`${key}_PROMPT`] ?? "Prompt local non configuré").replaceAll("'", "\\'")}'`);
  }
  await writeFile(configPath(), `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(configPath(), 0o600);
}

export async function addAgentInstance(input: { id?: unknown; label?: unknown; providerId?: unknown; role?: unknown; group?: unknown; prompt?: unknown; projectId?: unknown; workdir?: unknown; mode?: unknown }): Promise<{ id: string; window: string; windowCreated: boolean; projectId?: string; workdir: string }> {
  const id = safeValue(input.id, "id").toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,39}$/i.test(id)) throw new Error("id doit être un identifiant court (lettres, chiffres, tirets).");
  const providerId = safeValue(input.providerId, "providerId");
  const provider = providerCatalog.find((candidate) => candidate.id === providerId);
  if (!provider) throw new Error("Fournisseur inconnu.");
  const requestedProjectId = input.projectId === undefined ? undefined : safeValue(input.projectId, "projectId");
  const requestedWorkdir = input.workdir === undefined ? process.cwd() : safeValue(input.workdir, "workdir");
  if (!isAbsolute(requestedWorkdir)) throw new Error("workdir doit être un chemin absolu.");
  const control = await openControlPlane();
  let projectId: string | undefined;
  let workdir = resolve(requestedWorkdir);
  let declaredWorktree = false;
  try {
    const projects = control.listProjects();
    const project = requestedProjectId ? projects.find((candidate) => candidate.id === requestedProjectId) : projects.find((candidate) => {
      const rel = relative(resolve(candidate.root), workdir);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    });
    if (!project) throw new Error("Projet introuvable pour cette instance.");
    const rel = relative(resolve(project.root), workdir);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("Le dossier de l’instance doit rester dans le projet sélectionné.");
    projectId = project.id;
    declaredWorktree = control.listProjectTasks(project.id).some((task) => task.worktreePath && resolve(task.worktreePath) === workdir);
  } finally { control.close(); }
  const mode = input.mode === undefined ? "code" : safeValue(input.mode, "mode");
  if (!("analysis" === mode || "code" === mode || "review" === mode)) throw new Error("mode doit être analysis, code ou review.");
  if (mode === "code" && !declaredWorktree) throw new Error("Un agent en mode code doit utiliser un worktree déclaré de la mission, jamais la racine partagée.");
  const all = await readExtraInstances();
  if (ids.has(id) || all.some((item) => item.id === id)) throw new Error("Cet identifiant d'instance existe déjà.");
  const instance: ExtraInstance = {
    id,
    label: safeValue(input.label, "label"),
    providerId,
    role: safeValue(input.role, "role"),
    group: safeValue(input.group, "group"),
    prompt: safeValue(input.prompt, "prompt"),
    enabled: true,
    projectId,
    workdir,
    mode,
  };
  all.push(instance);
  await writeExtraInstances(all);
  let windowCreated = false;
  try {
    const executable = provider.command ? await findExecutable(provider.command) : undefined;
    const shell = process.env.SHELL || "/bin/sh";
    const quote = (value: string): string => {
      const quoted = value.replaceAll("'", "'\\''");
      return `'${quoted}'`;
    };
    const banner = `printf '%s\\n' ${quote(`[${instance.label}] ${provider.name} · ${instance.role} · ${instance.group}`)} ${quote(`Dossier : ${workdir}`)} ${quote(`Prompt : ${instance.prompt}`)}`;
    const command = executable
      ? `${banner}; exec ${quote(executable)}`
      : `${banner}; printf '%s\\n' ${quote(`CLI absente : ${provider.command ?? provider.name}`)}; exec ${quote(shell)}`;
    await tmux(["new-window", "-t", `${SESSION}:`, "-n", id, "-c", workdir, shell, "-lc", command]);
    windowCreated = true;
  } catch {
    // Une session tmux inactive est normale : l'instance reste enregistrée et sera à connecter plus tard.
  }
  return { id, window: `${SESSION}:${id}`, windowCreated, projectId, workdir };
}

export async function setAgentInstanceEnabled(id: string, enabled: boolean): Promise<void> {
  const all = await readExtraInstances();
  const index = all.findIndex((item) => item.id === id);
  if (index < 0) throw new Error("Instance personnalisée introuvable.");
  all[index] = { ...all[index], enabled };
  await writeExtraInstances(all);
}

async function tmux(args: string[]): Promise<string> {
  const result = await execFileAsync("tmux", args, { maxBuffer: 128 * 1024 });
  return result.stdout.trim();
}

async function launchTerminal(target: string): Promise<string | undefined> {
  const candidates: Array<[string, string[]]> = [
    ["x-terminal-emulator", ["-e", "tmux", "attach-session", "-t", target]],
    ["gnome-terminal", ["--", "tmux", "attach-session", "-t", target]],
    ["konsole", ["-e", "tmux", "attach-session", "-t", target]],
    ["xfce4-terminal", ["--command", `tmux attach-session -t ${target}`]],
    ["kitty", ["tmux", "attach-session", "-t", target]],
    ["alacritty", ["-e", "tmux", "attach-session", "-t", target]],
  ];
  for (const [name, args] of candidates) {
    const executable = await findExecutable(name);
    if (!executable) continue;
    const child = spawn(executable, args, { detached: true, stdio: "ignore" });
    child.unref();
    return `${name} ${args.join(" ")}`;
  }
  return undefined;
}

export async function getArmyStatus(): Promise<{ session: string; active: boolean; agents: ArmyAgent[]; providers: ProviderBadge[] }> {
  let windows = "";
  try {
    windows = await tmux(["list-windows", "-t", SESSION, "-F", "#{window_name}"]);
  } catch {
    // Une armée arrêtée reste un état normal du cockpit.
  }
  const activeWindows = new Set(windows.split("\n").filter(Boolean));
  const config = await readConfig();
  const agents = await Promise.all(WINDOWS.map(async (id) => {
    const active = activeWindows.has(id);
    const terminal = active ? `${SESSION}:${id}` : "indisponible";
    let preview = "Console inactive.";
    if (active) {
      try { preview = redact(await tmux(["capture-pane", "-p", "-t", terminal, "-S", "-8"])); } catch { preview = "Capture indisponible."; }
    }
    const authStatus: ArmyAgent["authStatus"] = !active ? "inactive" : authWarnings.test(preview) ? "not-authenticated" : "authenticated";
    const disabledReason: ArmyAgent["disabledReason"] = !active || connectionWarnings.test(preview)
      ? "unavailable"
      : limitWarnings.test(preview)
        ? "limit"
        : authStatus === "not-authenticated" ? "authentication" : undefined;
    const missionStatus: ArmyAgent["missionStatus"] = disabledReason ? "disabled" : "active";
    return {
      ...defaults[id],
      role: config[`${id.toUpperCase()}_ROLE`] ?? defaults[id].role,
      group: config[`${id.toUpperCase()}_GROUP`] ?? defaults[id].group,
      active,
      terminal,
      preview,
      authStatus,
      authReason: authStatus === "not-authenticated" ? "L'écran indique une authentification requise." : authStatus === "inactive" ? "Terminal absent." : "Aucun avertissement d'authentification détecté.",
      missionStatus,
      disabledReason,
      availableForMissions: missionStatus === "active",
    };
  }));
  const extras = await readExtraInstances();
  const extraAgents = await Promise.all(extras.map(async (instance): Promise<ArmyAgent> => {
    const active = activeWindows.has(instance.id);
    const terminal = active ? `${SESSION}:${instance.id}` : "indisponible";
    let preview = "Console inactive.";
    if (active) {
      try { preview = redact(await tmux(["capture-pane", "-p", "-t", terminal, "-S", "-8"])); } catch { preview = "Capture indisponible."; }
    }
    const authStatus: ArmyAgent["authStatus"] = !active ? "inactive" : authWarnings.test(preview) ? "not-authenticated" : "authenticated";
    const disabledReason: ArmyAgent["disabledReason"] = !instance.enabled ? "manual" : !active || connectionWarnings.test(preview)
      ? "unavailable" : limitWarnings.test(preview) ? "limit" : authStatus === "not-authenticated" ? "authentication" : undefined;
    const missionStatus: ArmyAgent["missionStatus"] = disabledReason ? "disabled" : "active";
    const provider = providerCatalog.find((candidate) => candidate.id === instance.providerId);
    return { id: instance.id, providerId: instance.providerId, label: instance.label, provider: provider?.name ?? instance.providerId, role: instance.role, group: instance.group, active, terminal, preview, authStatus, authReason: disabledReason === "manual" ? "Désactivation manuelle." : disabledReason ? `État détecté : ${disabledReason}.` : "Aucun avertissement détecté.", missionStatus, disabledReason, availableForMissions: missionStatus === "active", projectId: instance.projectId, workdir: instance.workdir, mode: instance.mode };
  }));
  const allAgents = [...agents, ...extraAgents];
  const providerAgents = new Map<string, ArmyAgent[]>();
  for (const agent of allAgents) providerAgents.set(agent.providerId, [...(providerAgents.get(agent.providerId) ?? []), agent]);
  const providers = await Promise.all(providerCatalog.map(async (provider): Promise<ProviderBadge> => {
    const providerInstances = providerAgents.get(provider.id) ?? [];
    const agent = providerInstances.find((candidate) => candidate.active) ?? providerInstances[0];
    const detected = provider.command ? Boolean(await findExecutable(provider.command)) : false;
    if (providerInstances.some((candidate) => candidate.disabledReason === "limit")) return { id: provider.id, shortName: provider.name.replace(/ CLI$|^OpenAI |^Anthropic |^Google |^Mistral /g, ""), status: "limit", reason: "Limite d’usage détectée sur une instance.", detected };
    if (providerInstances.length && providerInstances.every((candidate) => candidate.missionStatus === "disabled")) return { id: provider.id, shortName: provider.name.replace(/ CLI$|^OpenAI |^Anthropic |^Google |^Mistral /g, ""), status: "disabled", reason: agent?.authReason ?? "Toutes les instances sont désactivées.", detected };
    if (providerInstances.some((candidate) => candidate.active && candidate.availableForMissions)) return { id: provider.id, shortName: provider.name.replace(/ CLI$|^OpenAI |^Anthropic |^Google |^Mistral /g, ""), status: "active", reason: "Au moins une instance active et éligible.", detected };
    return { id: provider.id, shortName: provider.name.replace(/ CLI$|^OpenAI |^Anthropic |^Google |^Mistral /g, ""), status: "to-connect", reason: detected ? "Fournisseur détecté, aucune console lancée." : "Fournisseur connu mais non détecté ou non lancé.", detected };
  }));
  return { session: SESSION, active: allAgents.some((agent) => agent.active), agents: allAgents, providers };
}

export async function reactivateAgent(id: string): Promise<ArmyAgent> {
  if (!ids.has(id) && !(await readExtraInstances()).some((item) => item.id === id)) throw new Error("Agent inconnu.");
  const status = await getArmyStatus();
  const agent = status.agents.find((candidate) => candidate.id === id);
  if (!agent) throw new Error("Agent introuvable.");
  if (agent.disabledReason) throw new Error(`Réactivation refusée : ${agent.disabledReason}. Reconnectez l'agent puis réessayez.`);
  return agent;
}

export async function openAgentConsole(id: string): Promise<{ target: string; opened: boolean; command: string }> {
  if (!ids.has(id) && !(await readExtraInstances()).some((item) => item.id === id)) throw new Error("Agent inconnu.");
  const status = await getArmyStatus();
  const agent = status.agents.find((candidate) => candidate.id === id);
  if (!agent?.active) throw new Error("Ce terminal est inactif.");
  const target = `${SESSION}:${id}`;
  const terminalCommand = await launchTerminal(target);
  if (terminalCommand) return { target, opened: true, command: terminalCommand };
  if (process.env.TMUX) {
    await tmux(["switch-client", "-t", target]);
    return { target, opened: true, command: `tmux attach-session -t ${target}` };
  }
  await tmux(["select-window", "-t", target]);
  return { target, opened: false, command: `tmux attach-session -t ${target}` };
}

export async function sendAgentLine(id: string, line: unknown): Promise<{ target: string }> {
  if (!ids.has(id) && !(await readExtraInstances()).some((item) => item.id === id)) throw new Error("Agent inconnu.");
  if (typeof line !== "string") throw new Error("La ligne doit être une chaîne.");
  const clean = line.trim();
  if (!clean) throw new Error("La ligne est vide.");
  if (clean.length > 2_000) throw new Error("La ligne dépasse 2000 caractères.");
  secretPattern.lastIndex = 0;
  if (secretPattern.test(clean)) { secretPattern.lastIndex = 0; throw new Error("La ligne contient un secret et a été refusée."); }
  secretPattern.lastIndex = 0;
  const status = await getArmyStatus();
  const agent = status.agents.find((candidate) => candidate.id === id);
  if (!agent?.active) throw new Error("Le terminal est inactif.");
  const target = `${SESSION}:${id}`;
  await tmux(["send-keys", "-t", target, clean, "C-m"]);
  return { target };
}

export async function sendOrderToChief(order: string): Promise<void> {
  const clean = order.trim();
  if (!clean) throw new Error("L'ordre du master est vide.");
  if (clean.length > 8_000) throw new Error("L'ordre du master dépasse 8000 caractères.");
  const status = await getArmyStatus();
  if (!status.active) throw new Error("L'armée est arrêtée. Lancez ./superia-army.sh start.");
  const chief = status.agents.find((agent) => agent.id === "chief");
  if (!chief?.availableForMissions) throw new Error(`Chef désactivé pour les nouvelles missions : ${chief?.disabledReason ?? "indisponible"}.`);
  const packet = `ORDRE MASTER : ${clean} | Travaille dans le dossier courant, coordonne l'équipe et rapporte les preuves. Ne lance aucune action destructive sans confirmation.`;
  await tmux(["send-keys", "-t", `${SESSION}:chief`, packet, "C-m"]);
}
