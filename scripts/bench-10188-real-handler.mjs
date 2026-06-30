import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";

const distEntry = new URL(
	"../packages/better-auth/dist/index.mjs",
	import.meta.url,
);

function numberArg(name, fallback) {
	const prefix = `--${name}=`;
	const arg = process.argv.find((value) => value.startsWith(prefix));
	if (!arg) return fallback;
	const parsed = Number(arg.slice(prefix.length));
	if (!Number.isFinite(parsed) || parsed < 0) {
		throw new Error(`Invalid --${name} value: ${arg.slice(prefix.length)}`);
	}
	return parsed;
}

const config = {
	sequentialRequests: numberArg("sequential", 50),
	parallelRequests: numberArg("parallel", 50),
	rounds: numberArg("rounds", 3),
};

if (!existsSync(distEntry)) {
	console.error("Missing packages/better-auth/dist.");
	console.error("Run: corepack pnpm --filter better-auth... build");
	process.exit(1);
}

const [{ betterAuth }, { admin }, { organization }, { memoryAdapter }] =
	await Promise.all([
		import("../packages/better-auth/dist/index.mjs"),
		import("../packages/better-auth/dist/plugins/admin/index.mjs"),
		import("../packages/better-auth/dist/plugins/organization/index.mjs"),
		import("../packages/better-auth/dist/adapters/memory-adapter/index.mjs"),
	]);

function createAuth(plugins) {
	return betterAuth({
		secret: "better-auth-secret-that-is-long-enough",
		baseURL: "http://localhost:3000",
		database: memoryAdapter({}),
		plugins,
		rateLimit: {
			enabled: false,
		},
		logger: {
			disabled: true,
		},
	});
}

async function timeOne(auth) {
	const start = performance.now();
	const response = await auth.handler(
		new Request("http://localhost:3000/api/auth/ok"),
	);
	await response.text();
	return performance.now() - start;
}

async function runSequential(auth, count) {
	const durations = [];
	const start = performance.now();
	for (let index = 0; index < count; index += 1) {
		durations.push(await timeOne(auth));
	}
	return { wallMs: performance.now() - start, durations };
}

async function runParallel(auth, count) {
	const start = performance.now();
	const durations = await Promise.all(
		Array.from({ length: count }, () => timeOne(auth)),
	);
	return { wallMs: performance.now() - start, durations };
}

function percentile(values, pct) {
	const sorted = [...values].sort((a, b) => a - b);
	const index = Math.min(
		sorted.length - 1,
		Math.ceil((pct / 100) * sorted.length) - 1,
	);
	return sorted[index] ?? 0;
}

function summarize(label, result) {
	console.log(`\n${label}`);
	console.log(`  wall: ${result.wallMs.toFixed(2)}ms`);
	console.log(
		`  per request: min=${Math.min(...result.durations).toFixed(2)}ms p50=${percentile(result.durations, 50).toFixed(2)}ms p95=${percentile(result.durations, 95).toFixed(2)}ms max=${Math.max(...result.durations).toFixed(2)}ms`,
	);
}

console.log("Issue #10188 real auth.handler benchmark");
console.log(
	`Config: sequential=${config.sequentialRequests} parallel=${config.parallelRequests} rounds=${config.rounds}`,
);

async function runScenario(label, plugins) {
	const auth = createAuth(plugins);
	await timeOne(auth);

	console.log(`\nScenario: ${label}`);
	for (let round = 1; round <= config.rounds; round += 1) {
		console.log(`\nRound ${round}`);
		summarize(
			`real auth.handler /ok sequential x${config.sequentialRequests}`,
			await runSequential(auth, config.sequentialRequests),
		);
		summarize(
			`real auth.handler /ok Promise.all parallel x${config.parallelRequests}`,
			await runParallel(auth, config.parallelRequests),
		);
	}
}

await runScenario("base endpoints only", []);
await runScenario("organization + admin plugins", [organization(), admin()]);
