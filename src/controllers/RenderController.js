const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { exec } = require("child_process");
const { Cluster } = require("puppeteer-cluster");
const fsSync = require("fs");

const RenderView = require("../views/render");
const config = require("../config");

if (config.logging.logMode === config.logMode.file || config.logging.logMode === config.logMode.both) {
	if (!fsSync.existsSync("logs")) {
		fsSync.mkdirSync("logs");
	}
}

process.on("exit", () => {
	console.log("\x1b[0m"); // Reset all colors
});

process.on("SIGINT", () => {
	process.exit();
});

process.on("SIGTERM", () => {
	process.exit();
});

function getVideoExtensionsFromData(data) {
	if (data.settings.encoderCodec) {
		if (data.settings.encoderCodec === "vp9" || data.settings.encoderCodec === "vp8") {
			return ["webm", "ogg"];
		} else {
			return ["mp4", "aac"];
		}
	} else {
		return ["mp4", "aac"];
	}
}

// -----------------------------------------------------------------------------
// Persistent puppeteer-cluster
// -----------------------------------------------------------------------------
// Chrome + puppeteer-cluster boot is the single largest fixed cost of a render
// (~10-30s on the L4). The legacy controller launched a fresh cluster on every
// POST and closed it on the response, paying that cost every time. The
// persistent cluster below is launched ONCE per process via initCluster() and
// reused across every render until the process exits — eliminating the
// per-request boot tax that dominates short-clip wall time.
//
// Per-render context (project state, chunk metadata, extensions) lives in
// `renderRegistry`, keyed by a per-render uuid. The task closure inside the
// cluster looks up its context via the uuid carried in its payload, and the
// renderer page is served by a single wildcard Express route registered once
// at initCluster time — replacing the per-chunk `app.get('/renderer/...')`
// calls the legacy code leaked into the router on every render.

const renderRegistry = new Map();
let clusterPromise = null;

function getPuppeteerArgs() {
	return [
		// Map the licensed render host to loopback so Chrome believes
		// it's on the licensed origin (Rendley validates
		// window.location.hostname) while the page is still served by
		// this container's own Express server. No DNS / public domain
		// needed. See config.renderHost.
		`--host-resolver-rules=MAP ${config.renderHost} 127.0.0.1`,
		// Treat the (http) render origin as a SECURE CONTEXT. WebCodecs
		// `VideoEncoder` only exists in secure contexts (https or
		// localhost); because we serve the page as
		// http://<renderHost>:<port> (renderHost is the licensed
		// domain, not localhost), VideoEncoder would otherwise be
		// undefined and every video chunk fails with
		// "ReferenceError: VideoEncoder is not defined". This flag
		// makes isSecureContext true for that exact origin so the
		// WebCodecs hardware (NVENC) encode path is available.
		`--unsafely-treat-insecure-origin-as-secure=http://${config.renderHost}:${config.port}`,
		"--use-gl=angle",
		"--use-angle=gl-egl",
		"--ignore-certificate-errors",
		"--ignore-certificate-errors-spki-list",
		"--no-sandbox",
		"--disable-dev-shm-usage",
		`--max-old-space-size=${config.rendering.maxRamPerVideo}`,
		`--force-gpu-mem-available-mb=${config.rendering.maxGpuPerVideo}`,
		"--disable-setuid-sandbox",
		"--ignore-gpu-blacklist",
		"--enable-webgl",
		"--enable-webcodecs",
		"--force-high-performance-gpu",
		"--enable-accelerated-video-decode",
		"--disable-background-timer-throttling",
		"--disable-renderer-backgrounding",
		"--disable-backgrounding-occluded-windows",
		// `--disable-software-rasterizer` removed (was here): on Cloud
		// Run GPU instances, Chrome falls back to SwiftShader when
		// EGL can't find the NVIDIA driver. Keeping the flag turned
		// any EGL setup failure into a hard SIGSEGV during WebGL
		// context creation — observed as a "Target closed" protocol
		// error after a 5-minute waitForFunction timeout, with zero
		// page-side console output reaching the host. With this flag
		// gone Chrome stays alive; if the NVIDIA driver path is
		// wired (LD_LIBRARY_PATH=/usr/local/nvidia/lib64 in the
		// Dockerfile) the L4 still does the work, otherwise we
		// render on SwiftShader and at least the pipeline produces
		// an MP4 instead of nothing.
		"--disable-gpu-vsync",
		"--enable-oop-rasterization",
	];
}

