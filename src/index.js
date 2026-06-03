const express = require("express");
const path = require("path");
// Uncomment these for https
//const https = require("https");
//const fs = require("fs");

const RenderController = require("./controllers/RenderController");
const RenderCompletedView = require("./views/render_completed");
const config = require("./config");

const sampleData = require("./data/data.json");

const app = express();

// Static directories
// Bumped from express's 100 KB default. A full project's serialized
// Rendley `Engine` state runs ~140 KB for a 14-min timeline and
// scales roughly linearly with shot count; 10 MB covers every
// realistic project without inviting abuse. POST callers that exceed
// this should fail loudly (413) rather than silently truncate.
app.use(express.json({ limit: "10mb" }));
// Serve rendered mp4s with CHUNKED transfer-encoding, NOT
// express.static. Cloud Run caps a buffered (Content-Length) HTTP/1
// response at 32 MiB — and express.static/res.sendFile always set
// Content-Length — so a full-length mp4 returned 500 ("Response size
// was too large"). Per Cloud Run's limits, the cap does NOT apply to
// `Transfer-Encoding: chunked` / streamed responses. Piping a read
// stream WITHOUT setting Content-Length makes Node use chunked
// encoding, lifting the cap with no HTTP/2 needed. No Range support
// (the caller fetches the whole file once), which is what lets us
// omit Content-Length.
app.get("/videos/:name", (req, res) => {
	const fs = require("fs");
	// Guard against path traversal — only a bare filename is allowed.
	const name = path.basename(req.params.name);
	const full = path.join(__dirname, "../videos", name);
	fs.stat(full, (err) => {
		if (err) return res.status(404).send("Not found");
		res.setHeader(
			"Content-Type",
			name.endsWith(".webm") ? "video/webm" : "video/mp4",
		);
		// Intentionally NO Content-Length → Node emits Transfer-Encoding:
		// chunked → Cloud Run's 32 MiB buffered-response cap does not apply.
		const stream = fs.createReadStream(full);
		stream.on("error", () => res.destroy());
		stream.pipe(res);
	});
});
app.use("/", express.static(path.join(__dirname, "../public")));

// Routes
//
// `GET /` is intentionally a cheap health check, NOT an auto-render of
// the bundled sample. The upstream demo renders `data.json` on GET,
// which means any unauthenticated traffic — bot probes, search
// crawlers, accidental load-balancer checks — kicks off a 5-minute
// 6-worker Puppeteer-cluster render and saturates the cluster pool
// for legitimate POST callers. Healthcheck on GET, real renders on
// POST.
app.get("/", (req, res) => res.json({ ok: true }));

// `/diag/egress` — confirms the container can reach the Rendley
// asset CDN that `engine.init`'s `onSetupLibrary` callback fetches
// (transitions.json + effects + filters). When the render hangs
// silently, this is the first thing to check.
app.get("/diag/egress", async (req, res) => {
	try {
		const t0 = Date.now();
		const r = await fetch("https://cdn.rendleysdk.com/sdk/assets/transitions/transitions.json", {
			signal: AbortSignal.timeout(10000),
		});
		res.json({ ok: r.ok, status: r.status, ms: Date.now() - t0 });
	} catch (err) {
		res.status(500).json({ error: err.message, name: err.name });
	}
});

// `/diag/nvidia` — runs `nvidia-smi` directly. The most direct test
// of whether Cloud Run actually mounted the NVIDIA driver into this
// container. If this fails ("command not found" or non-zero exit),
// we know the driver mount itself is the problem, not Chrome's flags.
app.get("/diag/nvidia", (req, res) => {
	const { exec } = require("child_process");
	exec("nvidia-smi", { timeout: 10000 }, (err, stdout, stderr) => {
		if (err) {
			return res.status(500).json({
				error: err.message,
				code: err.code,
				stdout: stdout?.toString(),
				stderr: stderr?.toString(),
			});
		}
		res.type("text").send(stdout);
	});
});

// `/diag/nvidia/files` — lists what NVIDIA installs into the container.
// Cloud Run mounts the host driver under /usr/local/nvidia, but the
// exact subdirs and library names depend on the driver release and
// container image. We need this to know which `libEGL_nvidia.so.*` and
// which `egl_vendor.d/*.json` ICD config to point Chrome's EGL loader
// at (via env vars + Chrome args).
app.get("/diag/nvidia/files", (req, res) => {
	const { exec } = require("child_process");
	exec(
		"ls -la /usr/local/nvidia/ 2>&1; echo '---lib64---'; ls -la /usr/local/nvidia/lib64/ 2>&1 | head -50; " +
			"echo '---bin---'; ls -la /usr/local/nvidia/bin/ 2>&1; " +
			"echo '---egl_vendor.d (system)---'; ls -la /usr/share/glvnd/egl_vendor.d/ 2>&1; " +
			"echo '---egl_vendor.d (nvidia)---'; ls -la /usr/local/nvidia/share/glvnd/egl_vendor.d/ 2>&1; " +
			"echo '---env---'; env | grep -i -E 'NVIDIA|EGL|GL|VK_|LD_'",
		{ timeout: 10000 },
		(err, stdout, stderr) => {
			res.type("text").send(stdout + "\n---stderr---\n" + (stderr || ""));
		},
	);
});

