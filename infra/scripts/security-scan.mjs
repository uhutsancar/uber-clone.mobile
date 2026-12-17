// `npm run security:scan [-- source|images]`: secrets, dependencies, licenses,
// container and deployment configuration, and the built service images
// (`docker compose --profile core --profile tools build` first). Reports and SBOMs go to the
// git-ignored dist/security/. Exits 1 when a gate fails; secrets are redacted.
import { spawnSync } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const GITLEAKS = "zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f";
const TRIVY = "aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36";
const SERVICES = ["api-gateway", "identity", "driver", "routing-pricing", "ride", "payment", "marketplace", "realtime", "analytics", "admin"];
/** Licenses that would put conditions on distributing the apps or running the services. */
const REFUSED_LICENSE = /\b(AGPL|GPL|SSPL|BUSL)-/;

const scope = process.argv[2] ?? "all";
if (!["all", "source", "images"].includes(scope)) {
  console.error("usage: npm run security:scan [-- source|images]");
  process.exit(2);
}

const repo = resolve(".");
const out = resolve("dist/security");
mkdirSync(out, { recursive: true });
const failed = [];

const docker = (...args) => spawnSync("docker", ["run", "--rm", ...args], { stdio: "inherit" }).status === 0;
const trivy = (mounts, ...args) => docker("-v", "uber-clone-trivy-cache:/root/.cache/trivy", "-v", `${out}:/out`, ...mounts, TRIVY, ...args, "--quiet");
const npm = (...args) => ["npm", ["--silent", ...args], { shell: process.platform === "win32", encoding: "utf8", maxBuffer: 1 << 28 }];

function gate(name, ok) {
  console.log(`${ok ? "pass" : "FAIL"}  ${name}`);
  if (!ok) failed.push(name);
}

function saveNpmReport(file, ...args) {
  const target = openSync(join(out, file), "w");
  const [command, list, options] = npm(...args);
  spawnSync(command, list, { ...options, stdio: ["ignore", target, "inherit"] });
  closeSync(target);
}

if (scope !== "images") {
  gate("no secret in the git history", docker("-v", `${repo}:/repo:ro`, GITLEAKS, "git", "/repo", "--redact", "--no-banner", "--log-level", "error"));

  // Only files git would publish: the ignored .env holds real secrets by design.
  const tree = mkdtempSync(join(tmpdir(), "security-scan-"));
  const files = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\0");
  for (const file of files.filter((name) => name && existsSync(name))) cpSync(file, join(tree, file));
  gate("no secret in the working tree", docker("-v", `${tree}:/tree:ro`, GITLEAKS, "dir", "/tree", "--redact", "--no-banner", "--log-level", "error"));
  rmSync(tree, { recursive: true, force: true });

  // The Kafka client's installer carries advisories in `tar`; it is not shipped, so the image scan is the stricter gate.
  saveNpmReport("npm-audit.json", "audit", "--json");
  const workspaces = SERVICES.flatMap((name) => ["--workspace", `@uber-clone/${name}`]);
  const [command, list, options] = npm("audit", "--omit=dev", "--audit-level=critical", ...workspaces);
  gate("no critical advisory in a backend dependency", spawnSync(command, list, options).status === 0);

  gate(
    "SBOM of the lockfile written",
    trivy(["-v", `${join(repo, "package-lock.json")}:/src/package-lock.json:ro`], "fs", "--include-dev-deps", "--format", "cyclonedx", "--output", "/out/sbom-repository.cdx.json", "/src"),
  );
  const packages = Object.entries(JSON.parse(readFileSync("package-lock.json", "utf8")).packages).filter(([path]) => path.includes("node_modules/"));
  const licenses = {};
  for (const [path, { license = "unknown", link }] of packages) if (!link) (licenses[license] ??= []).push(path.split("node_modules/").at(-1));
  writeFileSync(join(out, "licenses.json"), JSON.stringify(licenses, null, 2));
  // A choice such as "(MIT OR GPL-3.0)" is fine: the permissive one applies.
  gate("no copyleft license without an alternative", !Object.keys(licenses).some((license) => REFUSED_LICENSE.test(license) && !license.includes(" OR ")));

  gate(
    "no high or critical misconfiguration in Dockerfiles and deployment files",
    trivy(["-v", `${join(repo, "infra")}:/infra:ro`], "config", "--severity", "HIGH,CRITICAL", "--exit-code", "1", "--helm-values", "/infra/deploy/chart/values.example.yaml", "/infra"),
  );
}

if (scope !== "source") {
  const socket = ["-v", "/var/run/docker.sock:/var/run/docker.sock"];
  for (const name of [...SERVICES, "migration"]) {
    const image = `uber-clone/${name}:local`;
    gate(
      `${name}: no fixable high or critical vulnerability in the image`,
      trivy(socket, "image", "--scanners", "vuln", "--severity", "HIGH,CRITICAL", "--ignore-unfixed", "--exit-code", "1", image),
    );
    gate(`${name}: SBOM written`, trivy(socket, "image", "--scanners", "vuln", "--format", "cyclonedx", "--output", `/out/sbom-${name}.cdx.json`, image));
  }
}

console.log(failed.length === 0 ? `All gates passed; reports in ${out}` : `${failed.length} gate(s) failed; reports in ${out}`);
process.exit(failed.length === 0 ? 0 : 1);
