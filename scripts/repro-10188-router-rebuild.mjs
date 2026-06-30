import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, "..");

const paths = {
	base: join(repoRoot, "packages/better-auth/src/auth/base.ts"),
	api: join(repoRoot, "packages/better-auth/src/api/index.ts"),
	admin: join(repoRoot, "packages/better-auth/src/plugins/admin/admin.ts"),
	organization: join(repoRoot, "packages/better-auth/src/plugins/organization"),
};

function read(path) {
	return readFileSync(path, "utf8");
}

function walk(dir) {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) return walk(path);
		return path;
	});
}

function lineNumber(source, needle) {
	const index = source.indexOf(needle);
	if (index === -1) return null;
	return source.slice(0, index).split("\n").length;
}

function required(source, needle, label) {
	const line = lineNumber(source, needle);
	if (!line) throw new Error(`Missing expected source shape: ${label}`);
	return line;
}

function extractBalancedObject(source, marker) {
	const markerIndex = source.indexOf(marker);
	if (markerIndex === -1) throw new Error(`Missing marker: ${marker}`);
	const start = source.indexOf("{", markerIndex);
	if (start === -1) throw new Error(`Missing object after marker: ${marker}`);

	let depth = 0;
	for (let index = start; index < source.length; index += 1) {
		const char = source[index];
		if (char === "{") depth += 1;
		if (char === "}") depth -= 1;
		if (depth === 0) return source.slice(start, index + 1);
	}
	throw new Error(`Unbalanced object after marker: ${marker}`);
}

function countTopLevelProperties(objectSource) {
	let depth = 0;
	let inString = null;
	let escape = false;
	let token = "";
	const properties = [];

	function pushToken() {
		const normalized = token.trim();
		token = "";
		if (!normalized || normalized.startsWith("...")) return;
		properties.push(normalized);
	}

	for (let index = 1; index < objectSource.length - 1; index += 1) {
		const char = objectSource[index];
		if (inString) {
			escape = char === "\\" && !escape;
			if (char === inString && !escape) inString = null;
			if (char !== "\\") escape = false;
			continue;
		}
		if (char === '"' || char === "'" || char === "`") {
			inString = char;
			continue;
		}
		if (char === "{" || char === "(" || char === "[") depth += 1;
		if (char === "}" || char === ")" || char === "]") depth -= 1;
		if (depth === 0 && char === ",") {
			pushToken();
			continue;
		}
		if (depth === 0) token += char;
	}
	pushToken();
	return properties.length;
}

function countOccurrences(source, needle) {
	return source.split(needle).length - 1;
}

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

const baseSource = read(paths.base);
const apiSource = read(paths.api);
const adminSource = read(paths.admin);
const organizationSources = walk(paths.organization)
	.filter((path) => path.endsWith(".ts"))
	.map(read)
	.join("\n");

const sourceShape = {
	initialApiLine: required(
		baseSource,
		"const { api } = getEndpoints(authContext, options);",
		"auth.api endpoints built during auth creation",
	),
	handlerRouterLine: required(
		baseSource,
		"const { handler } = router(handlerCtx, options);",
		"auth.handler rebuilds router",
	),
	routerGetEndpointsLine: required(
		apiSource,
		"const { api, middlewares } = getEndpoints(ctx, options);",
		"router rebuilds endpoints",
	),
	createRouterLine: required(
		apiSource,
		"return createRouter(api, {",
		"router calls createRouter",
	),
	baseEndpoints: countTopLevelProperties(
		extractBalancedObject(apiSource, "const baseEndpoints ="),
	),
	adminEndpoints: countTopLevelProperties(
		extractBalancedObject(adminSource, "endpoints:"),
	),
	organizationEndpointFactories:
		countOccurrences(organizationSources, "createAuthEndpoint(") +
		countOccurrences(organizationSources, "createAuthEndpoint.serverOnly("),
};

const config = {
	endpoints: numberArg(
		"endpoints",
		sourceShape.baseEndpoints +
			sourceShape.adminEndpoints +
			sourceShape.organizationEndpointFactories +
			2,
	),
	sequentialRequests: numberArg("sequential", 10),
	parallelRequests: numberArg("parallel", 10),
	workPerEndpoint: numberArg("work", 25_000),
};

let getEndpointsCalls = 0;
let routerCalls = 0;
let endpointFactoryCalls = 0;

function burnCpu(iterations, seed) {
	let value = seed + 1;
	for (let index = 0; index < iterations; index += 1) {
		value = (value * 1664525 + 1013904223) >>> 0;
	}
	return value;
}

function makeEndpoint(index) {
	endpointFactoryCalls += 1;
	const fingerprint = burnCpu(config.workPerEndpoint, index);
	return {
		path: index === config.endpoints - 1 ? "/ok" : `/endpoint-${index}`,
		method: "GET",
		fingerprint,
		handler() {
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
			});
		},
	};
}

function getEndpoints() {
	getEndpointsCalls += 1;
	const endpoints = {};
	for (let index = 0; index < config.endpoints; index += 1) {
		endpoints[`endpoint${index}`] = makeEndpoint(index);
	}
	return endpoints;
}

