/**
 * Pi Web Frontend - backend server.
 *
 * A single-file Node.js server that bridges a browser UI to a Pi agent running
 * in RPC mode (from source, via tsx). No external dependencies.
 *
 * Architecture:
 *
 *   Browser (index.html + app.js)
 *     │  SSE GET /sse/events            (server -> browser: events + payloads)
 *     │  POST /api/prompt, /api/new-session, /api/cwd, /api/abort, ...
 *     ▼
 *   server.mjs (this file)
 *     │  JSONL over stdio               (server -> pi: RpcCommand)
 *     │                                 (pi -> server: RpcResponse | AgentSessionEvent)
 *     │  spawn: tsx packages/coding-agent/src/cli.ts --mode rpc --extension web-logger.ts
 *     ▼
 *   Pi RPC child process
 *     └─ web-logger extension -> POST /api/extension-event  (LLM payloads back to us)
 *
 * The web-logger extension captures the pieces the RPC event stream does not
 * expose (system prompt, pre-conversion messages, the raw provider payload).
 * Those are forwarded to the browser over the same SSE stream so the log panel
 * shows the full harness execution logic.
 *
 * Usage:
 *   node web/server.mjs --port 8765 --pi-root /path/to/pi
 *   (or just: ./pi-web.sh)
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, statSync, existsSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------
function parseArgs(argv) {
	const args = { port: 8765, piRoot: "", cwd: "" };
	for (let i = 2; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--port" || a === "-p") args.port = Number(argv[++i]);
		else if (a === "--pi-root") args.piRoot = argv[++i];
		else if (a === "--cwd") args.cwd = argv[++i];
	}
	if (!args.piRoot) args.piRoot = resolve(__dirname, "..");
	if (!args.cwd) args.cwd = args.piRoot;
	return args;
}

const opts = parseArgs(process.argv);
const WEB_DIR = __dirname;
const PUBLIC_DIR = join(WEB_DIR, "public");
const EXTENSION_PATH = join(WEB_DIR, "extensions", "web-logger.ts");
const TSX_BIN = join(opts.piRoot, "node_modules", ".bin", "tsx");
const CLI_SRC = join(opts.piRoot, "packages", "coding-agent", "src", "cli.ts");
const TSCONFIG = join(opts.piRoot, "tsconfig.json");

// ---------------------------------------------------------------------------
// SSE event fan-out
// ---------------------------------------------------------------------------
/** @type {Set<import("node:http").ServerResponse>} */
const sseClients = new Set();

function broadcast(event) {
	const line = `data: ${JSON.stringify(event)}\n\n`;
	for (const res of sseClients) {
		try {
			res.write(line);
		} catch {
			sseClients.delete(res);
		}
	}
}

// ---------------------------------------------------------------------------
// Minimal JSONL RPC client for a Pi child process
// ---------------------------------------------------------------------------
class PiRpc {
	constructor() {
		this.child = null;
		this.cwd = "";
		this.pending = new Map();
		this.reqId = 0;
		this.eventListeners = [];
		this.starting = null;
		this.stderr = "";
	}

	onEvent(fn) {
		this.eventListeners.push(fn);
	}

	get running() {
		return this.child !== null && this.child.exitCode === null;
	}

