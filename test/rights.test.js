"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { waitFor, startDesk, startMixer, connect, levelAddress, panAddress, channelNameAddress, auxNameAddress } = require("./helpers/harness.js");

//aux 1 is mono and released, aux 2 is not released, aux 3 is stereo and released. Channel 2 is hidden
const STATE = {
	uuid: "", name: "Default", sessionName: "",
	auxes: [true, false, true].map((enabled) => ({ enabled, colour: "#993333", icon: "" })),
	channels: [true, false, true, true].map((enabled, i) => ({ enabled, displayOrder: i + 1, title: "", icon: "" }))
};

/**
 * Send messages that must be refused, followed by one that is allowed.
 * Messages keep their order, so everything that got through would be at the desk by then.
 */
async function expectRefused(client, desk, messages)
{
	await client.load(levelAddress(4, 1));
	const before = desk.changes.length;
	for(const [address, args] of messages)
	{
		client.send(address, args);
	}
	const marker = -40 - before;
	client.send(levelAddress(4, 1), [marker]);
	await waitFor(() => desk.changes.length > before, "the allowed change at the desk");
	assert.deepEqual(desk.changes.slice(before), [{ address: levelAddress(4, 1), args: [marker] }]);
	assert.ok(desk.changes.every((msg) => msg.address === levelAddress(4, 1)), "something got through earlier");
}

