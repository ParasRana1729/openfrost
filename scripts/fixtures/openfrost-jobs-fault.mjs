import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { linkSync, renameSync } = fs;
const fault = process.env.OPENFROST_JOBS_FIXTURE_FAULT;

fs.linkSync = (source, destination) => {
	if (!source.includes("/.openfrost-stage-")) return linkSync(source, destination);
	if (fault === "before-publication") process.kill(process.pid, "SIGKILL");
	linkSync(source, destination);
	if (fault === "after-publication") process.kill(process.pid, "SIGKILL");
};

fs.renameSync = (source, destination) => {
	if (fault === "ENOSPC" && destination.includes("/jobs/") && destination.endsWith(".json")) {
		const record = JSON.parse(fs.readFileSync(source, "utf8"));
		if (record.nextStep === 1) throw Object.assign(new Error(fault), { code: fault });
	}
	renameSync(source, destination);
};

syncBuiltinESMExports();
