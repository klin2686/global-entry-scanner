const LOCATIONS = [
	{ id: 5446, name: "San Francisco" },
	{ id: 16655, name: "San Jose" },
] as const;

interface Slot {
	locationId: number;
	startTimestamp: string;
}

interface SlotResponse {
	availableSlots: Slot[];
	lastPublishedDate: string;
}

interface NotifyOptions {
	title: string;
	message: string;
	tags: string;
	priority: string;
}

async function sendNotification(env: Env, opts: NotifyOptions): Promise<void> {
	const res = await fetch(`https://ntfy.sh/${env.NTFY_TOPIC}`, {
		method: "POST",
		body: opts.message,
		headers: {
			Title: opts.title,
			Tags: opts.tags,
			Priority: opts.priority,
		},
	});
	if (!res.ok) {
		console.error(`ntfy notification failed: ${res.status} ${res.statusText}`);
	}
}

async function notifyError(
	loc: { id: number; name: string },
	err: unknown,
	env: Env
): Promise<void> {
	const errMsg = err instanceof Error ? err.message : String(err);
	console.error(`[${loc.name}] error: ${errMsg}`);

	const existing = await env.SCANNER_STATE.get("errorCooldown");
	if (existing !== null) {
		// Still within cooldown window — suppress notification
		return;
	}

	const cooldownMinutes = parseInt(env.ERROR_COOLDOWN_MINUTES, 10) || 30;
	await sendNotification(env, {
		title: `Scanner error — ${loc.name}`,
		message: errMsg,
		tags: "warning",
		priority: "high",
	});
	await env.SCANNER_STATE.put("errorCooldown", new Date().toISOString(), {
		expirationTtl: cooldownMinutes * 60,
	});
}

async function checkLocation(
	loc: { id: number; name: string },
	env: Env
): Promise<void> {
	const url = `https://ttp.cbp.dhs.gov/schedulerapi/slot-availability?locationId=${loc.id}`;
	const res = await fetch(url, {
		headers: {
			"User-Agent": "Mozilla/5.0 (compatible; GlobalEntryScanner/1.0; personal-use)",
			Accept: "application/json",
		},
	});

	if (!res.ok) {
		throw new Error(`HTTP ${res.status} ${res.statusText}`);
	}

	const data = (await res.json()) as SlotResponse;
	const slots = data.availableSlots ?? [];

	// Earliest date: lexicographic min on YYYY-MM-DD is correct (fixed format, time ignored)
	let earliestDate: string | null = null;
	for (const slot of slots) {
		const date = slot.startTimestamp.slice(0, 10); // "2026-08-19T19:10" → "2026-08-19"
		if (earliestDate === null || date < earliestDate) {
			earliestDate = date;
		}
	}

	const kvKey = `lastNotified:${loc.id}`;
	const lastNotified = await env.SCANNER_STATE.get(kvKey);

	if (earliestDate !== null && earliestDate <= env.CURRENT_APPT_DATE) {
		if (lastNotified !== earliestDate) {
			// New or changed qualifying date — notify and record it
			await sendNotification(env, {
				title: `Earlier Global Entry slot — ${loc.name}`,
				message: `${earliestDate} (your appt: ${env.CURRENT_APPT_DATE})`,
				tags: "calendar",
				priority: "urgent",
			});
			await env.SCANNER_STATE.put(kvKey, earliestDate);
		}
		// else: same qualifying date already notified — do nothing
	} else {
		if (lastNotified !== null) {
			// Was qualifying before, no longer is — clear so a future reopen re-notifies
			await env.SCANNER_STATE.delete(kvKey);
		}
		// else: nothing to do (no qualifying slot, no prior notification)
	}
}

function requireToken(request: Request, env: Env): Response | null {
	const token = new URL(request.url).searchParams.get("token");
	if (!token || token !== env.CONTROL_TOKEN) {
		return new Response("Unauthorized\n", { status: 401 });
	}
	return null;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/sleep") {
			const authError = requireToken(request, env);
			if (authError) return authError;

			const defaultHours = parseInt(env.SLEEP_HOURS, 10) || 10;
			const rawHours = parseFloat(url.searchParams.get("hours") ?? "");
			// Clamp: at least 1 minute (KV min TTL), at most 24 hours
			const hours = Number.isFinite(rawHours)
				? Math.min(Math.max(rawHours, 1 / 60), 24)
				: defaultHours;
			const expirationTtl = Math.round(hours * 3600);
			const wakeTime = new Date(Date.now() + expirationTtl * 1000).toISOString();

			await env.SCANNER_STATE.put("paused", wakeTime, { expirationTtl });
			return new Response(`Sleeping until ${wakeTime} (${hours.toFixed(1)}h)\n`);
		}

		if (url.pathname === "/wake") {
			const authError = requireToken(request, env);
			if (authError) return authError;

			await env.SCANNER_STATE.delete("paused");
			return new Response("Awake — scanning resumed\n");
		}

		if (url.pathname === "/status") {
			const authError = requireToken(request, env);
			if (authError) return authError;

			const wakeTime = await env.SCANNER_STATE.get("paused");
			if (wakeTime) {
				return new Response(`Paused — auto-resumes at ${wakeTime}\n`);
			}
			return new Response("Active — scanning every minute\n");
		}

		return new Response(
			"Global Entry scanner — cron-driven. Control: /sleep /wake /status (token required)\n"
		);
	},

	async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
		// Skip everything while sleep mode is active (1 KV read, then early out)
		const paused = await env.SCANNER_STATE.get("paused");
		if (paused) return;

		const results = await Promise.allSettled(
			LOCATIONS.map((loc) => checkLocation(loc, env))
		);

		for (let i = 0; i < results.length; i++) {
			const result = results[i];
			if (result.status === "rejected") {
				await notifyError(LOCATIONS[i], result.reason, env);
			}
		}
	},
} satisfies ExportedHandler<Env>;
