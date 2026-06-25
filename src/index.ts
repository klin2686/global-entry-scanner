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
	click?: string;
}

async function sendNotification(env: Env, opts: NotifyOptions): Promise<void> {
	const res = await fetch(`https://ntfy.sh/${env.NTFY_TOPIC}`, {
		method: "POST",
		body: opts.message,
		headers: {
			Title: opts.title,
			Tags: opts.tags,
			Priority: opts.priority,
			...(opts.click ? { Click: opts.click } : {}),
			...(env.NTFY_TOKEN ? { Authorization: `Bearer ${env.NTFY_TOKEN}` } : {}),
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
		// Still within cooldown window; suppress notification
		return;
	}

	const cooldownMinutes = parseInt(env.ERROR_COOLDOWN_MINUTES, 10) || 30;
	await sendNotification(env, {
		title: `Scanner error: ${loc.name}`,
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
	env: Env,
	currentApptDate: string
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

	if (earliestDate !== null && earliestDate <= currentApptDate) {
		if (lastNotified !== earliestDate) {
			// New or changed qualifying date; notify and record it
			await sendNotification(env, {
				title: `Global Entry Slot @ ${loc.name}`,
				message: `${earliestDate} (your appt: ${currentApptDate})`,
				tags: "calendar",
				priority: "urgent",
				click: "https://ttp.cbp.dhs.gov/",
			});
			await env.SCANNER_STATE.put(kvKey, earliestDate);
		}
		// Same qualifying date already notified; do nothing
	} else {
		if (lastNotified !== null) {
			// Was qualifying before, no longer is; clear so a future reopen re-notifies
			await env.SCANNER_STATE.delete(kvKey);
		}
		// Nothing to do (no qualifying slot, no prior notification)
	}
}

function configHtml(currentDate: string | null, token: string, saved: boolean): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Global Entry Scanner</title>
  <style>
    body{font-family:system-ui,sans-serif;max-width:380px;margin:2rem auto;padding:0 1rem}
    h2{margin-bottom:1.5rem}
    label{display:block;margin-bottom:.4rem;font-weight:500}
    input{width:100%;padding:.5rem;font-size:1rem;margin-bottom:1rem;box-sizing:border-box;border:1px solid #ccc;border-radius:4px}
    button{background:#0051a2;color:#fff;border:none;padding:.6rem 1.2rem;font-size:1rem;cursor:pointer;border-radius:4px}
    .ok{color:green;margin-top:.75rem}
    .warn{color:orange;margin-top:.75rem}
  </style>
</head>
<body>
  <h2>Global Entry Scanner</h2>
  <form method="post" action="/config?token=${token}">
    <label for="d">Your current appointment date</label>
    <input type="date" id="d" name="date" value="${currentDate ?? ""}" required>
    <button type="submit">Save</button>
  </form>
  ${saved ? '<p class="ok">Saved.</p>' : ''}
  ${!currentDate && !saved ? '<p class="warn">No date set; scanner skips until you save one.</p>' : ''}
</body>
</html>`;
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
			return new Response("Awake. Scanning resumed.\n");
		}

		if (url.pathname === "/status") {
			const authError = requireToken(request, env);
			if (authError) return authError;

			const wakeTime = await env.SCANNER_STATE.get("paused");
			if (wakeTime) {
				return new Response(`Paused: auto-resumes at ${wakeTime}.\n`);
			}
			return new Response("Active: scanning every minute.\n");
		}

		if (url.pathname === "/config") {
			const authError = requireToken(request, env);
			if (authError) return authError;

			const token = url.searchParams.get("token")!;

			if (request.method === "POST") {
				const formData = await request.formData();
				const date = (formData.get("date") as string | null)?.trim() ?? "";
				if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
					return new Response("Invalid date: expected YYYY-MM-DD.\n", { status: 400 });
				}
				await env.SCANNER_STATE.put("apptDate", date);
				// PRG redirect to avoid resubmission on refresh
				return new Response(null, {
					status: 303,
					headers: { Location: `/config?token=${token}&saved=1` },
				});
			}

			const currentDate = await env.SCANNER_STATE.get("apptDate");
			const saved = url.searchParams.get("saved") === "1";
			return new Response(configHtml(currentDate, token, saved), {
				headers: { "Content-Type": "text/html;charset=UTF-8" },
			});
		}

		return new Response(
			"Global Entry Scanner. Control: /sleep /wake /status /config (token required).\n"
		);
	},

	async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
		// Skip everything while sleep mode is active (1 KV read, then early out)
		const paused = await env.SCANNER_STATE.get("paused");
		if (paused) return;

		const currentApptDate = await env.SCANNER_STATE.get("apptDate");
		if (!currentApptDate) {
			console.log("No appointment date set. Visit /config to configure.");
			return;
		}

		const results = await Promise.allSettled(
			LOCATIONS.map((loc) => checkLocation(loc, env, currentApptDate))
		);

		for (let i = 0; i < results.length; i++) {
			const result = results[i];
			if (result.status === "rejected") {
				await notifyError(LOCATIONS[i], result.reason, env);
			}
		}
	},
} satisfies ExportedHandler<Env>;
