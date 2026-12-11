import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { fsyncSync, linkSync, renameSync } = fs;
const fault = process.env.OPENFROST_JOBS_FIXTURE_FAULT;
let killAfterCheckpointSync = false;

fs.linkSync = (source, destination) => {
	if (!source.includes("/.openfrost-stage-")) return linkSync(source, destination);
	if (fault === "before-publication") process.kill(process.pid, "SIGKILL");
	linkSync(source, destination);
	if (fault === "after-publication") process.kill(process.pid, "SIGKILL");
};

fs.renameSync = (source, destination) => {
	if (destination.includes("/jobs/") && destination.endsWith(".json")) {
		const record = JSON.parse(fs.readFileSync(source, "utf8"));
		if (fault === "ENOSPC" && record.nextStep === 1) throw Object.assign(new Error(fault), { code: fault });
		if (fault === "before-first-checkpoint" && record.nextStep === 1 && record.state !== "running") {
			process.kill(process.pid, "SIGKILL");
		}
		if (fault === "before-result-checkpoint" && record.nextStep === 2 && record.state !== "running") {
			process.kill(process.pid, "SIGKILL");
		}
		killAfterCheckpointSync =
			(fault === "after-result-checkpoint" && record.nextStep === 1 && record.state === "queued") ||
			(fault === "after-draft-checkpoint" && record.nextStep === 2 && record.state === "draft");
	}
	renameSync(source, destination);
};

fs.fsyncSync = (fd) => {
	fsyncSync(fd);
	if (killAfterCheckpointSync && fs.fstatSync(fd).isDirectory()) process.kill(process.pid, "SIGKILL");
};

syncBuiltinESMExports();
