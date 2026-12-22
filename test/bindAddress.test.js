"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { startDesk, startMixer, connect, waitFor, startExternalDevice } = require("./helpers/harness.js");

const answers = (url) => fetch(url).then(() => true, () => false);

/** whether something else can still open this UDP port on another address */
const isUdpPortFree = (address, port) => new Promise((resolve) =>
{
	const socket = dgram.createSocket("udp4");
	socket.on("error", () => resolve(false));
	socket.bind({ address, port, exclusive: true }, () => socket.close(() => resolve(true)));
});

describe("BIND_ADDRESS", { concurrency: true }, () =>
{
	test("limits web server and OSC to one address", async (t) =>
	{
		if(!await startExternalDevice(t))
		{
			return t.skip("this computer has no second loopback address");
		}
		const mixer = await startMixer(t, await startDesk(t), { env: { BIND_ADDRESS: "127.0.0.1" } });
		assert.equal((await connect(t, mixer)).config.channels.length, 4);
		assert.equal(await answers(`http://127.0.0.2:${mixer.httpPort}/`), false);
		assert.equal(await isUdpPortFree("127.0.0.2", mixer.oscPort), true);
		assert.match(mixer.output, new RegExp(`http://127\\.0\\.0\\.1:${mixer.httpPort}/admin`));
	});

	test("without it the web server answers on every address, like before", async (t) =>
	{
		if(!await startExternalDevice(t))
		{
			return t.skip("this computer has no second loopback address");
		}
		const mixer = await startMixer(t, await startDesk(t), { env: { BIND_ADDRESS: "" } });
		assert.equal(await answers(`http://127.0.0.2:${mixer.httpPort}/`), true);
	});

	test("an address that can't be used stops the start", async (t) =>
	{
		const desk = await startDesk(t);
		//192.0.2.1 is reserved for documentation, no computer has it
		for(const address of ["not-an-address", "192.0.2.1"])
		{
			const mixer = await startMixer(t, desk, { env: { BIND_ADDRESS: address }, waitUntilReady: false });
			await waitFor(() => /\[ERROR\].*BIND_ADDRESS/.test(mixer.output), "the error message");
			await waitFor(() => mixer.exited, "webmixer to stop");
		}
	});
});
