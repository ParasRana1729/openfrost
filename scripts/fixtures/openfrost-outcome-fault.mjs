// Loaded only in smoke fixture processes exercising v2 outcome storage and skill-store faults.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const append = fs.appendFileSync;
const write = fs.writeFileSync;
const fault = process.env.OPENFROST_FIXTURE_FAULT;

fs.appendFileSync = function (path, data, options) {
	if (typeof path !== "string" || !path.endsWith(".jsonl")) return append(path, data, options);
	let record;
	try {
		record = JSON.parse(data);
	} catch {
		return append(path, data, options);
	}
	if (record?.customType !== "openfrost.verified-outcome.v2") {
		return append(path, data, options);
	}
	if (options?.flush !== true) throw new Error("Expected a durable verified outcome append");
	const hit = join(process.env.OPENFROST_PREVIEW_HOME, `outcome-fault-hit-${fault}`);
	write(hit, record.data.turnId);

	if (fault === "outcome-append-fail") {
		throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
	}
	if (fault === "outcome-torn-append") {
		const raw = String(data);
		append(path, raw.slice(0, Math.floor(raw.length / 2)), options);
		throw Object.assign(new Error("EIO"), { code: "EIO" });
	}
	if (fault === "outcome-unacked-complete") {
		const raw = String(data).replace(/\n$/u, "");
		append(path, raw, options);
		throw Object.assign(new Error("EIO"), { code: "EIO" });
	}
	return append(path, data, options);
};

fs.writeFileSync = function (path, data, options) {
	if (
		fault === "skill-store-fail" &&
		typeof path === "string" &&
		path.includes("skills.json.") &&
		path.endsWith(".tmp")
	) {
		const hit = join(process.env.OPENFROST_PREVIEW_HOME, "skill-fault-hit");
		if (!fs.existsSync(hit)) write(hit, "skill-store-fail", { flag: "wx" });
		throw Object.assign(new Error("EACCES"), { code: "EACCES" });
	}
	return write(path, data, options);
};

syncBuiltinESMExports();