// 60 minutes — the cluster-level cap. Per-task timeouts (which depend on the
// project duration) are enforced inside the task via page.waitForFunction({
// timeout }). This is just the outer guard against a truly hung browser.
const CLUSTER_TIMEOUT_MS = 60 * 60 * 1000;

async function initCluster(expressApp) {
	if (clusterPromise) return clusterPromise;

	// Single wildcard route serves the renderer page for any active render.
	// Replaces the legacy per-chunk `app.get('/renderer/${randomId}/${index}')`
	// registrations that grew the express router unboundedly across renders.
	expressApp.get("/renderer/:renderId/:index", (req, res) => {
		const reg = renderRegistry.get(req.params.renderId);
		if (!reg) return res.status(404).send("Unknown render");
		const chunk = reg.chunks[parseInt(req.params.index, 10)];
		if (!chunk) return res.status(404).send("Unknown chunk");
		res.setHeader("Content-Type", "text/html");
		res.send(
			RenderView({
				data: reg.data,
				from: chunk.from,
				to: chunk.to,
				exportType: chunk.exportType,
				excludeClipTypes: chunk.excludeClipTypes,
			}),
		);
	});

	clusterPromise = (async () => {
		const cluster = await Cluster.launch({
			concurrency: config.rendering.concurrencyMode,
			// Serial by default (config.rendering.maxConcurrency = 1). Running
			// every chunk's NVENC encoder concurrently on one L4 made all
			// video chunks fail at once; see config.js. With dual-NVENC GPUs
			// (A4000, 3090) this can safely go to 2 via RENDER_MAX_CONCURRENCY.
			maxConcurrency: config.rendering.maxConcurrency,
			timeout: CLUSTER_TIMEOUT_MS,
			puppeteerOptions: {
				headless: true,
				timeout: CLUSTER_TIMEOUT_MS,
				protocolTimeout: CLUSTER_TIMEOUT_MS,
				ignoreHTTPSErrors: true,
				args: getPuppeteerArgs(),
			},
		});

		await cluster.task(async ({ page, data: payload }) => {
			const { renderId, from, to, index, exportType, excludeClipTypes, timeout } = payload;
			const reg = renderRegistry.get(renderId);
			if (!reg) throw new Error(`No render registered for ${renderId}`);
			const extensions = reg.extensions;

			console.log(`[CLUSTER ${index}] Rendering ${from} to ${to}`);

			const start = performance.now();

			let buffer = null;
			let cursor = 0;

			const queuedText = [];
			let outputCounter = 0;
			let stream;
			if (config.logging.logMode === config.logMode.file || config.logging.logMode === config.logMode.both) {
				stream = fsSync.createWriteStream(`logs/${renderId}-${index}.log`, { flags: "w" });
			}

			const ANSI_REGEX = /\x1b\[[0-9;]*m/g;
			const logOutput = (args) => {
				if (config.logging.logMode === config.logMode.console || config.logging.logMode === config.logMode.both) {
					console.log(...args);
				}
				if (config.logging.logMode === config.logMode.file || config.logging.logMode === config.logMode.both) {
					stream.write(
						args
							.map((arg) => (typeof arg === "object" ? JSON.stringify(arg) : arg))
							.join(" ")
							.replace(ANSI_REGEX, "") + "\n",
					);
				}
			};
			const flushQueuedText = () => {
				if (queuedText.length > 0) {
					let removeAt = -1;
					for (let i = 0; i < queuedText.length; i++) {
						if (queuedText[i].queueIndex <= outputCounter) {
							logOutput(queuedText[i].args);
							removeAt = i;
						}
					}
					if (removeAt > -1) {
						queuedText.splice(0, removeAt + 1);
					}
				}
			};
			const tryOutputText = (counter, args) => {
				flushQueuedText();
				if (counter <= outputCounter) {
					logOutput(args);
				} else {
					queuedText.push({ queueIndex: counter, args });
				}
			};

			page.on("console", async (msg) => {
				const localCounter = ++outputCounter;
				const logArgs = [];
				logArgs.push(`\x1b[1mCLUSTER ${index} \x1b[22m`);
				if (msg.args().length > 0) {
					let skipSecond = false;
					for (let i = 0; i < msg.args().length; i++) {
						if (skipSecond && i == 1) continue;
						try {
							const arg = msg.args()[i];
							const txt = await arg.jsonValue();
							if (i == 0 && txt.startsWith("%c")) {
								skipSecond = true;
								if (txt.startsWith("%c[WARN]")) {
									if (config.logging.consoleLogLevel < config.logLevel.warn) {
										return;
									}

									logArgs[0] = "\x1b[33m" + logArgs[0];
									logArgs.push("\x1b[1m[WARN]: \x1b[22m");
								} else if (txt.startsWith("%c[ERROR]")) {
									if (config.logging.consoleLogLevel < config.logLevel.error) {
										return;
									}

									logArgs[0] = "\x1b[31m" + logArgs[0];
									logArgs.push("\x1b[1m[ERROR]: \x1b[22m");
								} else {
									if (config.logging.consoleLogLevel < config.logLevel.info) {
										return;
									}

									logArgs[0] = "\x1b[37m" + logArgs[0];
									logArgs.push("\x1b[1m[INFO]: \x1b[22m");
								}
							} else {
								if (typeof txt === "object") {
									logArgs.push("\x1b[0m"); // Reset the colors if we're pushing an object as it will mess the other colors from console.log formating
								}
								logArgs.push(txt);
							}
						} catch (err) {
							// If jsonValue() fails, fallback to evaluate()
							try {
								const arg = msg.args()[i];
								const txt = await arg.evaluate((obj) => {
									// Convert object to a string in the browser context
									return obj instanceof Node
										? obj.outerHTML // For DOM elements
										: obj.toString();
								});
								if (i == 0 && txt.startsWith("%c")) {
									skipSecond = true;
									if (txt.startsWith("%c[WARN]")) {
										if (config.logging.consoleLogLevel < config.logLevel.warn) {
											return;
										}

										logArgs[0] = "\x1b[33m" + logArgs[0];
										logArgs.push("\x1b[1m[WARN]: \x1b[22m");
									} else if (txt.startsWith("%c[ERROR]")) {
										if (config.logging.consoleLogLevel < config.logLevel.error) {
											return;
										}

										logArgs[0] = "\x1b[31m" + logArgs[0];
										logArgs.push("\x1b[1m[ERROR]: \x1b[22m");
									} else {
										if (config.logging.consoleLogLevel < config.logLevel.info) {
											return;
										}

										logArgs[0] = "\x1b[37m" + logArgs[0];
										logArgs.push("\x1b[1m[INFO]: \x1b[22m");
									}
								} else {
									logArgs.push(txt);
								}
							} catch (e) {
								logArgs.push("[Unserializable]");
							}
						}
					}

					tryOutputText(localCounter, logArgs);
				}
			});

			const pageUrl = `http://${config.renderHost}:${config.port}/renderer/${renderId}/${index}`;
			console.log(`[CLUSTER ${index}] Page URL: ${pageUrl}`);

			// Unfiltered page-side console forwarder + page error / failed
			// request handlers. The existing handler at the top of cluster.task
			// has elaborate filtering by consoleLogLevel and only fires for
			// %c-prefixed messages — useful upstream, useless when the page
			// itself is silently crashing. This forwards EVERYTHING so
			// in-browser failures (license rejection, asset CDN errors, GL
			// context creation failures, deserialize crashes) surface.
			page.on("console", (msg) => console.log(`[CLUSTER ${index}] PAGE:${msg.type()}:`, msg.text()));
			page.on("pageerror", (err) => console.error(`[CLUSTER ${index}] PAGE ERROR:`, err.message));
			page.on("requestfailed", (req) =>
				console.error(`[CLUSTER ${index}] REQUEST FAILED:`, req.url(), req.failure()?.errorText),
			);

			console.log(`[CLUSTER ${index}] page.goto starting at`, Date.now());
			try {
				await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
			} catch (err) {
				console.error(`[CLUSTER ${index}] page.goto threw:`, err.message);
				throw err;
			}
			console.log(`[CLUSTER ${index}] page.goto done at`, Date.now(), "waitForFunction(exportVideo) starting");

			try {
				await page.waitForFunction(() => typeof window.exportVideo === "function", {
					timeout: timeout,
				});
			} catch (err) {
				// Most commonly this throws "Target closed" — meaning Chrome
				// crashed during init (typically GPU driver issue). The page
				// error / requestfailed handlers above will have logged the
				// real cause by now.
				console.error(`[CLUSTER ${index}] waitForFunction(exportVideo) threw:`, err.message);
				throw err;
			}
			console.log(`[CLUSTER ${index}] waitForFunction(exportVideo) done at`, Date.now());

			await page.exposeFunction("prepareBuffer", (size) => {
				buffer = new Uint8Array(size);
			});

			await page.exposeFunction("feedBuffer", (data) => {
				buffer.set(new Uint8Array(data), cursor);
				cursor += data.length;
			});

			console.log(`[CLUSTER ${index}] starting page.evaluate(exportVideo)`);
			let result;
			try {
				result = await page.evaluate(async () => {
					return await window.exportVideo();
				});
				console.log(`[CLUSTER ${index}] page.evaluate returned`, JSON.stringify(result));
			} catch (err) {
				console.error(`[CLUSTER ${index}] page.evaluate threw:`, err.message, err.stack);
				throw err;
			}

			if (stream) {
				stream.end();
			}

			if (!result) {
				throw new Error(`CLUSTER ${index}: Something went wrong`);
			}

			console.log(`[CLUSTER ${index}] End rendering chunk`, `(Took: ${(performance.now() - start) / 1000})`);

			const extension = exportType === "audio_only" ? extensions[1] : extensions[0];
			const storedPath = path.join(getTempDir(renderId), `${index}.${extension}`);
			await storeToFS(storedPath, buffer);

			return { index, exportType, storedPath };
		});

		return cluster;
	})();

	return clusterPromise;
}

async function closeCluster() {
	if (!clusterPromise) return;
	const cluster = await clusterPromise;
	await cluster.close();
	clusterPromise = null;
}

async function renderVideo(data) {
	if (!clusterPromise) {
		throw new Error(
			"Render cluster not initialized. Call initCluster(expressApp) at server startup before accepting render requests.",
		);
	}
	const cluster = await clusterPromise;

	const renderId = crypto.randomUUID();
	const extensions = getVideoExtensionsFromData(data);

	const fitDuration = data.timeline.fitDuration;
	const chunksCount = Math.min(
		config.rendering.maxCoresPerVideo,
		Math.ceil(fitDuration / 60), // 1 minute per chunk
	);
	const chunkDuration = fitDuration / chunksCount;
	// Per-task timeout passed to page.waitForFunction inside the task body.
	// Sized to the project duration × chunk count × 10 — same heuristic the
	// legacy code used, just plumbed through the payload instead of captured
	// by the per-render Cluster.launch.
	const taskTimeout = fitDuration * chunksCount * 10000;

	// Build chunk descriptors. Video chunks 0..chunksCount-1, audio at
	// chunksCount. The wildcard /renderer/:renderId/:index route reads
	// these out of renderRegistry to serve each chunk's page.
	const chunks = [];
	for (let i = 0; i < chunksCount; i++) {
		chunks.push({
			from: i * chunkDuration,
			to: Math.min((i + 1) * chunkDuration, fitDuration),
			index: i,
			exportType: "video_only",
			excludeClipTypes: [],
		});
	}
	chunks.push({
		from: 0,
		to: fitDuration,
		index: chunksCount,
		exportType: "audio_only",
		excludeClipTypes: [],
	});

	renderRegistry.set(renderId, { data, extensions, chunks });

	let chunksPaths = [];
	let hasAudio = true;
	let finalVideoPath;

	try {
		// cluster.execute returns a promise per task; Promise.all gives us
		// per-render completion without depending on cluster.idle() (which
		// would observe other renders' queued work).
		const results = await Promise.all(
			chunks.map((chunk) =>
				cluster.execute({ renderId, ...chunk, timeout: taskTimeout }).catch((err) => {
					// Audio failure is non-fatal — fall back to a video-only mux,
					// matching legacy behaviour. Video failure aborts the render.
					if (chunk.exportType === "audio_only") {
						console.warn(`[render ${renderId}] audio chunk failed:`, err.message);
						return null;
					}
					throw err;
				}),
			),
		);

		const audioResult = results.find((r) => r && r.exportType === "audio_only");
		hasAudio = !!audioResult;
		const videoResults = results
			.filter((r) => r && r.exportType === "video_only")
			.sort((a, b) => a.index - b.index);

		chunksPaths = videoResults.map((r) => r.storedPath);
		if (hasAudio) chunksPaths.push(audioResult.storedPath);

		finalVideoPath = await mergeFinalVideoFromChunks(
			renderId,
			chunksPaths,
			fitDuration,
			hasAudio,
			extensions,
		);
	} catch (error) {
		console.log("[ERROR]", error);
		throw error;
	} finally {
		await deleteFromFS(getTempDir(renderId));
		renderRegistry.delete(renderId);
	}

	console.log(`[RENDER DONE] Final video path: ${finalVideoPath}`);
	return `/videos/${renderId}.${extensions[0]}`;
}

function mergeFinalVideoFromChunks(randomId, chunksPaths, fitDuration, hasAudio, extensions) {
	return new Promise(async (resolve, reject) => {
		const outputFilePath = getOutputPath(randomId, extensions);

		const tempChunksInputFile = path.join(getTempDir(randomId), `input_chunks.txt`);

		await createPathIfNotExists(outputFilePath);

		// the audio chunk is added last
		// pop removes the last element and mutates the array
		const audioChunk = hasAudio ? chunksPaths.pop() : null;

		// Write chunk paths to the temporary file
		const fileContent = chunksPaths.map((fileName) => `file '${fileName}'`).join("\n");

		await storeToFS(tempChunksInputFile, fileContent);

		// Construct the ffmpeg command using the temporary file
		// using fitDuration to trim the mixed audio - not necessary if the whole video is being rendered
		let ffmpegCmd;
		if (audioChunk) {
			const audioCodec = extensions[1] === "aac" ? "aac" : "libvorbis";
			ffmpegCmd = `ffmpeg -f concat -safe 0 -i ${tempChunksInputFile} -ss 00:00:00 -t ${fitDuration} -i ${audioChunk}  -c:v copy -c:a ${audioCodec} -map 0:v:0 -map 1:a:0 ${outputFilePath}`;
		} else {
			ffmpegCmd = `ffmpeg -f concat -safe 0 -i ${tempChunksInputFile} -c:v copy -map 0:v:0 ${outputFilePath}`;
		}

		exec(ffmpegCmd, (error, stdout, stderr) => {
			if (error) {
				console.error("Error during ffmpeg merge:", stderr);
				reject(error);
			} else {
				resolve(outputFilePath);
			}
		});
	});
}

function getTempDir(id) {
	return path.join(__dirname, `../../temp/${id}`);
}

function getOutputPath(id, extensions) {
	return path.join(__dirname, `../../videos/${id}.${extensions[0]}`);
}

async function storeToFS(absolutePath, file) {
	await createPathIfNotExists(absolutePath);

	await fs.writeFile(absolutePath, file);

	return absolutePath;
}

async function deleteFromFS(absolutePath) {
	try {
		await fs.unlink(absolutePath, { recursive: true, force: true });
	} catch {
		return null;
	}
}

async function createPathIfNotExists(absolutePath) {
	const dir = path.dirname(absolutePath);

	await fs.mkdir(dir, { recursive: true });
}

module.exports = { renderVideo, initCluster, closeCluster };