// `/diag/gpu` — launches a one-off Puppeteer Chrome with our render
// args, navigates to `chrome://gpu`, and dumps the rendered page text.
// This is the authoritative answer to "what does Chrome think it can
// render with?" — search the dump for "WebGL", "GL_RENDERER", and
// "Hardware accelerated". If WebGL is "Software only" we know to
// wire NVIDIA EGL; if WebGL is "Hardware accelerated" but the L4 ID
// doesn't appear in GL_RENDERER, we're on SwiftShader.
app.get("/diag/gpu", async (req, res) => {
	const puppeteer = require("puppeteer");
	const config = require("./config");
	let browser;
	try {
		browser = await puppeteer.launch({
			headless: true,
			args: [
				"--no-sandbox",
				"--disable-dev-shm-usage",
				"--disable-setuid-sandbox",
				"--use-gl=angle",
				"--use-angle=gl-egl",
				"--ignore-gpu-blacklist",
				"--enable-webgl",
				"--force-high-performance-gpu",
				"--enable-accelerated-video-decode",
				"--enable-oop-rasterization",
			],
		});
		const page = await browser.newPage();
		await page.goto("chrome://gpu", { waitUntil: "networkidle0", timeout: 30000 });
		// chrome://gpu renders a long info page; grab the feature status
		// table and the GL_RENDERER line for a tight diagnostic.
		// chrome://gpu's selectors vary across Chrome versions; dump the
		// raw rendered text and let the human caller grep it.
		const info = await page.evaluate(() => {
			return { fullText: document.body.innerText };
		});
		await browser.close();
		res.json(info);
	} catch (err) {
		if (browser) await browser.close().catch(() => {});
		res.status(500).json({ error: err.message, name: err.name, stack: err.stack });
	}
});

app.post("/", (req, res) => handleRender(req, res, req.body));
app.get("/packages/rendley-sdk", (req, res) => {
	const filePath = path.join(__dirname, "../node_modules/@rendley/sdk/dist/index.js");
	res.sendFile(filePath);
});

// Ephemeral cleanup — Cloud Run scale-to-zero already evicts
// instances when they go idle, but while an instance is alive the
// rendered MP4s sit in `../videos/` and intermediate chunk files in
// `../temp/` forever. The worker fetches the MP4 immediately after
// the synchronous POST response, so anything still on disk after a
// few minutes is dead weight. Sweep every 60s and delete files /
// dirs older than 5 minutes.
const VIDEOS_DIR = path.join(__dirname, "../videos");
const TEMP_DIR = path.join(__dirname, "../temp");
const EPHEMERAL_TTL_MS = 5 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
function sweepEphemeral() {
	const fs = require("fs");
	const now = Date.now();
	for (const dir of [VIDEOS_DIR, TEMP_DIR]) {
		fs.readdir(dir, { withFileTypes: true }, (err, entries) => {
			if (err) return; // dir not created yet — skip silently
			for (const entry of entries) {
				const full = path.join(dir, entry.name);
				fs.stat(full, (statErr, stat) => {
					if (statErr) return;
					if (now - stat.mtimeMs < EPHEMERAL_TTL_MS) return;
					const opts = entry.isDirectory() ? { recursive: true, force: true } : undefined;
					fs.rm(full, opts ?? { force: true }, (rmErr) => {
						if (rmErr) console.warn("[sweep] rm failed", full, rmErr.message);
					});
				});
			}
		});
	}
}
setInterval(sweepEphemeral, SWEEP_INTERVAL_MS).unref();

// Comment/Remove this for HTTPS
app.listen(config.port, async () => {
	console.log(`Server is running on port ${config.port}`);

	// Eager pre-warm: launch Chrome + register the renderer route BEFORE
	// the first POST arrives. Subsequent renders then skip the ~10-30s
	// Chrome/cluster boot tax entirely (the dominant cost for short
	// clips). renderVideo() awaits the same clusterPromise so a request
	// arriving mid-init still works — it just blocks until cluster is up.
	try {
		await RenderController.initCluster(app);
		console.log("Render cluster ready.");
	} catch (err) {
		console.error("initCluster failed:", err);
		// Don't crash the server: /diag/* endpoints stay useful for triage,
		// and renderVideo() will surface the same error on first POST.
	}
});

/* Alternative for SSL Server
// SSL certificate and key
const sslOptions = {
	key: fs.readFileSync(path.join(__dirname, "../tmp_certificates/key.pem")), // You need to generate these certificates
	cert: fs.readFileSync(path.join(__dirname, "../tmp_certificates/cert.pem")), // You need to generate these certificates
};

// Start HTTPS server
https.createServer(sslOptions, app).listen(config.port, () => {
	console.log(`HTTPS server is running on port ${config.port}`);
});
*/

// Helper function to handle rendering logic
async function handleRender(req, res, data) {
	const startTime = performance.now();

	try {
		const filePath = await RenderController.renderVideo(data);
		const duration = (performance.now() - startTime) / 1000;

		res.send(RenderCompletedView({ filePath, duration }));
	} catch (error) {
		console.error("Error in handleRender:", error);
		res.status(500).send("Something went wrong");
	}
}
