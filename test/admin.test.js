"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { waitFor, startDesk, startMixer, connect, auxNameAddress } = require("./helpers/harness.js");

const STATE = {
	uuid: "", name: "Default", sessionName: "",
	auxes: [
		{ enabled: true, colour: "#112233", icon: "/images/instruments/piano.svg" },
		{ enabled: false, colour: "#445566", icon: "" },
		{ enabled: true, colour: "#778899", icon: "" }
	],
	channels: [
		{ enabled: true, displayOrder: 2, title: "", icon: "" },
		{ enabled: false, displayOrder: 1, title: "Drums", icon: "/images/instruments/snare-drum.svg" }
	]
};

/** the form the admin page submits */
function adminForm(mixer, desk, extra = [])
{
	return new URLSearchParams([
		["server_port", mixer.httpPort], ["osc_port", mixer.oscPort],
		["desk_ip", "127.0.0.1"], ["desk_port", desk.port],
		...extra
	]);
}

test("the mixer opens at / and the admin area at /admin", async (t) =>
{
	const mixer = await startMixer(t, await startDesk(t));
	const index = await fetch(mixer.url + "/");
	assert.equal(index.status, 200);
	assert.match(await index.text(), /<title>OSC Web Mixer<\/title>/);
	const admin = await fetch(mixer.url + "/admin");
	assert.equal(admin.status, 200);
	assert.match(await admin.text(), /name="desk_ip"/);
});

test("ADMIN_PASSWORD protects /admin", async (t) =>
{
	const mixer = await startMixer(t, await startDesk(t), { env: { ADMIN_PASSWORD: "test-only" } });
	const status = async (options) => (await fetch(mixer.url + "/admin", options)).status;
	const authorization = "Basic " + Buffer.from("admin:test-only").toString("base64");
	assert.equal(await status(), 401);
	assert.equal(await status({ method: "POST" }), 401);
	assert.equal(await status({ headers: { authorization } }), 200);
	assert.equal((await fetch(mixer.url + "/")).status, 200);
});

test("the selection saved in state.json is used", async (t) =>
{
	const mixer = await startMixer(t, await startDesk(t), { state: STATE });
	const { config } = await connect(t, mixer);
	assert.deepEqual(config.aux.map(({ enabled, colour, icon }) => ({ enabled, colour, icon })), STATE.auxes);
	assert.deepEqual(
		config.channels.slice(0, 2).map(({ enabled, order, title, icon }) => ({ enabled, displayOrder: order, title, icon })),
		STATE.channels
	);
	assert.deepEqual((await (await fetch(mixer.url + "/aux")).json()).map((aux) => aux.enabled), [true, false, true]);
	assert.deepEqual((await (await fetch(mixer.url + "/channels")).json()).map((c) => c.enabled), [true, false, true, true]);
});

test("saving the admin form keeps the file formats, also with 48 channels", async (t) =>
{
	const desk = await startDesk(t, { channels: 48, auxes: 3 });
	const mixer = await startMixer(t, desk);
	const client = await connect(t, mixer);
	const channels = Array.from({ length: 48 }, (_, i) => i);

	const response = await fetch(mixer.url + "/admin", { method: "POST", body: adminForm(mixer, desk, [
		["externalName[]", "TouchOSC"], ["externalIP[]", "127.0.0.2"], ["externalReceive[]", "9001"],
		["externalBroadcast[]", "true"], ["externalLoopback[]", "false"],
		...STATE.auxes.flatMap((aux) => [["auxEnabled[]", aux.enabled], ["auxColour[]", aux.colour], ["auxIcon[]", aux.icon]]),
		["auxName[]", "Renamed"], ["auxName[]", "Bass IEM"], ["auxName[]", "Gtr IEM"],
		...channels.flatMap((i) => [["channelEnabled[]", i !== 40], ["channelOrder[]", i + 1], ["sectionTitle[]", i === 0 ? "Drums" : ""], ["channelIcon[]", ""]])
	]) });
	assert.equal(response.status, 200);

	const saved = mixer.readConfig("global.json");
	assert.deepEqual(Object.keys(saved).sort(), ["debug", "desk", "externalDevices", "osc", "server"]);
	assert.equal(saved.desk.ip, "127.0.0.1");
	assert.deepEqual(saved.externalDevices, [{ broadcast: true, name: "TouchOSC", ip: "127.0.0.2", port: "9001", loopback: false }]);

	const state = mixer.readConfig("state.json");
	assert.deepEqual(state.auxes, STATE.auxes);
	assert.deepEqual(state.channels, channels.map((i) => ({ enabled: i !== 40, displayOrder: i + 1, title: i === 0 ? "Drums" : "", icon: "" })));

	//browsers have to load the new selection. A renamed aux is sent to the desk (phase 3 changes this)
	await waitFor(() => client.closed, "the browser to be disconnected");
	await waitFor(() => desk.changes.length, "the new name at the desk");
	assert.deepEqual(desk.changes, [{ address: auxNameAddress(1), args: ["Renamed"] }]);
});

test("presets can be saved, listed, loaded, downloaded and deleted", async (t) =>
{
	const existing = { ...STATE, uuid: "11111111-1111-4111-8111-111111111111", name: "Old show", lastChanged: "2025-01-01T00:00:00.000Z" };
	const mixer = await startMixer(t, await startDesk(t), { presets: [existing] });
	const api = mixer.url + "/api/presets";
	const save = (name) => fetch(api + "/save-current-state", {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name })
	});

	assert.deepEqual(await (await fetch(api)).json(), [{ uuid: existing.uuid, name: existing.name, lastChanged: existing.lastChanged }]);

	assert.equal((await fetch(`${api}/${existing.uuid}/load`, { method: "POST" })).status, 200);
	assert.deepEqual(mixer.readConfig("state.json").auxes, STATE.auxes);
	assert.equal((await connect(t, mixer)).config.aux[1].enabled, false);

	assert.equal((await save("New show")).status, 201);
	assert.equal((await save("New show")).status, 409);
	assert.equal((await save(" ")).status, 400);
	const [, saved] = mixer.readConfig("presets.json");
	assert.deepEqual(Object.keys(saved).sort(), ["auxes", "channels", "lastChanged", "name", "sessionName", "uuid"]);
	assert.deepEqual(saved.channels, STATE.channels);

	assert.deepEqual(await (await fetch(`${api}/${existing.uuid}/download`)).json(), existing);
	assert.equal((await fetch(`${api}/${existing.uuid}`, { method: "DELETE" })).status, 200);
	assert.equal((await fetch(`${api}/${existing.uuid}`, { method: "DELETE" })).status, 404);
	assert.deepEqual(mixer.readConfig("presets.json").map((preset) => preset.name), ["New show"]);
});
