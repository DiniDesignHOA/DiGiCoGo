"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { openMixer } = require("./helpers/fakeBrowser.js");
const { levelAddress, panAddress } = require("./helpers/harness.js");

const channel = (number) => ({ enabled: true, label: `Ch ${number}`, channel: number, order: number, title: "", icon: "" });
const aux = (number, stereo) => ({ enabled: true, label: `Mix ${number}`, channel: number, stereo, colour: "#993333", icon: "" });
const CONFIG = { config: { snapshot: "", channels: [channel(1), channel(3)], aux: [aux(2, false), aux(5, true)] } };

test("the page opens a mix, asks for its values and unlocks what the desk has answered", () =>
{
	const page = openMixer();
	page.receive(CONFIG);
	page.sent.length = 0;

	page.selectMix(5);
	assert.deepEqual(page.sent, [
		{ mix: 5 },
		...[1, 3].flatMap((ch) => [levelAddress(ch, 5), panAddress(ch, 5)]).map((address) => ({ address: address + "/?", args: [] }))
	]);
	assert.equal(page.slider("level", 3).disabled, true);

	//channel 2 is hidden, so channel 3 is the second slider
	page.receive({ address: levelAddress(3, 5), args: [10] });
	page.receive({ address: levelAddress(1, 2), args: [10] }); //another mix
	assert.equal(page.slider("level", 3).disabled, false);
	assert.equal(page.slider("level", 3).value, "1");
	assert.equal(page.slider("level", 1).disabled, true);
	assert.equal(page.slider("pan", 3).disabled, true);

	page.sent.length = 0;
	page.selectMix(2);
	assert.ok(page.sent.every((msg) => !msg.address?.includes("send_pan")), "a mono mix has no pan");
});

test("the page explains when no mix is released, and forgets a mix that was taken away", () =>
{
	const page = openMixer();
	page.receive(CONFIG);
	page.selectMix(5);
	assert.equal(page.stored.aux, "5");
	page.receive({ config: { snapshot: "", channels: [], aux: [] } });
	assert.match(page.auxiliaries.textContent, /No mixes have been released/);
	assert.equal(page.stored.aux, undefined);
	page.receive({ address: levelAddress(1, 5), args: [0] });
});

test("tapping a level twice changes nothing", () =>
{
	const page = openMixer();
	page.receive(CONFIG);
	page.selectMix(5);
	page.receive({ address: levelAddress(1, 5), args: [0] });
	const slider = page.slider("level", 1);
	const before = slider.value;
	page.sent.length = 0;

	slider.dispatchEvent({ type: "touchstart" });
	slider.dispatchEvent({ type: "touchstart" });
	slider.dispatchEvent({ type: "dblclick" });
	assert.deepEqual(page.sent, []);
	assert.equal(slider.value, before);
});
