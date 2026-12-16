// On configChanged, asks the host to update an issue and returns the host's error as the health details.
const readline = require("node:readline");
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let waiting = null;
let error = null;

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ id: message.id, result: { ok: true, supportedMethods: ["configChanged", "health"] } });
  else if (message.method === "configChanged") {
    waiting = message.id;
    send({ id: 9001, method: "issues.update", paperclipInvocationId: message.paperclipInvocation?.id, params: { issueId: "issue-1", companyId: "company-1", patch: {}, onlyIfIdle: true } });
  } else if (message.id === 9001 && !message.method) {
    error = message.error ?? null;
    send({ id: waiting, result: {} });
  } else if (message.method === "health") send({ id: message.id, result: { status: "ok", details: { error } } });
  else if (message.method === "shutdown") { send({ id: message.id, result: {} }); process.exit(0); }
});
