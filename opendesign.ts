/**
 * OpenDesign provider with a rotating API-key pool.
 *
 * Credentials live in omp's credential pool as separate `api_key` rows. When
 * one key runs out of credit (usage/balance limit), the normal rotation path
 * blocks it and resolves the next key, so a session does not stop on a single
 * exhausted key.
 *
 * Routing and the live roster stay in `models.yml`:
 *   providers.opendesign   baseUrl + `openai-responses` + `discovery:
 *                          openai-models-list`, with NO `apiKey` — a configured
 *                          `apiKey` outranks the credential store and disables
 *                          rotation.
 * This extension adds what models.yml cannot express:
 *   - an `oauth` login flow that stores each pasted key as its own `api_key`
 *     row (the waiver that lets the provider exist without a config `apiKey`);
 *   - static models for the two primary ids, which keep them resolvable before
 *     any credential exists (first boot with env-seeded keys) and pin their
 *     reviewed limits over the endpoint-advertised row;
 *   - `/opendesign` key management (list, add, remove, seed);
 *   - session-start seeding from OPENDESIGN_API_KEY / OPENDESIGN_API_KEYS
 *     (comma or whitespace separated) / OPENDESIGN_API_KEY_1..9.
 *
 * Keys:
 *   /login opendesign      add one key (masked prompt)
 *   /opendesign add [key]  add a key (prompt when omitted)
 *   /opendesign remove     delete one stored key
 *   /opendesign            list stored keys
 *   /opendesign seed       import keys from env now
 */