	async start(cwd) {
		if (this.child) await this.stop();
		this.cwd = cwd;
		this.stderr = "";
		const args = [
			"--tsconfig", TSCONFIG,
			CLI_SRC,
			"--mode", "rpc",
			"--extension", EXTENSION_PATH,
		];
		const env = {
			...process.env,
			PI_WEB_PORT: String(opts.port),
		};
		this.starting = new Promise((resolveStart, rejectStart) => {
			const child = spawn(TSX_BIN, args, {
				cwd,
				env,
				stdio: ["pipe", "pipe", "pipe"],
			});
			this.child = child;

			let buf = "";
			const onLine = (line) => {
				if (line.trim() === "") return;
				let msg;
				try {
					msg = JSON.parse(line);
				} catch {
					// Non-JSON stdout line (should not happen in rpc mode). Ignore.
					return;
				}
				this.handleMessage(msg, resolveStart);
			};

			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk) => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\n")) !== -1) {
					const line = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					onLine(line);
				}
			});

			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (chunk) => {
				this.stderr += chunk;
				process.stderr.write(chunk);
			});

			child.once("exit", (code, signal) => {
				if (this.child === child) {
					this.child = null;
					const err = new Error(`Pi process exited (code=${code} signal=${signal})${this.stderr ? `\n${this.stderr}` : ""}`);
					this.rejectAll(err);
					if (this.starting) rejectStart(err);
					this.starting = null;
					broadcast({ channel: "process", data: { running: false, exited: true, code, signal } });
				}
			});

			child.once("error", (err) => {
				if (this.child === child) {
					this.child = null;
					this.rejectAll(err);
					if (this.starting) rejectStart(err);
					this.starting = null;
				}
			});
		});

		await this.starting;
		this.starting = null;
		broadcast({ channel: "process", data: { running: true, cwd } });
	}

	handleMessage(msg, resolveStart) {
		// First message of any kind signals the process is alive.
		if (this.starting) {
			const r = this.starting;
			this.starting = null;
			r();
		}
		if (msg.type === "response" && msg.id && this.pending.has(msg.id)) {
			const { resolve, reject } = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			resolve(msg);
			return;
		}
		// Everything else is an AgentSessionEvent (or extension UI request).
		for (const fn of this.eventListeners) fn(msg);
		broadcast({ channel: "agent-event", data: msg });
	}

	rejectAll(err) {
		for (const { reject } of this.pending.values()) reject(err);
		this.pending.clear();
	}

	async send(command) {
		if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
			throw new Error("Pi process is not running");
		}
		const id = `req_${++this.reqId}`;
		const full = { ...command, id };
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Timeout waiting for response to ${command.type}`));
			}, 30000);
			this.pending.set(id, {
				resolve: (resp) => { clearTimeout(timer); resolve(resp); },
				reject: (err) => { clearTimeout(timer); reject(err); },
			});
			try {
				this.child.stdin.write(JSON.stringify(full) + "\n");
			} catch (e) {
				this.pending.delete(id);
				reject(e instanceof Error ? e : new Error(String(e)));
			}
		});
	}

	async sendCommand(command) {
		const resp = await this.send(command);
		if (!resp.success) {
			throw new Error(resp.error || `Command ${command.type} failed`);
		}
		return resp.data;
	}

	async stop() {
		const child = this.child;
		if (!child) return;
		this.child = null;
		this.rejectAll(new Error("Process stopped"));
		try { child.stdin && child.stdin.end(); } catch {}
		try { child.kill("SIGTERM"); } catch {}
		await new Promise((r) => {
			const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} r(); }, 1500);
			child.once("exit", () => { clearTimeout(t); r(); });
		});
	}
}

const rpc = new PiRpc();

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
};

function sendJson(res, status, obj) {
	const body = JSON.stringify(obj);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(body);
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			if (!raw) return resolve({});
			try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
		});
		req.on("error", reject);
	});
}

function serveStatic(res, path) {
	try {
		const data = readFileSync(path);
		res.writeHead(200, { "content-type": MIME[extname(path)] || "application/octet-stream" });
		res.end(data);
		return true;
	} catch {
		return false;
	}
}

function isSafeCwd(cwd) {
	try {
		const p = normalize(resolve(cwd));
		const st = statSync(p);
		if (!st.isDirectory()) return { ok: false, error: "Not a directory" };
		return { ok: true, path: p };
	} catch (e) {
		return { ok: false, error: e.code === "ENOENT" ? "Directory does not exist" : String(e.message || e) };
	}
}

const server = createServer(async (req, res) => {
	const url = new URL(req.url, `http://${req.headers.host}`);
	const pathname = url.pathname;

	// CORS (the dev browser may run on a different origin)
	res.setHeader("access-control-allow-origin", "*");
	res.setHeader("access-control-allow-headers", "content-type");
	res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
	if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

	// ---- SSE event stream ----
	if (pathname === "/sse/events" && req.method === "GET") {
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		res.write(": connected\n\n");
		sseClients.add(res);
		req.on("close", () => sseClients.delete(res));
		// Send current process state immediately so a fresh page load knows it.
		broadcast({ channel: "process", data: { running: rpc.running, cwd: rpc.cwd } });
		return;
	}

	// ---- static files ----
	if (req.method === "GET") {
		if (pathname === "/" || pathname === "/index.html") {
			if (serveStatic(res, join(PUBLIC_DIR, "index.html"))) return;
		}
		const safePath = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
		const full = join(PUBLIC_DIR, safePath);
		if (existsSync(full) && statSync(full).isFile()) {
			if (serveStatic(res, full)) return;
		}
	}

	// ---- API ----
	if (req.method === "POST" && pathname.startsWith("/api/")) {
		try {
			const body = await readBody(req);

			if (pathname === "/api/extension-event") {
				// Forwarded by the web-logger extension (LLM payloads etc.).
				broadcast({ channel: "extension-event", data: body });
				return sendJson(res, 200, { ok: true });
			}

			if (pathname === "/api/state") {
				let state = null;
				if (rpc.running) {
					try { state = await rpc.sendCommand({ type: "get_state" }); } catch (e) { state = { error: String(e.message || e) }; }
				}
				return sendJson(res, 200, { running: rpc.running, cwd: rpc.cwd, state });
			}

			if (pathname === "/api/messages") {
				if (!rpc.running) return sendJson(res, 400, { error: "Pi process is not running" });
				const data = await rpc.sendCommand({ type: "get_messages" });
				return sendJson(res, 200, data);
			}

			if (pathname === "/api/prompt") {
				if (!rpc.running) return sendJson(res, 400, { error: "Pi process is not running" });
				const message = body.message;
				if (typeof message !== "string" || !message.trim()) return sendJson(res, 400, { error: "message required" });
				// prompt response returns after preflight; actual content streams as events.
				const resp = await rpc.send({ type: "prompt", message });
				return sendJson(res, resp.success ? 200 : 400, resp.success ? { ok: true } : { error: resp.error });
			}

			if (pathname === "/api/abort") {
				if (!rpc.running) return sendJson(res, 400, { error: "Pi process is not running" });
				await rpc.sendCommand({ type: "abort" });
				return sendJson(res, 200, { ok: true });
			}

			if (pathname === "/api/new-session") {
				if (!rpc.running) return sendJson(res, 400, { error: "Pi process is not running" });
				const data = await rpc.sendCommand({ type: "new_session", parentSession: body.parentSession });
				return sendJson(res, 200, data);
			}

			if (pathname === "/api/cwd") {
				const check = isSafeCwd(body.cwd);
				if (!check.ok) return sendJson(res, 400, { error: check.error });
				await rpc.start(check.path);
				return sendJson(res, 200, { ok: true, cwd: check.path });
			}

			if (pathname === "/api/models") {
				if (!rpc.running) return sendJson(res, 400, { error: "Pi process is not running" });
				const data = await rpc.sendCommand({ type: "get_available_models" });
				return sendJson(res, 200, data);
			}

			if (pathname === "/api/set-model") {
				if (!rpc.running) return sendJson(res, 400, { error: "Pi process is not running" });
				const data = await rpc.sendCommand({ type: "set_model", provider: body.provider, modelId: body.modelId });
				return sendJson(res, 200, data);
			}

			return sendJson(res, 404, { error: `Unknown API: ${pathname}` });
		} catch (e) {
			return sendJson(res, 500, { error: String(e.message || e) });
		}
	}

	sendJson(res, 404, { error: "Not found" });
});

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function main() {
	if (!existsSync(TSX_BIN)) {
		console.error(`tsx not found at ${TSX_BIN}. Run "npm install --ignore-scripts" in the pi repo first.`);
		process.exit(1);
	}
	if (!existsSync(CLI_SRC)) {
		console.error(`Pi CLI source not found at ${CLI_SRC}.`);
		process.exit(1);
	}

	server.listen(opts.port, "127.0.0.1", () => {
		console.error(`\n  Pi Web Frontend`);
		console.error(`  → http://127.0.0.1:${opts.port}`);
		console.error(`  → Pi repo: ${opts.piRoot}`);
		console.error(`  → Initial cwd: ${opts.cwd}\n`);
	});

	// Start the agent with the initial cwd. Non-fatal if it fails; the UI lets
	// the user switch cwd to retry.
	try {
		await rpc.start(opts.cwd);
	} catch (e) {
		console.error(`Failed to start Pi agent: ${e.message || e}`);
		console.error(`The web UI is still running — switch cwd from the browser to retry.`);
	}

	// Graceful shutdown.
	const shutdown = async (sig) => {
		console.error(`\n${sig} received, shutting down...`);
		await rpc.stop();
		server.close();
		process.exit(0);
	};
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main();