function createRouter(endpoints) {
	const routeTable = new Map();
	for (const endpoint of Object.values(endpoints)) {
		burnCpu(Math.floor(config.workPerEndpoint / 4), endpoint.fingerprint);
		routeTable.set(`GET ${endpoint.path}`, endpoint.handler);
	}
	return {
		handler(request) {
			const url = new URL(request.url);
			return routeTable.get(`${request.method} ${url.pathname}`)?.(request);
		},
	};
}

function router() {
	routerCalls += 1;
	const endpoints = getEndpoints();
	return createRouter(endpoints);
}

function createPerRequestHandler() {
	return async function handler(request) {
		const handlerCtx = {};
		void handlerCtx;
		const built = router();
		return built.handler(request);
	};
}

function createMemoizedHandler() {
	let built;
	return async function handler(request) {
		if (!built) built = router();
		return built.handler(request);
	};
}

async function timeOne(handler) {
	const start = performance.now();
	const response = await handler(new Request("https://example.test/ok"));
	await response.text();
	return performance.now() - start;
}

async function runSequential(handler, count) {
	const durations = [];
	const start = performance.now();
	for (let index = 0; index < count; index += 1) {
		durations.push(await timeOne(handler));
	}
	return { wallMs: performance.now() - start, durations };
}

async function runParallel(handler, count) {
	const start = performance.now();
	const durations = await Promise.all(
		Array.from({ length: count }, () => timeOne(handler)),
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

function snapshotCounters() {
	return { getEndpointsCalls, routerCalls, endpointFactoryCalls };
}

function summarize(label, result, before) {
	const after = snapshotCounters();
	const delta = {
		getEndpointsCalls: after.getEndpointsCalls - before.getEndpointsCalls,
		routerCalls: after.routerCalls - before.routerCalls,
		endpointFactoryCalls:
			after.endpointFactoryCalls - before.endpointFactoryCalls,
	};

	console.log(`\n${label}`);
	console.log(`  wall: ${result.wallMs.toFixed(2)}ms`);
	console.log(
		`  per request: min=${Math.min(...result.durations).toFixed(2)}ms p50=${percentile(result.durations, 50).toFixed(2)}ms p95=${percentile(result.durations, 95).toFixed(2)}ms max=${Math.max(...result.durations).toFixed(2)}ms`,
	);
	console.log(
		`  rebuilds: router=${delta.routerCalls} getEndpoints=${delta.getEndpointsCalls} endpointFactories=${delta.endpointFactoryCalls}`,
	);
	return { result, delta };
}

async function measure(label, makeHandler) {
	const handler = makeHandler();

	let before = snapshotCounters();
	const sequential = summarize(
		`${label}: sequential x${config.sequentialRequests}`,
		await runSequential(handler, config.sequentialRequests),
		before,
	);

	before = snapshotCounters();
	const parallel = summarize(
		`${label}: Promise.all parallel x${config.parallelRequests}`,
		await runParallel(handler, config.parallelRequests),
		before,
	);
	return { sequential, parallel };
}

console.log("Issue #10188 router rebuild repro");
console.log("\nSource verification");
console.log(
	`  auth.api getEndpoints once: packages/better-auth/src/auth/base.ts:${sourceShape.initialApiLine}`,
);
console.log(
	`  auth.handler calls router per request: packages/better-auth/src/auth/base.ts:${sourceShape.handlerRouterLine}`,
);
console.log(
	`  router calls getEndpoints: packages/better-auth/src/api/index.ts:${sourceShape.routerGetEndpointsLine}`,
);
console.log(
	`  router calls createRouter: packages/better-auth/src/api/index.ts:${sourceShape.createRouterLine}`,
);
console.log(
	`  source-derived endpoint scale: base=${sourceShape.baseEndpoints} admin=${sourceShape.adminEndpoints} organizationFactories=${sourceShape.organizationEndpointFactories}`,
);

console.log("\nTiming model");
console.log(
	`  config: endpoints=${config.endpoints} workPerEndpoint=${config.workPerEndpoint} sequential=${config.sequentialRequests} parallel=${config.parallelRequests}`,
);

const reported = await measure(
	"current source shape (router inside handler)",
	createPerRequestHandler,
);
const memoized = await measure(
	"memoized control (router cached per auth instance)",
	createMemoizedHandler,
);

const expectedParallelFactories = config.endpoints * config.parallelRequests;
const verified =
	reported.parallel.delta.routerCalls === config.parallelRequests &&
	reported.parallel.delta.getEndpointsCalls === config.parallelRequests &&
	reported.parallel.delta.endpointFactoryCalls === expectedParallelFactories &&
	memoized.parallel.delta.routerCalls === 0 &&
	memoized.parallel.delta.getEndpointsCalls === 0 &&
	memoized.parallel.delta.endpointFactoryCalls === 0;

console.log("\nVerdict");
if (!verified) {
	console.log(
		"  FAIL: the measured rebuild counts did not match expectations.",
	);
	process.exitCode = 1;
} else {
	console.log(
		"  PASS: parallel handler calls rebuild router/endpoints once per request; memoized control does not.",
	);
	console.log(
		"  The high max latency in the parallel case is expected because synchronous router construction queues on one JS thread.",
	);
}
