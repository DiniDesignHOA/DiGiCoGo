"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { waitFor, startDesk, startMixer, connect, startExternalDevice, levelAddress, panAddress, channelNameAddress } = require("./helpers/harness.js");

const NO_SECOND_ADDRESS = "this computer has no second loopback address";

const externalConfig = (device, options) => ({
	externalDevices: [{ name: "TouchOSC", ip: device.ip, port: device.port, broadcast: true, loopback: false, ...options }]
});

test("an external device controls the desk and receives changes", async (t) =>
{
	const device = await startExternalDevice(t);
	if(!device)
	{
		return t.skip(NO_SECOND_ADDRESS);
	}
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk, { config: externalConfig(device) });
	const client = await connect(t, mixer, { mix: 1 });
	await client.load(levelAddress(1, 1));
	await client.load(levelAddress(2, 1));

	device.send(mixer, levelAddress(1, 1), [-5]);
	await client.waitForMessage(levelAddress(1, 1), [-5]);
	await waitFor(() => desk.changes.length, "the change at the desk");
	assert.deepEqual(desk.changes, [{ address: levelAddress(1, 1), args: [-5] }]);

	client.send(levelAddress(2, 1), [-7]);
	await waitFor(() => device.received.some((msg) => msg.address === levelAddress(2, 1)), "the change at the device");
	assert.ok(!device.received.some((msg) => msg.address === levelAddress(1, 1) && msg.args[0] === -5), "its own message must not come back");
});

test("an external device with loopback gets its own messages, one without broadcast gets none", async (t) =>
{
	const device = await startExternalDevice(t);
	const silent = await startExternalDevice(t);
	if(!device || !silent)
	{
		return t.skip(NO_SECOND_ADDRESS);
	}
	const config = externalConfig(device, { loopback: true });
	config.externalDevices.push({ name: "Silent", ip: silent.ip, port: silent.port, broadcast: false, loopback: true });
	const mixer = await startMixer(t, await startDesk(t), { config });

	device.send(mixer, levelAddress(1, 1), [-5]);
	await waitFor(() => device.received.some((msg) => msg.address === levelAddress(1, 1)), "its own message");
	assert.deepEqual(silent.received, []);
});

test("plugins can change, block and send messages", async (t) =>
{
	const device = await startExternalDevice(t);
	if(!device)
	{
		return t.skip(NO_SECOND_ADDRESS);
	}
	const plugin = `module.exports = class {
		handleOSC(message, { broadcast, cache, send })
		{
			if(message.address === "${levelAddress(1, 1)}" && message.args[0] === -1)
			{
				return { address: message.address, args: [-2] };
			}
			if(message.address === "${levelAddress(1, 1)}" && message.args[0] === -3)
			{
				broadcast({ address: "${levelAddress(2, 1)}", args: [cache.get("${levelAddress(1, 1)}").args[0]] });
				send("TouchOSC", { address: "/from/plugin", args: [1] });
				return false;
			}
		}
	};`;
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk, {
		config: externalConfig(device, { broadcast: false }),
		plugins: { "test.js": plugin, "_disabled.js": "throw new Error('must not be loaded');" }
	});
	const client = await connect(t, mixer, { mix: 1 });
	await client.load(levelAddress(1, 1));

	client.send(levelAddress(1, 1), [-1]);
	client.send(levelAddress(1, 1), [-3]);
	client.send(levelAddress(1, 1), [-4]);

	await waitFor(() => desk.changes.length >= 3, "three changes at the desk");
	assert.deepEqual(desk.changes, [
		{ address: levelAddress(1, 1), args: [-2] },
		{ address: levelAddress(2, 1), args: [-2] },
		{ address: levelAddress(1, 1), args: [-4] }
	]);
	await waitFor(() => device.received.length, "the plugin's message at the device");
	assert.equal(device.received[0].address, "/from/plugin");
});

