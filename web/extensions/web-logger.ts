/**
 * web-logger extension for the Pi web frontend.
 *
 * Captures Pi's internal execution details that the RPC event stream does NOT
 * expose, and forwards them to the web backend over HTTP. Together with the
 * RPC AgentSessionEvent stream, this gives the web log panel a complete picture
 * of how Pi's harness runs each turn:
 *
 *   - before_agent_start  -> fully assembled system prompt + user prompt
 *   - context             -> AgentMessage[] right before conversion to LLM format
 *   - before_provider_request -> the exact payload sent to the LLM provider
 *   - after_provider_response -> HTTP status + response headers
 *
 * The web backend port is read from the PI_WEB_PORT env var (set by server.mjs
 * when spawning the RPC child process). If unset, the extension is a no-op so
 * normal `pi` sessions are unaffected.
 *
 * Loaded via `pi --mode rpc --extension <path-to-this-file>` so it never
 * touches the target project's `.pi/extensions` directory.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const port = process.env.PI_WEB_PORT;
const baseUrl = port ? `http://127.0.0.1:${port}` : null;

/** Monotonic sequence number so the frontend can order events reliably. */
let seq = 0;

async function post(kind: string, data: unknown): Promise<void> {
	if (!baseUrl) return;
	try {
		await fetch(`${baseUrl}/api/extension-event`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ kind, seq: ++seq, ts: Date.now(), data }),
		});
	} catch {
		// Backend may be mid-restart (e.g. during a cwd switch). Swallow.
	}
}

export default function (pi: ExtensionAPI) {
	// Keep the extension active for the whole session even though we don't
	// currently use ctx beyond diagnostics.
	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		await post("session_start", { cwd: ctx.cwd });
	});

	// The fully assembled system prompt + user prompt, before the agent loop
	// starts. This is the single best place to see what Pi actually sends as
	// "who you are" to the model.
	pi.on("before_agent_start", async (event) => {
		await post("before_agent_start", {
			prompt: event.prompt,
			images: event.images,
			systemPrompt: event.systemPrompt,
		});
	});

	// The AgentMessage[] history right before it is converted into the
	// provider-specific LLM message format. Useful to see Pi's internal
	// transcript (user / assistant / toolResult / branchSummary ...).
	pi.on("context", async (event) => {
		await post("context", {
			messageCount: event.messages.length,
			messages: event.messages,
		});
	});

	// The exact request body sent to the LLM provider (OpenAI/Anthropic/...
	// shaped). This is the "complete prompt" the model sees on the wire.
	pi.on("before_provider_request", async (event) => {
		await post("before_provider_request", {
			payload: event.payload,
		});
	});

	// Raw HTTP response metadata (status + headers), before the stream is
	// consumed. Helps spot rate limits / auth issues / retries.
	pi.on("after_provider_response", async (event) => {
		await post("after_provider_response", {
			status: event.status,
			headers: event.headers,
		});
	});
}
