"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { waitFor } = require("./helpers/harness.js");

test("the mock desk uses the ports of config/global.json", async (t) =>
{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webmixer-test-"));
	fs.mkdirSync(path.join(dir, "config"));
	fs.writeFileSync(path.join(dir, "config", "global.json"), JSON.stringify({ desk: { port: 0 }, osc: { port: 8123 } }));
	const desk = spawn(process.execPath, [path.join(__dirname, "..", "tools", "mock-desk.js"), "--host", "127.0.0.1"], { cwd: dir });
	const exited = new Promise((resolve) => desk.on("exit", resolve));
	t.after(async () =>
	{
		desk.kill();
		await exited;
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	let output = "";
	desk.stdout.on("data", (data) => { output += data; });
	await waitFor(() => output.includes("Replies go to"), "the mock desk to start");
	assert.match(output, /listening on 127\.0\.0\.1:0\n/); //port 0 = any free port
	assert.match(output, /OSC port 8123/);
});
