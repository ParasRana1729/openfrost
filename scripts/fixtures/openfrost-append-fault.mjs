// Loaded only in the installed preview process that receives the second turn.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const append = fs.appendFileSync;
const fault = process.env.OPENFROST_FIXTURE_FAULT;
let baselineSaved = false;

fs.appendFileSync = function (path, data, options) {
	if (typeof path !== "string" || !path.endsWith(".jsonl")) return append(path, data, options);
	const record = JSON.parse(data);
	const saved = record.customType === "openfrost.turn-end.v1" && record.data.status === "saved";
	const target = fault === "acceptance" ? record.customType === "openfrost.turn-start.v1" : saved;
	if (!baselineSaved || !target) {
		const result = append(path, data, options);
		if (saved) baselineSaved = true;
		return result;
	}

	// Fail the test if the boundary has stopped being a flushed append.
	if (options?.flush !== true) throw new Error("Expected a durable transcript append");
	fs.writeFileSync(join(process.env.OPENFROST_PREVIEW_HOME, "fault-hit"), record.data.turnId, { flag: "wx" });
	if (fault === "ENOSPC" || fault === "EROFS") throw Object.assign(new Error(fault), { code: fault });
	if (fault !== "before-commit") append(path, data, options);
	process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();
