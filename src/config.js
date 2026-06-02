const dotenv = require("dotenv");
const os = require("os");
const { Cluster } = require("puppeteer-cluster");

const OS_CORES = os.cpus().length;
const OS_RAM = os.totalmem();

const ASSETS_PATH_CDN = "https://cdn.rendleysdk.com/sdk/assets";

dotenv.config();

const concurrencyMode = {
	context: Cluster.CONCURRENCY_CONTEXT, // opens a new window for each task
	page: Cluster.CONCURRENCY_PAGE, // opens a new tab for each task (might require focus)
	browser: Cluster.CONCURRENCY_BROWSER, // opens a new browser for each task
};

const logMode = {
	none: "none",
	console: "console",
	file: "file",
	both: "both",
};

const logLevel = {
	none: 0,
	error: 1,
	warn: 2,
	info: 3,
};

module.exports = {
	port: process.env.PORT || 3000,
	// Hostname Puppeteer loads the renderer page under. The Rendley license
	// is domain-locked (validates window.location.hostname), so the headless
	// Chrome must believe it's on a licensed origin. We map this name to
	// 127.0.0.1 via Chrome's --host-resolver-rules (see RenderController), so
	// the page is still served by THIS container's Express server over
	// loopback — no DNS, no public domain, no network round-trip. Default is
	// the dev license domain; override with RENDER_HOST.
	renderHost: process.env.RENDER_HOST || "dev.dollhouse.world",
	license: {
		licenseName: process.env.LICENSE_NAME,
		licenseKey: process.env.LICENSE_KEY,
	},
	rendering: {
		chunkPartialBufferSize: 5 * 1024 * 1024, // 5MB
		maxCoresPerVideo: OS_CORES,
		maxRamPerVideo: "4096",
		maxGpuPerVideo: "512",
		// Use the L4's hardware decode/encode (NVENC). The render view
		// applies these to the engine AFTER deserialize, overriding
		// whatever the serialized state carried. Upstream shipped
		// "prefer-software", which left the GPU encoding on CPU.
		preferredDecodingAcceleration: "prefer-hardware",
		preferredEncodingAcceleration: "prefer-hardware",
		concurrencyMode: concurrencyMode.browser,
		// Render chunks SERIALLY by default. The cluster previously ran
		// `totalChunks + 1` browsers at once, each spinning a WebCodecs
		// hardware (NVENC) encoder on the single L4 — all concurrent
		// video chunks failed simultaneously in the encoder worker
		// ("page.evaluate threw" at the encoder blob worker) while only
		// the lone audio chunk survived. Serial rendering keeps one
		// encoder session live at a time; override with
		// RENDER_MAX_CONCURRENCY once we know the L4's safe session count.
		maxConcurrency: Number(process.env.RENDER_MAX_CONCURRENCY) || 1,
	},
	logging: {
		logMode: logMode.console,
		// `info` (was `warn`) so the cluster.task's elaborate page.on
		// ('console') handler — which filters by this level — actually
		// forwards page-side info-level logs to Cloud Run stdout. With
		// `warn` set, in-page Rendley diagnostics ("Called handleSetupLibrary",
		// asset-load progress, etc.) are silently dropped, making the
		// "render hangs for 5 min" failure mode impossible to debug.
		consoleLogLevel: logLevel.info,
	},
	logMode,
	logLevel,
	assetsPathCDN: ASSETS_PATH_CDN,
};
