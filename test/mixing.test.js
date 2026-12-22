"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { waitFor, startDesk, startMixer, connect, levelAddress, panAddress, channelNameAddress, auxNameAddress } = require("./helpers/harness.js");

test("a browser gets names, mono/stereo and the snapshot from the desk", async (t) =>
{
	const desk = await startDesk(t, { channels: 4, auxes: 3, stereo: "1,3" });
	const mixer = await startMixer(t, desk);
	const { config } = await connect(t, mixer);

	assert.deepEqual(config.channels.map((c) => c.label), ["Kick", "Snare Top", "Snare Btm", "Hi Hat"]);
	assert.deepEqual(config.channels.map((c) => c.channel), [1, 2, 3, 4]);
	assert.deepEqual(config.aux.map((a) => a.label), ["Drums IEM", "Bass IEM", "Gtr IEM"]);
	assert.deepEqual(config.aux.map((a) => a.stereo), [true, false, true]);
	assert.ok([...config.aux, ...config.channels].every((item) => item.enabled));

	//the snapshot name arrives after loading, so connect again until it is there
	let snapshot = config.snapshot;
	for(let i = 0; i < 50 && snapshot === ""; i++)
	{
		snapshot = (await connect(t, mixer)).config.snapshot;
	}
	assert.equal(snapshot, "Walk In");
});

test("loading only reads from the desk and never changes a value", async (t) =>
{
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk, { state: {
		uuid: "", name: "Default", sessionName: "",
		auxes: [{ enabled: true, colour: "#993333", icon: "" }],
		channels: [{ enabled: true, displayOrder: 1, title: "", icon: "" }]
	} });
	await connect(t, mixer);
	await waitFor(() => desk.received.some((msg) => msg.address === panAddress(1, 1) + "/?"), "levels and pans to be read");
	assert.deepEqual(desk.changes, []);
});

test("level and pan reach the desk and other browsers, but not the sender", async (t) =>
{
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk);
	const [sender, other] = [await connect(t, mixer), await connect(t, mixer)];

	sender.send(levelAddress(2, 3), [-6.5]);
	sender.send(panAddress(2, 3), [0.25]);

	await other.waitForMessage(levelAddress(2, 3), [-6.5]);
	await other.waitForMessage(panAddress(2, 3), [0.25]);
	await waitFor(() => desk.changes.length >= 2, "both changes at the desk");
	assert.deepEqual(desk.changes, [
		{ address: levelAddress(2, 3), args: [-6.5] },
		{ address: panAddress(2, 3), args: [0.25] }
	]);
	assert.deepEqual(sender.messages.filter((msg) => /send_(level|pan)$/.test(msg.address)), []);
});

test("values are read from the desk once and then answered from memory", async (t) =>
{
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk);
	const first = await connect(t, mixer);
	first.send(levelAddress(1, 1) + "/?");
	await first.waitForMessage(levelAddress(1, 1), [-12]);

	const second = await connect(t, mixer);
	second.send(levelAddress(1, 1) + "/?");
	await second.waitForMessage(levelAddress(1, 1), [-12]);
	assert.equal(desk.received.filter((msg) => msg.address === levelAddress(1, 1) + "/?").length, 1);
});

test("changes made on the desk reach all browsers and are not sent back", async (t) =>
{
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk);
	const clients = [await connect(t, mixer), await connect(t, mixer)];

	desk.command(`set ${levelAddress(1, 2)} -3`);
	desk.command(`set ${panAddress(1, 3)} 0.75`);
	desk.command(`set ${channelNameAddress(1)} Solo 1`);
	desk.command(`set ${auxNameAddress(2)} Bass neu`);

	for(const client of clients)
	{
		await client.waitForMessage(levelAddress(1, 2), [-3]);
		await client.waitForMessage(panAddress(1, 3), [0.75]);
		await client.waitForMessage(channelNameAddress(1), ["Solo 1"]);
		await client.waitForMessage(auxNameAddress(2), ["Bass neu"]);
	}
	const { config } = await connect(t, mixer);
	assert.equal(config.channels[0].label, "Solo 1");
	assert.equal(config.aux[1].label, "Bass neu");
	assert.deepEqual(desk.changes, []);
});

test("the snapshot name follows the desk", async (t) =>
{
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk);
	const client = await connect(t, mixer);

	desk.command("snapshot 4");
	await client.waitForMessage("/SnapshotName", ["Headliner"]);
	desk.command("snapshot -1");
	await client.waitForMessage("/SnapshotName", [""]);
	assert.deepEqual(desk.changes, []);
});

test("malformed messages are ignored and the server keeps running", async (t) =>
{
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk);
	const [client, other] = [await connect(t, mixer), await connect(t, mixer)];

	client.sendRaw("not json");
	client.send(levelAddress(1, 1), [-20]);
	await other.waitForMessage(levelAddress(1, 1), [-20]);
	assert.match(mixer.output, /Ignoring malformed message/);
});