describe("rights of musicians", { concurrency: true }, () =>
{
	test("only released mixes and visible channels are shown", async (t) =>
	{
		const mixer = await startMixer(t, await startDesk(t), { state: STATE });
		const { config } = await connect(t, mixer);
		assert.deepEqual(config.aux.map((aux) => aux.channel), [1, 3]);
		assert.deepEqual(config.channels.map((channel) => channel.channel), [1, 3, 4]);
	});

	test("a new installation releases nothing until the admin does", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: null });
		const client = await connect(t, mixer, { mix: 1 });
		assert.deepEqual(client.config.aux, []);
		assert.deepEqual((await (await fetch(mixer.url + "/aux")).json()).map((aux) => aux.enabled), [false, false, false]);
		client.send(levelAddress(1, 1) + "/?");
		client.send(levelAddress(1, 1), [0]);
		await waitFor(() => mixer.output.includes("Refused"), "the refusal in the log");
		assert.ok(!desk.received.some((msg) => msg.address.includes("send_level")));
	});

	test("nothing but level and pan can be sent", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: STATE });
		const client = await connect(t, mixer, { mix: 1 });
		await expectRefused(client, desk, [
			["/Input_Channels/1/Fader/fader_level", [0]], ["/Input_Channels/1/mute", [1]],
			[channelNameAddress(1), ["Hacked"]], [auxNameAddress(1), ["Hacked"]],
			["/Console/Session/!", []], ["/Console/Aux_Outputs/modes", [2, 2, 2]], ["/Console/Input_Channels", [1]],
			["/Snapshots/Current_Snapshot", [3]], ["/Snapshots/Rename_Snapshot/1", ["Hacked"]], ["/SnapshotName", ["Hacked"]],
			["/Input_Channels/01/Aux_Send/1/send_level", [0]], ["/Input_Channels/1/Aux_Send/1/send_level/", [0]], ["/?", []]
		]);
		assert.ok(!desk.received.some((msg) => msg.address === "/?"), "unknown questions stay here too");
	});

	test("other mixes, hidden mixes and hidden channels are out of reach", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: STATE });
		const admin = await connect(t, mixer, { admin: true });
		for(const address of [levelAddress(1, 2), levelAddress(1, 3), panAddress(1, 3), levelAddress(2, 1)])
		{
			await admin.load(address); //so the server knows them and could give them away
		}
		const client = await connect(t, mixer, { mix: 1 });
		const forbidden = [levelAddress(1, 3), panAddress(1, 3), levelAddress(1, 2), levelAddress(2, 1), levelAddress(99, 1), levelAddress(1, 99)];
		await expectRefused(client, desk, forbidden.flatMap((address) => [[address + "/?", []], [address, [0]]]));

		//opening a mix that is not released doesn't help either
		for(const mix of [2, 99, 0, -1, 1.5, "2", [2], true])
		{
			client.openMix(mix);
			client.send(levelAddress(1, 2) + "/?");
			client.send(levelAddress(1, 2), [0]);
			client.send(levelAddress(1, 1), [0]); //the old mix is closed as well
		}
		client.openMix(1);
		await expectRefused(client, desk, []);
		assert.deepEqual(client.messages.filter((msg) => msg.address !== levelAddress(4, 1) && forbidden.includes(msg.address)), []);
	});

	test("without an open mix there are no values", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: STATE });
		const [idle, active] = [await connect(t, mixer), await connect(t, mixer, { mix: 1 })];
		await active.load(levelAddress(1, 1));
		idle.send(levelAddress(1, 1) + "/?");
		idle.send(levelAddress(1, 1), [0]);
		await expectRefused(active, desk, []);
		assert.deepEqual(idle.messages.filter((msg) => msg.address.includes("Aux_Send")), []);
	});

	test("changes reach only musicians who have this mix open", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: STATE });
		const [one, three] = [await connect(t, mixer, { mix: 1 }), await connect(t, mixer, { mix: 3 })];
		await one.load(levelAddress(1, 1));
		await three.load(levelAddress(1, 3));

		desk.command(`set ${levelAddress(2, 3)} -1`);
		desk.command(`set ${channelNameAddress(2)} Secret`);
		desk.command(`set ${auxNameAddress(2)} Secret`);
		desk.command(`set ${levelAddress(1, 3)} -2`);
		desk.command(`set ${levelAddress(1, 1)} -3`);
		await one.waitForMessage(levelAddress(1, 1), [-3]);
		await three.waitForMessage(levelAddress(1, 3), [-2]);
		assert.ok(one.messages.every((msg) => !msg.address.includes("Aux_Send/3/")));
		assert.ok(three.messages.every((msg) => !msg.address.includes("Aux_Send/1/")));
		assert.ok([...one.messages, ...three.messages].every((msg) => msg.address !== levelAddress(2, 3) && msg.args[0] !== "Secret"));

		//after switching, the old mix is silent
		one.openMix(3);
		await one.load(levelAddress(3, 3));
		one.messages.length = 0;
		desk.command(`set ${levelAddress(1, 1)} -4`);
		desk.command(`set ${levelAddress(1, 3)} -5`);
		await one.waitForMessage(levelAddress(1, 3), [-5]);
		assert.ok(one.messages.every((msg) => msg.address !== levelAddress(1, 1)));
	});

	test("invalid values are refused", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: STATE });
		const client = await connect(t, mixer, { mix: 1 });
		await client.load(levelAddress(1, 1));
		await expectRefused(client, desk, [
			[[99]], [[10.01]], [[-151]], [["0"]], [[null]], [[true]], [[[0]]], [[{}]], [[]], [[0, 0]], [null], ["0"], [{ 0: 0, length: 1 }]
		].map(([args]) => [levelAddress(1, 1), args]));
		client.sendRaw(`{"address":"${levelAddress(1, 1)}","args":[1e999]}`);
		await expectRefused(client, desk, []);
	});

	test("pan is locked in mono mixes and works in stereo mixes", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: STATE });
		const admin = await connect(t, mixer, { admin: true });
		await admin.load(panAddress(1, 1));
		await expectRefused(await connect(t, mixer, { mix: 1 }), desk, [[panAddress(1, 1), [0]]]);

		const stereo = await connect(t, mixer, { mix: 3 });
		await stereo.load(panAddress(1, 3));
		stereo.send(panAddress(1, 3), [0.25]);
		await waitFor(() => desk.changes.some((msg) => msg.address === panAddress(1, 3)), "the pan at the desk");
	});

	test("a value the desk has not told us yet can't be changed", async (t) =>
	{
		const desk = await startDesk(t, { channels: 48 });
		const mixer = await startMixer(t, desk, { state: STATE });
		const [client, other] = [await connect(t, mixer, { mix: 3 }), await connect(t, mixer, { mix: 3 })];
		await client.load(levelAddress(1, 3));
		await other.load(levelAddress(1, 3));
		desk.command("offline 1");
		await waitFor(() => desk.output.includes("[desk] offline"), "the desk to go offline");
		client.send(levelAddress(48, 3), [0]);
		await waitFor(() => desk.output.includes("[desk] online"), "the desk to come back");
		assert.equal(await other.load(levelAddress(48, 3)), -12);
		assert.match(mixer.output, /value is unknown/);
		assert.doesNotMatch(mixer.output, /Uncaught/);
		assert.deepEqual(desk.changes, []);
	});

	test("the level limit of a mix applies and never pulls a level down by itself", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: STATE, mixes: { mixes: { 1: { maxLevel: -5 } } } });
		const client = await connect(t, mixer, { mix: 1 });
		const address = levelAddress(1, 1);
		await client.load(address);

		//too loud: the desk gets the limit and the browser is told what really happened
		client.send(address, [3]);
		await client.waitForMessage(address, [-5]);
		assert.deepEqual(desk.changes, [{ address, args: [-5] }]);

		//someone at the desk goes above the limit. Trying to go up changes nothing, going down works
		desk.command(`set ${address} 6`);
		await client.waitForMessage(address, [6]);
		client.send(address, [8]);
		client.send(address, [4]);
		await waitFor(() => desk.changes.length >= 2, "the lower level at the desk");
		assert.deepEqual(desk.changes.slice(1), [{ address, args: [4] }]);

		//other mixes have no limit
		const other = await connect(t, mixer, { mix: 3 });
		await other.load(levelAddress(1, 3));
		other.send(levelAddress(1, 3), [10]);
		await waitFor(() => desk.changes.length >= 3, "the change without limit");
		assert.deepEqual(desk.changes[2], { address: levelAddress(1, 3), args: [10] });
	});

	test("a broken mixes.json stops the start instead of dropping the limits", async (t) =>
	{
		const desk = await startDesk(t);
		for(const mixes of [{ mixes: { 1: { maxLevel: "5" } } }, { mixes: { 1: { maxLevel: 11 } } }, []])
		{
			const mixer = await startMixer(t, desk, { mixes, waitUntilReady: false });
			await waitFor(() => /mixes\.json/.test(mixer.output), "the error message");
			assert.doesNotMatch(mixer.output, /Web Server Ready/);
		}
	});

	test("taking a mix away works while someone is using it", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: STATE, presets: [{
			...STATE, uuid: "1", name: "Closed", auxes: STATE.auxes.map((aux) => ({ ...aux, enabled: false }))
		}] });
		const client = await connect(t, mixer, { mix: 1 });
		await client.load(levelAddress(1, 1));
		const response = fetch(mixer.url + "/api/presets/1/load", { method: "POST" });
		const sending = setInterval(() => client.closed || client.send(levelAddress(1, 1), [Math.random() * -50]), 1);
		await response;
		const count = await waitFor(() => client.closed && desk.changes.length + 1, "the browser to be disconnected");
		clearInterval(sending);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.ok(desk.changes.length + 1 - count <= 1);
		assert.deepEqual((await connect(t, mixer, { mix: 1 })).config.aux, []);
	});

	test("a browser that missed a session change can't change the new session", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: STATE });
		const stale = await connect(t, mixer, { mix: 1 });
		await stale.load(levelAddress(1, 1));
		stale.pause();
		desk.command("session");
		await mixer.ready(2);

		const client = await connect(t, mixer, { mix: 1 });
		await client.load(levelAddress(1, 1));
		stale.send(levelAddress(1, 1), [0]);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(desk.changes, []);
	});

	test("the admin reaches every mix, but only with valid values", async (t) =>
	{
		const desk = await startDesk(t);
		const mixer = await startMixer(t, desk, { state: STATE, mixes: { mixes: { 1: { maxLevel: -5 } } } });
		const admin = await connect(t, mixer, { admin: true });
		assert.equal(admin.config.aux.length, 3);
		await admin.load(levelAddress(2, 2));
		await expectRefused(admin, desk, [[levelAddress(2, 2), [11]], ["/Snapshots/Current_Snapshot", [2]], [auxNameAddress(1), ["x"]]]);
		admin.send(levelAddress(2, 2), [2]);
		await waitFor(() => desk.changes.some((msg) => msg.address === levelAddress(2, 2)), "the admin's change");
	});
});
