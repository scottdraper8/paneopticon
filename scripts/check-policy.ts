import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const failures: string[] = [];
const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const fullSha = /^[0-9a-f]{40}$/;
const hostPackages = new Set([
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
]);

function read(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

function checkPackage(): void {
  const pkg = JSON.parse(read("package.json")) as Record<string, unknown>;
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const entries = (pkg[field] ?? {}) as Record<string, string>;
    for (const [name, version] of Object.entries(entries)) {
      if (!exactVersion.test(version))
        failures.push(`package.json ${field}.${name} is not an exact version: ${version}`);
      if (field === "dependencies" && hostPackages.has(name))
        failures.push(`package.json dependencies.${name} must be a peer dependency`);
    }
  }
  const peers = (pkg.peerDependencies ?? {}) as Record<string, string>;
  for (const [name, range] of Object.entries(peers)) {
    if (!hostPackages.has(name))
      failures.push(`package.json peerDependencies.${name} is not provided by Pi`);
    if (range !== "*") failures.push(`package.json peerDependencies.${name} must be "*"`);
  }
  const manager = pkg.packageManager;
  if (typeof manager !== "string" || !/^pnpm@\d+\.\d+\.\d+$/.test(manager))
    failures.push("package.json packageManager must pin an exact pnpm version");
}

function checkWorkflows(): void {
  const dir = join(root, ".github", "workflows");
  if (!existsSync(dir)) return;
  for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))) {
    const label = `.github/workflows/${file}`;
    const text = read(label);
    for (const match of text.matchAll(/^\s*(?:-\s+)?uses:\s*([^\s#]+)(.*)$/gm)) {
      const reference = match[1] ?? "";
      if (reference.startsWith("./")) continue;
      const sha = reference.split("@")[1] ?? "";
      if (!fullSha.test(sha)) failures.push(`${label} uses ${reference} without a full commit SHA`);
      if (!/#\s*v\d/.test(match[2] ?? ""))
        failures.push(`${label} uses ${reference} without a version comment`);
    }
    if (/permissions:\s*(?:read-all|write-all)/.test(text))
      failures.push(`${label} grants blanket permissions`);
    if (!/^permissions:/m.test(text)) failures.push(`${label} has no top-level permissions block`);
    for (const job of text.split(/^ {2}[A-Za-z0-9_-]+:\s*$/m).slice(1)) {
      const steps = job.split(/^\s{6}- /m).slice(1);
      if (steps.length === 0) continue;
      if (!/uses:\s*step-security\/harden-runner@/.test(steps[0] ?? ""))
        failures.push(`${label} has a job whose first step is not harden-runner`);
      if (!/egress-policy:\s*block/.test(steps[0] ?? ""))
        failures.push(`${label} has a harden-runner step without egress-policy: block`);
    }
    for (const checkout of text.matchAll(
      /uses:\s*actions\/checkout@[^\n]*\n(?:\s+with:\n(?:\s{10,}[^\n]*\n)*)?/g,
    )) {
      if (!/persist-credentials:\s*false/.test(checkout[0]))
        failures.push(`${label} checks out with persisted credentials`);
    }
  }
}

function checkDependabot(): void {
  const path = ".github/dependabot.yml";
  if (!existsSync(join(root, path))) {
    failures.push(`${path} is missing`);
    return;
  }
  const updates = read(path)
    .split(/^\s*- package-ecosystem:/m)
    .slice(1);
  if (updates.length === 0) failures.push(`${path} lists no ecosystems`);
  for (const update of updates) {
    if (!/open-pull-requests-limit:\s*0\b/.test(update))
      failures.push(`${path} allows routine version pull requests`);
  }
}

function checkPreCommit(): void {
  const path = ".pre-commit-config.yaml";
  if (!existsSync(join(root, path))) {
    failures.push(`${path} is missing`);
    return;
  }
  const text = read(path);
  for (const match of text.matchAll(/^\s*-?\s*repo:\s*(\S+)\s*\n\s*rev:\s*(\S+)(.*)$/gm)) {
    if (!fullSha.test(match[2] ?? ""))
      failures.push(`${path} pins ${match[1]} to ${match[2]}, not a full commit SHA`);
    if (!/#\s*v?\d/.test(match[3] ?? ""))
      failures.push(`${path} pins ${match[1]} without a version comment`);
  }
}

checkPackage();
checkWorkflows();
checkDependabot();
checkPreCommit();

if (failures.length > 0) {
  for (const failure of failures) console.error(failure);
  process.exit(1);
}
console.log("Policy checks passed.");