import type { ExtensionAPI, ExtensionContext, ProviderConfig, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";

const PROVIDER = "opendesign";
const BASE_URL = "https://amr-link.open-design.ai/v1";

const MODELS: ProviderModelConfig[] = [
	{
		id: "deepseek-v4.1-flash-eco-1214",
		name: "deepseek-v4.1-flash-eco-1214",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 393_216,
	},
	{
		id: "deepseek-v4.1-flash-1214",
		name: "deepseek-v4.1-flash-1214",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 393_216,
	},
];

function envKeys(): string[] {
	const out: string[] = [];
	const add = (value: string | undefined) => {
		for (const part of (value ?? "").split(/[\s,]+/)) {
			const key = part.trim();
			if (key && !out.includes(key)) out.push(key);
		}
	};
	add(process.env.OPENDESIGN_API_KEY);
	add(process.env.OPENDESIGN_API_KEYS);
	for (let i = 1; i <= 9; i++) add(process.env[`OPENDESIGN_API_KEY_${i}`]);
	return out;
}

function maskKey(key: string): string {
	if (key.length <= 12) return `${key.slice(0, 3)}…${key.slice(-2)}`;
	return `${key.slice(0, 7)}…${key.slice(-4)}`;
}

function storedKeys(ctx: ExtensionContext): Array<{ id: number; key: string }> {
	return ctx.modelRegistry.authStorage.credentials
		.list(PROVIDER)
		.flatMap(row => (row.credential.type === "api_key" ? [{ id: row.id, key: row.credential.key }] : []));
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(message, type);
}

async function addKey(ctx: ExtensionContext, raw: string): Promise<boolean> {
	const key = raw.trim();
	if (!key) return false;
	// `source: "login"` matches what `/login` stores: the credential sits in the
	// login tier, so a stray provider env var can never shadow the pool.
	await ctx.modelRegistry.authStorage.credentials.upsert(PROVIDER, { type: "api_key", key, source: "login" });
	return true;
}

/**
 * Re-run online discovery after keys change, so models only the live roster
 * knows appear in this session (the startup pass ran before the keys existed).
 * The registry records discovery failures; the static models above still serve.
 */
async function refreshModels(ctx: ExtensionContext): Promise<void> {
	try {
		await ctx.modelRegistry.refreshProvider(PROVIDER, "online");
	} catch {
		// Discovery failure is recorded by the registry; the static models stay available.
	}
}

/** Upsert every key named in the env; returns how many were new. */
async function seedFromEnv(ctx: ExtensionContext): Promise<number> {
	const keys = envKeys();
	if (keys.length === 0) return 0;
	const existing = new Set(storedKeys(ctx).map(row => row.key));
	let added = 0;
	for (const key of keys) {
		if (existing.has(key)) continue;
		await addKey(ctx, key);
		added++;
	}
	return added;
}

export default function opendesign(pi: ExtensionAPI) {
	const config: ProviderConfig = {
		baseUrl: BASE_URL,
		api: "openai-responses",
		models: MODELS,
		// `oauth` is the validation waiver that lets the provider declare models
		// without a config `apiKey` (which would outrank and disable the key pool).
		// Its login flow only asks for a key and stores it as an `api_key` row.
		oauth: {
			name: "OpenDesign API key",
			async login(callbacks) {
				const raw = await callbacks.onPrompt({ message: "OpenDesign API key", secret: true });
				const key = raw.trim();
				if (!key) throw new Error("No API key entered.");
				return key;
			},
		},
	};
	pi.registerProvider(PROVIDER, config);

	pi.on("session_start", async (_event, ctx) => {
		// Subagent sessions share the main session's credential store; seeding there
		// would only repeat the same check (and any broker write) per subagent.
		if (ctx.agent.kind === "sub") return;
		try {
			const added = await seedFromEnv(ctx);
			if (added > 0) {
				await refreshModels(ctx);
				notify(ctx, `OpenDesign: imported ${added} key(s) from env.`);
			}
		} catch (error) {
			notify(ctx, `OpenDesign: env key import failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	});

	pi.registerCommand("opendesign", {
		description: "List, add, remove, or seed OpenDesign API keys",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const sub = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
			try {
				if (sub === "add") {
					const inline = trimmed.slice("add".length).trim();
					const key = inline || (await ctx.ui.input("OpenDesign API key", "sk-amr-…")) || "";
					const wasEmpty = storedKeys(ctx).length === 0;
					if (!(await addKey(ctx, key))) {
						notify(ctx, "No key entered.", "warning");
						return;
					}
					if (wasEmpty) await refreshModels(ctx);
					notify(ctx, `OpenDesign: stored ${maskKey(key.trim())} (${storedKeys(ctx).length} keys).`);
					return;
				}
				if (sub === "seed") {
					const added = await seedFromEnv(ctx);
					if (added > 0) await refreshModels(ctx);
					notify(
						ctx,
						added > 0 ? `OpenDesign: imported ${added} key(s) from env.` : "OpenDesign: no new keys in OPENDESIGN_API_* env.",
						added > 0 ? "info" : "warning",
					);
					return;
				}
				const rows = storedKeys(ctx);
				if (sub === "remove") {
					if (rows.length === 0) {
						notify(ctx, "OpenDesign: no keys stored.", "warning");
						return;
					}
					const labels = rows.map((row, i) => `${i + 1}. ${maskKey(row.key)}`);
					const picked = await ctx.ui.select("Remove OpenDesign key", labels);
					if (!picked) return;
					const index = Number(picked.split(".")[0]) - 1;
					const target = rows[index];
					if (!target) return;
					await ctx.modelRegistry.authStorage.credentials.removeById(PROVIDER, target.id);
					notify(ctx, `OpenDesign: removed ${maskKey(target.key)}.`);
					return;
				}
				if (sub !== "" && sub !== "list" && sub !== "ls") {
					notify(ctx, "Usage: /opendesign [list | add [key] | remove | seed]", "warning");
					return;
				}
				if (rows.length === 0) {
					notify(ctx, "OpenDesign: no keys. Add one with /login opendesign or /opendesign add.", "warning");
					return;
				}
				const now = Date.now();
				const blocks = ctx.modelRegistry.authStorage.blocks.list(rows.map(row => row.id));
				const lines = rows.map((row, i) => {
					const until = blocks
						.filter(block => block.credentialId === row.id && block.blockedUntilMs > now)
						.reduce((max, block) => Math.max(max, block.blockedUntilMs), 0);
					const state = until > 0 ? ` (blocked until ${new Date(until).toLocaleTimeString()})` : "";
					return `${i + 1}. ${maskKey(row.key)}${state}`;
				});
				notify(ctx, `OpenDesign keys (${rows.length}):\n${lines.join("\n")}`);
			} catch (error) {
				notify(ctx, `OpenDesign: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
