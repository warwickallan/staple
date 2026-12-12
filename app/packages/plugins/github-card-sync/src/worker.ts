import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import { parseConfig, sync } from "./sync.js";

const configs = new Map<string, ReturnType<typeof parseConfig>>();

const plugin = definePlugin({
  multiCompanyConfig: true,
  async setup(ctx) {
    ctx.jobs.register("sync", async job => {
      const minute = Math.floor(Date.parse(job.scheduledAt) / 60_000);
      for (const config of configs.values()) {
        if (job.trigger === "schedule" && minute % config.interval !== 0) continue;
        await sync(ctx, config);
      }
    });
  },
  async onConfigChanged(raw, context) {
    if (!context?.companyId) throw new Error("Company-scoped config is required");
    if (Object.keys(raw).length === 0) { configs.delete(context.companyId); return; }
    const config = parseConfig(raw);
    if (config.company !== context.companyId) throw new Error("Configured company must match settings company");
    configs.set(context.companyId, config);
  },
  async onValidateConfig(raw) {
    try { parseConfig(raw); return { ok: true }; }
    catch (error) { return { ok: false, errors: [(error as Error).message] }; }
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
