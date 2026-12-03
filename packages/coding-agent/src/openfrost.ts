#!/usr/bin/env node
import { startOpenFrost } from "./openfrost/preview.ts";

try {
	await startOpenFrost(process.argv.slice(2));
} catch (error) {
	console.error(`OpenFrost: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
}