test("devices that are not registered are ignored", async (t) =>
{
	const stranger = await startExternalDevice(t);
	if(!stranger)
	{
		return t.skip(NO_SECOND_ADDRESS);
	}
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk);
	const client = await connect(t, mixer, { admin: true });

	stranger.send(mixer, levelAddress(1, 1), [0]);
	stranger.send(mixer, channelNameAddress(1), ["Hacked"]);
	stranger.send(mixer, "/Console/Session/!");
	stranger.send(mixer, "/Anything", [1]);
	await waitFor(() => mixer.output.includes("not registered"), "the warning in the log");

	//anything that got through would have arrived before this one
	desk.command(`set ${levelAddress(2, 2)} -8`);
	await client.waitForMessage(levelAddress(2, 2), [-8]);
	assert.deepEqual(client.messages.map((msg) => msg.address), [levelAddress(2, 2)]);
	assert.deepEqual(desk.changes, []);
	assert.equal(client.closed, false);
	assert.equal(mixer.output.split("not registered").length, 2, "one warning per device is enough");
});

test("registered devices can't send invalid values or pretend to be the desk", async (t) =>
{
	const device = await startExternalDevice(t);
	if(!device)
	{
		return t.skip(NO_SECOND_ADDRESS);
	}
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk, { config: externalConfig(device) });
	const client = await connect(t, mixer, { admin: true });

	for(const value of [NaN, Infinity, -Infinity, 10.5, 99, -151, "0"])
	{
		device.send(mixer, levelAddress(1, 1), [value]);
	}
	device.send(mixer, levelAddress(1, 1));
	device.send(mixer, panAddress(1, 1), [1.5]);
	device.send(mixer, panAddress(1, 1), [-0.5]);
	device.send(mixer, "/Console/Session/!");
	device.send(mixer, "/Console/Input_Channels", [999]);
	device.send(mixer, levelAddress(1, 1), [-5]);

	await waitFor(() => desk.changes.length, "the valid change at the desk");
	assert.deepEqual(desk.changes, [{ address: levelAddress(1, 1), args: [-5] }]);
	assert.equal(client.closed, false);
	assert.equal((await connect(t, mixer, { admin: true })).config.channels.length, 4);
});

test("a question from an external device writes nothing to the desk", async (t) =>
{
	const device = await startExternalDevice(t);
	if(!device)
	{
		return t.skip(NO_SECOND_ADDRESS);
	}
	const desk = await startDesk(t);
	const mixer = await startMixer(t, desk, { config: externalConfig(device) });
	device.send(mixer, channelNameAddress(1) + "/?");
	await waitFor(() => device.received.some((msg) => msg.address === channelNameAddress(1)), "the answer");
	device.send(mixer, "/last", [1]);
	await waitFor(() => desk.changes.length, "the last message at the desk");
	assert.deepEqual(desk.changes, [{ address: "/last", args: [1] }]);
});

test("the example plugins that come with webmixer still work", async (t) =>
{
	const device = await startExternalDevice(t);
	if(!device)
	{
		return t.skip(NO_SECOND_ADDRESS);
	}
	const folder = path.join(__dirname, "..", "plugins");
	const plugins = Object.fromEntries(fs.readdirSync(folder).map((file) => [file.replace(/^_/, ""), fs.readFileSync(path.join(folder, file), "utf-8")]));
	assert.equal(Object.keys(plugins).length, 4);

	const desk = await startDesk(t, { channels: 48, auxes: 5, stereo: "4" });
	const config = externalConfig(device);
	config.externalDevices[0].name = "StreamDeck";
	const mixer = await startMixer(t, desk, { config, plugins });
	const client = await connect(t, mixer, { mix: 4 });
	await client.load(levelAddress(41, 4));
	await client.load(panAddress(41, 4));

	//_aux-lead-volume.js: a vocal joins the lead group and gets louder in the mix of a musician
	device.send(mixer, "/Input_Channels/26/Group_Send/4/group", [1]);
	await client.waitForMessage(levelAddress(41, 4), [-7]);
	await waitFor(() => desk.changes.some((msg) => msg.address === levelAddress(41, 4) && msg.args[0] === -7), "the louder vocal at the desk");

	//_ableton-to-streamdeck.js: a key change presses a button and is not passed on
	device.send(mixer, "/Note1", [0]);
	await waitFor(() => device.received.some((msg) => msg.address === "/location/2/0/0/press"), "the button press");
	assert.ok(!desk.changes.some((msg) => msg.address === "/Note1"));
	assert.doesNotMatch(mixer.output, /Uncaught/);
});
