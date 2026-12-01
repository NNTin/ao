#!/usr/bin/env node
// Apply projects.yaml (mounted at /opt/ao-config; charts/ao `projects`) to the
// running AO daemon:
//   - clone each project's repo to its path when missing
//   - add projects the daemon doesn't know, update ones whose config differs
//   - start each project's orchestrator, or restore it when its process ended
//     (a container restart ends every agent process)
// Projects the daemon has but the file doesn't are reported, never removed.
//
// Usage: ao-sync-projects [--dry-run] [--export] [--file PATH]
//   --export  print the daemon's projects in projects.yaml form (to commit
//             changes made in the app)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const YAML = require(`${process.env.NPM_CONFIG_PREFIX || "/opt/ao-npm"}/lib/node_modules/yaml`);

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const exportMode = args.includes("--export");
const fileArg = args.indexOf("--file");
const file = fileArg >= 0 ? args[fileArg + 1] : "/opt/ao-config/projects.yaml";
const api = `http://127.0.0.1:${process.env.AO_PORT || 3001}/api/v1`;
const log = (msg) => console.log(`ao-sync-projects: ${msg}`);

async function call(method, path, body) {
	const res = await fetch(api + path, {
		method,
		headers: body ? { "Content-Type": "application/json" } : {},
		body: body ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	const data = text ? JSON.parse(text) : {};
	if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${data.message || text}`);
	return data;
}

// Drop empty values so the daemon's normalized config ({} for unset blocks)
// compares equal to the file's.
function prune(value) {
	if (Array.isArray(value)) return value.length ? value.map(prune) : undefined;
	if (value && typeof value === "object") {
		const out = {};
		for (const [k, v] of Object.entries(value)) {
			const p = prune(v);
			if (p !== undefined) out[k] = p;
		}
		return Object.keys(out).length ? out : undefined;
	}
	return value === "" || value === false || value === null ? undefined : value;
}

function sorted(value) {
	if (Array.isArray(value)) return value.map(sorted);
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(value[k])]));
	}
	return value;
}

const same = (a, b) => JSON.stringify(sorted(prune(a) ?? {})) === JSON.stringify(sorted(prune(b) ?? {}));

function merge(base, over) {
	if (!over || typeof over !== "object" || Array.isArray(over)) return over ?? base;
	const out = { ...(base || {}) };
	for (const [k, v] of Object.entries(over)) out[k] = merge(out[k], v);
	return out;
}

async function exportProjects() {
	const { projects } = await call("GET", "/projects");
	const out = [];
	for (const summary of projects) {
		const { project } = await call("GET", `/projects/${encodeURIComponent(summary.id)}`);
		out.push({ id: project.id, name: project.name, repo: project.repo, path: project.path, config: prune(project.config) ?? {} });
	}
	process.stdout.write(YAML.stringify({ projects: out }, { lineWidth: 100 }));
}

async function sync() {
	if (!existsSync(file)) {
		log(`${file} not found, nothing to apply`);
		return 0;
	}
	const doc = YAML.parse(readFileSync(file, "utf8")) ?? {};
	const defaults = doc.defaults ?? {};
	const wanted = doc.projects ?? [];
	let failed = 0;

	const { projects: existing } = await call("GET", "/projects");
	const known = new Set(existing.map((p) => p.id));

	for (const p of wanted) {
		const config = merge(defaults.config ?? {}, p.config ?? {});
		try {
			if (!existsSync(p.path)) {
				const cmd = ["clone", ...(config.defaultBranch ? ["--branch", config.defaultBranch] : []), p.repo, p.path];
				log(`${p.id}: git ${cmd.join(" ")}${dryRun ? " (dry run)" : ""}`);
				if (!dryRun) execFileSync("git", cmd, { stdio: "inherit" });
			}
			if (!known.has(p.id)) {
				log(`${p.id}: add project${dryRun ? " (dry run)" : ""}`);
				if (!dryRun) await call("POST", "/projects", { path: p.path, projectId: p.id, name: p.name, config });
			} else {
				const { project } = await call("GET", `/projects/${encodeURIComponent(p.id)}`);
				if (!same(project.config, config)) {
					log(`${p.id}: update config${dryRun ? " (dry run)" : ""}`);
					if (!dryRun) {
						execFileSync("ao", ["project", "set-config", p.id, "--config-json", JSON.stringify(config)], { stdio: ["ignore", "ignore", "inherit"] });
					}
				}
			}
		} catch (err) {
			failed += 1;
			log(`${p.id}: ${err.message}`);
		}
	}

	const wantedIds = new Set(wanted.map((p) => p.id));
	for (const p of existing) {
		if (!wantedIds.has(p.id)) log(`${p.id}: in the daemon but not in ${file} (left alone)`);
	}

	// Orchestrators: one per project, running.
	const { sessions } = await call("GET", "/orchestrators");
	const mode = defaults.orchestrator?.mode ?? "tui";
	for (const p of wanted) {
		const current = sessions.filter((s) => s.projectId === p.id && !s.isTerminated);
		try {
			if (current.length === 0) {
				log(`${p.id}: start orchestrator${dryRun ? " (dry run)" : ""}`);
				if (!dryRun) {
					const { orchestrator } = await call("POST", "/orchestrators", { projectId: p.id, mode });
					log(`${p.id}: orchestrator ${orchestrator.id}`);
				}
			} else {
				for (const s of current) {
					if (s.status === "exited" || s.status === "stopped") {
						log(`${p.id}: restore orchestrator ${s.id}${dryRun ? " (dry run)" : ""}`);
						if (!dryRun) execFileSync("ao", ["session", "restore", s.id], { stdio: ["ignore", "ignore", "inherit"] });
					}
				}
			}
		} catch (err) {
			failed += 1;
			log(`${p.id}: orchestrator: ${err.message}`);
		}
	}
	return failed ? 1 : 0;
}

try {
	if (exportMode) await exportProjects();
	else process.exitCode = await sync();
} catch (err) {
	log(err.message);
	process.exitCode = 1;
}
