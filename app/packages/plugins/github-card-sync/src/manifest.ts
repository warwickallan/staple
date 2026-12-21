import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const manifest: PaperclipPluginManifestV1 = {
  id: "staple.github-card-sync",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "GitHub Card Sync",
  description: "Reconcile labelled GitHub issues with Paperclip cards and finish cards whose issue has closed.",
  author: "Staple",
  categories: ["automation", "connector"],
  capabilities: ["issues.read", "issue.subtree.read", "issues.create", "issues.update", "http.outbound", "jobs.schedule", "secrets.read-ref"],
  entrypoints: { worker: "./dist/worker.js" },
  instanceConfigSchema: {
    type: "object",
    properties: {
      repo: { type: "string", title: "GitHub repository (owner/name)" },
      label: { type: "string", title: "Issue label" },
      company: { type: "string", title: "Paperclip company ID" },
      interval: { type: "integer", title: "Sync interval (minutes)", default: 15, minimum: 1, maximum: 1440 },
      dryRun: { type: "boolean", title: "Dry run", default: true },
      githubTokenRef: { type: "string", format: "secret-ref", title: "GitHub token (optional)" },
      project: { type: "string", title: "Board project for new cards (optional)" },
      // GH-296: more repositories for the same company, each with its own label, project and token.
      repos: {
        type: "array",
        title: "More repositories (optional)",
        items: {
          type: "object",
          properties: {
            repo: { type: "string", title: "GitHub repository (owner/name)" },
            label: { type: "string", title: "Issue label" },
            project: { type: "string", title: "Board project for new cards (optional)" },
            githubTokenRef: { type: "string", format: "secret-ref", title: "GitHub token (needed for a private repository)" },
          },
          required: ["repo", "label"],
        },
      },
    },
    required: ["repo", "label", "company"],
  },
  jobs: [{ jobKey: "sync", displayName: "Sync GitHub cards", schedule: "* * * * *" }],
};

export default manifest;
