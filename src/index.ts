export default {
	async fetch(): Promise<Response> {
		return new Response('Global Entry scanner — trigger via cron or curl /__scheduled?cron=*+*+*+*+*');
	},

	async scheduled(_event: ScheduledEvent, _env: Env, _ctx: ExecutionContext): Promise<void> {
		// TODO: implement
	},
} satisfies ExportedHandler<Env>;
