import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const agent = join(root, "packages", "coding-agent");
const artifacts = join(root, ".artifacts");
const source = JSON.parse(readFileSync(join(agent, "package.json"), "utf8"));
const bin = { "openfrost-preview": "dist/bundle/openfrost-preview.js" };
const external = ["@silvia-odwyer/photon-node", "jiti"];
if (!existsSync(join(agent, bin["openfrost-preview"]))) {
	throw new Error("Build the fork before staging the preview.");
}

const manifest = {
	name: "openfrost-preview",
	version: "0.1.0-preview.3",
	description: "OpenFrost personal terminal agent core preview",
	type: "module",
	bin,
	piConfig: { name: "openfrost-preview", configDir: ".openfrost-preview" },
	files: ["dist", "LICENSE"],
	engines: source.engines,
	dependencies: Object.fromEntries(external.map((name) => [name, source.dependencies[name]])),
	license: source.license,
};

const lock = JSON.parse(readFileSync(join(agent, "install-lock", "package-lock.json"), "utf8"));
const rootEntry = {
	name: manifest.name, version: manifest.version, license: manifest.license,
	dependencies: manifest.dependencies, bin, engines: manifest.engines,
};
const shrinkwrap = {
	name: manifest.name, version: manifest.version, lockfileVersion: lock.lockfileVersion, requires: true,
	packages: { "": rootEntry },
};
for (const name of external) {
	const path = `node_modules/${name}`;
	const dependency = lock.packages[path];
	if (dependency?.version !== manifest.dependencies[name] || dependency.dependencies || dependency.optionalDependencies) {
		throw new Error(`Update the preview install lock for ${name}.`);
	}
	shrinkwrap.packages[path] = dependency;
}

mkdirSync(artifacts, { recursive: true });
const target = mkdtempSync(join(artifacts, "openfrost-stage-"));
for (const path of ["bundle", "modes/interactive/theme", "modes/interactive/assets", "core/export-html"]) {
	mkdirSync(join(target, "dist", path), { recursive: true });
	cpSync(join(agent, "dist", path), join(target, "dist", path), { recursive: true });
}
cpSync(join(root, "LICENSE"), join(target, "LICENSE"));
writeFileSync(join(target, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(join(target, "npm-shrinkwrap.json"), `${JSON.stringify(shrinkwrap, null, 2)}\n`);
console.log(target);
