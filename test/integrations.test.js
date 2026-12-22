"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { waitFor, startDesk, startMixer, connect, startExternalDevice, levelAddress } = require("./helpers/harness.js");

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
	const client = await connect(t, mixer);

	device.send(mixer, levelAddress(1, 1), [-5]);
	await client.waitForMessage(levelAddress(1, 1), [-5]);
	await waitFor(() => desk.changes.length, "the change at the desk");
	assert.deepEqual(desk.changes, [{ address: levelAddress(1, 1), args: [-5] }]);

	client.send(levelAddress(1, 2), [-7]);
	await waitFor(() => device.received.some((msg) => msg.address === levelAddress(1, 2)), "the change at the device");
	assert.ok(!device.received.some((msg) => msg.address === levelAddress(1, 1)), "its own message must not come back");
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
	const client = await connect(t, mixer);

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
