"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startDesk, startMixer, connect, levelAddress } = require("./helpers/harness.js");

const ORIGINAL = "2be020e";
const ROOT = path.join(__dirname, "..");

/** unpack the original, null when its commit isn't available (shallow clone, download without git) */
function unpackOriginal(t)
{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webmixer-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
	try
	{
		const archive = execFileSync("git", ["archive", ORIGINAL, "index.js", "lib", "web"], { cwd: ROOT, maxBuffer: 1e8, stdio: ["ignore", "pipe", "ignore"] });
		execFileSync("tar", ["-xf", "-"], { cwd: dir, input: archive });
		return dir;
	}
	catch(err)
	{
		return null;
	}
}

test("the original reads the files written by this version, and the other way round", async (t) =>
{
	const source = unpackOriginal(t);
	if(!source)
	{
		return t.skip("the original version is not available");
	}
	const desk = await startDesk(t);
	const files = ["global.json", "state.json", "presets.json"];
	const read = (mixer) => files.map((file) => mixer.readConfig(file));

	//write all files with this version, through the admin area
	const current = await startMixer(t, desk, { state: null, mixes: { mixes: { 1: { maxLevel: 0 } } } });
	const list = (name, values) => values.map((value) => [name + "[]", value]);
	const saved = await fetch(current.url + "/admin", { method: "POST", body: new URLSearchParams([
		["server_port", current.httpPort], ["osc_port", current.oscPort], ["desk_ip", "127.0.0.1"], ["desk_port", desk.port],
		["externalName[]", "TouchOSC"], ["externalIP[]", "127.0.0.2"], ["externalReceive[]", 9001], ["externalBroadcast[]", true], ["externalLoopback[]", false],
		...list("auxEnabled", [true, false, true]), ...list("auxColour", ["#112233", "#445566", "#778899"]), ...list("auxIcon", ["", "", ""]),
		...list("channelEnabled", [true, false, true, true]), ...list("channelOrder", [2, 1, 3, 4]), ...list("sectionTitle", ["Drums", "", "", ""]), ...list("channelIcon", ["", "", "", ""])
	]) });
	assert.equal(saved.status, 200);
	assert.equal((await fetch(current.url + "/api/presets/save-current-state", {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Show" })
	})).status, 201);
	const written = read(current);
	await current.stop();

	//start the original with exactly these files
	const [config, state, presets] = written;
	const original = await startMixer(t, desk, { source, config, state, presets, mixes: { mixes: { 1: { maxLevel: 0 } } } });
	const client = await connect(t, original);
	assert.deepEqual(client.config.aux.map((aux) => [aux.enabled, aux.colour]), [[true, "#112233"], [false, "#445566"], [true, "#778899"]]);
	assert.deepEqual(client.config.channels.map((c) => [c.enabled, c.order, c.title]), [[true, 2, "Drums"], [false, 1, ""], [true, 3, ""], [true, 4, ""]]);
	assert.equal((await (await fetch(original.url + "/config")).json()).externalDevices[0].name, "TouchOSC");
	assert.equal((await fetch(`${original.url}/api/presets/${presets[0].uuid}/load`, { method: "POST" })).status, 200);
	assert.doesNotMatch(original.output, /Uncaught|ERROR/);
	const rewritten = read(original);
	await original.stop();

	//and back again
	const again = await startMixer(t, desk, { config: rewritten[0], state: rewritten[1], presets: rewritten[2] });
	assert.deepEqual((await connect(t, again)).config.aux.map((aux) => aux.channel), [1, 3]);
	assert.equal(await (await connect(t, again, { mix: 3 })).load(levelAddress(1, 3)), -12);
});
