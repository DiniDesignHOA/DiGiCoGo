"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { waitFor, startDesk, startMixer, connect, levelAddress } = require("./helpers/harness.js");

//most of the time is spent waiting, so run these side by side
describe("connection to the desk", { concurrency: true }, () =>
{
	test("a new session closes browsers, reads everything again and changes nothing on the desk", async (t) =>
	{
		const desk = await startDesk(t, { channels: 4, auxes: 3 });
		const mixer = await startMixer(t, desk);
		const before = await connect(t, mixer, { mix: 1 });
		await before.load(levelAddress(1, 1));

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
		const client = await connect(t, mixer, { mix: 1 });
		await client.load(levelAddress(1, 1));

		desk.command("offline 0.3");
		await waitFor(() => desk.output.includes("[desk] online"), "the desk to come back");
		desk.command(`set ${levelAddress(1, 1)} -9`);
		await client.waitForMessage(levelAddress(1, 1), [-9]);
		assert.deepEqual(desk.changes, []);
	});

	test("browsers can connect again and again after several session changes", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk);
		for(let session = 2; session <= 4; session++)
		{
			desk.command("session");
			await mixer.ready(session);
			const client = await connect(t, mixer);
			assert.equal(client.config.channels[0].label, `Kick S${session}`);
		}
		assert.doesNotMatch(mixer.output, /handleUpgrade|Uncaught/);
		assert.deepEqual(desk.changes, []);
	});

	test("loading continues when the desk drops out in the middle of it", async (t) =>
	{
		const desk = await startDesk(t, { channels: 400 });
		const mixer = await startMixer(t, desk, { waitUntilReady: false });
		await waitFor(() => desk.received.length > 20, "loading to start");
		desk.command("offline 0.2");
		await waitFor(() => desk.output.includes("[desk] online"), "the desk to come back");
		assert.doesNotMatch(mixer.output, /ready to use/, "the desk must drop out before loading is done");
		await mixer.ready();
	});

	test("a silent desk disconnects the browsers, then everything is read again", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk);
		const client = await connect(t, mixer);

		desk.command("offline");
		await waitFor(() => client.closed, "the browser to be disconnected", 12000);
		assert.match(mixer.output, /not responding/);

		desk.command("online");
		await mixer.ready(2);
		await connect(t, mixer);
		assert.deepEqual(desk.changes, []);
	});

	test("a desk where nobody touches anything stays connected", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk);
		const client = await connect(t, mixer);
		await new Promise((resolve) => setTimeout(resolve, 10000));
		assert.equal(client.closed, false);
		assert.deepEqual(desk.changes, []);
	});

	test("the desk may be entered as a host name", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { config: { desk: { ip: "localhost", port: desk.port } } });
		assert.equal((await connect(t, mixer)).config.channels.length, 4);
	});

	test("another desk address in the admin area loads everything from there", async (t) =>
	{
		const [first, second] = [await startDesk(t, { channels: 4 }), await startDesk(t, { channels: 7 })];
		const mixer = await startMixer(t, first);
		await fetch(mixer.url + "/admin", { method: "POST", body: new URLSearchParams({
			server_port: mixer.httpPort, osc_port: mixer.oscPort, desk_ip: " 127.0.0.1 ", desk_port: second.port
		}) });
		await mixer.ready(2);
		assert.equal((await connect(t, mixer)).config.channels.length, 7);
		assert.equal(mixer.readConfig("global.json").desk.ip, "127.0.0.1");
		assert.deepEqual(second.changes, []);
	});
});
