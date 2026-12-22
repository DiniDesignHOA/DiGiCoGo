"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseSend, isValidSendValue } = require("../lib/oscRules.js");

test("send addresses are taken apart", () =>
{
	assert.deepEqual(parseSend("/Input_Channels/12/Aux_Send/3/send_level"), { channel: 12, aux: 3, parameter: "level", isQuery: false });
	assert.deepEqual(parseSend("/Input_Channels/1/Aux_Send/10/send_pan/?"), { channel: 1, aux: 10, parameter: "pan", isQuery: true });
});

test("anything that is not exactly a send address is refused", () =>
{
	for(const address of [
		undefined, null, 5, {}, [], "", "/", "/Input_Channels/1/Aux_Send/1/send_level/", "/Input_Channels/1/Aux_Send/1/send_level\n",
		"/Input_Channels/01/Aux_Send/1/send_level", "/Input_Channels/0/Aux_Send/1/send_level", "/Input_Channels/1/Aux_Send/-1/send_level",
		"/Input_Channels/1.5/Aux_Send/1/send_level", "/Input_Channels/*/Aux_Send/1/send_level", "/Input_Channels/1/Aux_Send/1/send_on",
		"/x/Input_Channels/1/Aux_Send/1/send_level", "/input_channels/1/aux_send/1/send_level", "/Input_Channels/1/Fader/level",
		["/Input_Channels/1/Aux_Send/1/send_level"]
	])
	{
		assert.equal(parseSend(address), null, JSON.stringify(address));
	}
});

test("only finite numbers within the range are valid", () =>
{
	for(const value of [-150, -12.5, 0, 10])
	{
		assert.equal(isValidSendValue("level", value), true);
	}
	for(const value of [-150.1, 10.1, NaN, Infinity, -Infinity, "0", null, undefined, true, [0], {}])
	{
		assert.equal(isValidSendValue("level", value), false);
		assert.equal(isValidSendValue("pan", value), false);
	}
	assert.deepEqual([0, 0.5, 1, -0.01, 1.01].map((value) => isValidSendValue("pan", value)), [true, true, true, false, false]);
});
