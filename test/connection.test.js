"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { waitFor, startDesk, startMixer, connect, levelAddress } = require("./helpers/harness.js");

test("a new session closes browsers, reads everything again and changes nothing on the desk", async (t) =>
{
	const desk = await startDesk(t, { channels: 4, auxes: 3 });
	const mixer = await startMixer(t, desk);
	const before = await connect(t, mixer);
	before.send(levelAddress(1, 1) + "/?");
	await before.waitForMessage(levelAddress(1, 1));

	desk.command("session 6 2");
	await waitFor(() => before.closed, "the old connection to close");
	await mixer.ready(2);

	const { config } = await connect(t, mixer);
	assert.deepEqual(config.channels.map((c) => c.label), ["Kick S2", "Snare Top S2", "Snare Btm S2", "Hi Hat S2", "Rack Tom S2", "Floor Tom S2"]);
	assert.deepEqual(config.aux.map((a) => a.label), ["Drums IEM S2", "Bass IEM S2"]);
	assert.deepEqual(desk.changes, []);
});

test("webmixer keeps asking until the desk answers", async (t) =>
{
	const desk = await startDesk(t);
	desk.command("offline");
	await waitFor(() => desk.output.includes("[desk] offline"), "the desk to go offline");
	const mixer = await startMixer(t, desk, { waitUntilReady: false });
	await waitFor(() => mixer.output.includes("Loading values"), "webmixer to start");
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.doesNotMatch(mixer.output, /ready to use/);

	desk.command("online");
	await mixer.ready();
	assert.equal((await connect(t, mixer)).config.channels.length, 4);
});

test("webmixer still works after the desk was offline for a while", async (t) =>
{
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk);
	const client = await connect(t, mixer);

	desk.command("offline 0.3");
	await waitFor(() => desk.output.includes("[desk] online"), "the desk to come back");
	desk.command(`set ${levelAddress(1, 1)} -9`);
	await client.waitForMessage(levelAddress(1, 1), [-9]);
	assert.deepEqual(desk.changes, []);
});
