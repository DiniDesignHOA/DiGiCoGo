"use strict";

/**
 * Starts a simulated desk and a copy of webmixer for one test.
 *
 * Every instance gets free ports and its own temporary folder, so tests can run next
 * to each other and never touch ./config or a webmixer that is already running.
 * The desk address is always 127.0.0.1. Nothing is ever sent to a real desk.
 */

const { spawn } = require("node:child_process");
const dgram = require("node:dgram");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const osc = require("osc");
const WebSocket = require("ws");

const ROOT = path.join(__dirname, "..", "..");
const LOCALHOST = "127.0.0.1";

//external devices need an IP that differs from the desk's
const EXTERNAL_IP = "127.0.0.2";

/**
 * Wait until check() returns something truthy and return that.
 */
async function waitFor(check, description, timeout = 8000)
{
	const end = Date.now() + timeout;
	for(;;)
	{
		const result = check();
		if(result)
		{
			return result;
		}
		if(Date.now() > end)
		{
			throw new Error(`Timed out waiting for ${description}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function freeTcpPort()
{
	return new Promise((resolve, reject) =>
	{
		const server = net.createServer();
		server.on("error", reject);
		server.listen(0, () =>
		{
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

function freeUdpPort()
{
	return new Promise((resolve, reject) =>
	{
		const socket = dgram.createSocket("udp4");
		socket.on("error", reject);
		socket.bind(0, () =>
		{
			const { port } = socket.address();
			socket.close(() => resolve(port));
		});
	});
}

/**
 * Start a node process, collect its output and stop it when the test ends.
 */
function startProcess(t, args, options)
{
	const child = spawn(process.execPath, args, options);
	const proc = { child, output: "" };
	child.stdout.on("data", (data) => { proc.output += data; });
	child.stderr.on("data", (data) => { proc.output += data; });
	const exited = new Promise((resolve) => child.on("exit", () => { proc.exited = true; resolve(); }));
	proc.stop = async () =>
	{
		child.kill();
		await exited;
	};
	t.after(proc.stop);
	return proc;
}

/**
 * Start the simulated desk.
 * @returns desk.received - every message that arrived, as {address, args}
 */
async function startDesk(t, { channels = 4, auxes = 3, stereo = "3" } = {})
{
	const port = await freeUdpPort();
	const proc = startProcess(t, [
		path.join(ROOT, "tools", "mock-desk.js"),
		"--host", LOCALHOST, "--port", port, "--channels", channels, "--auxes", auxes, "--stereo", stereo
	].map(String), { cwd: ROOT });
	await waitFor(() => proc.output.includes("listening on"), "the simulated desk to start");

	return {
		port,
		get output() { return proc.output; },
		get received()
		{
			return proc.output.split(/\r?\n/).slice(0, -1)
				.map((line) => line.match(/^<- (\S+)(?: (.*))?$/))
				.filter(Boolean)
				.map((match) => ({ address: match[1], args: match[2] ? JSON.parse(match[2]) : [] }));
		},
		/** messages that change something, i.e. everything except queries */
		get changes() { return this.received.filter((msg) => !msg.address.endsWith("/?")); },
		command(line) { proc.child.stdin.write(line + "\n"); }
	};
}

/** every mix is released and every channel is visible */
const ALL_RELEASED = {
	uuid: "", name: "Default", sessionName: "",
	auxes: Array.from({ length: 12 }, () => ({ enabled: true, colour: "#993333", icon: "" })),
	channels: []
};

/**
 * Start a copy of webmixer in its own folder.
 * @param {object|null} options.state - content of state.json, null for a new installation
 * @param {Object.<string, string>} options.plugins - file name => source
 * @param {string} options.source - folder with the version to start
 */
async function startMixer(t, desk, { config = {}, state = ALL_RELEASED, mixes, presets, plugins = {}, env = {}, source = ROOT, waitUntilReady = true } = {})
{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webmixer-test-"));
	//registered before the process starts. Hooks run in order, so stop() is awaited here too
	let proc;
	t.after(async () =>
	{
		await proc?.stop();
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	for(const name of ["index.js", "lib", "web", "admin"].filter((name) => fs.existsSync(path.join(source, name))))
	{
		fs.cpSync(path.join(source, name), path.join(dir, name), { recursive: true });
	}
	fs.mkdirSync(path.join(dir, "plugins"));
	fs.mkdirSync(path.join(dir, "config"));
	for(const [file, source] of Object.entries(plugins))
	{
		fs.writeFileSync(path.join(dir, "plugins", file), source);
	}

	const httpPort = config.server?.port ?? await freeTcpPort();
	const oscPort = config.osc?.port ?? await freeUdpPort();
	const writeConfig = (file, data) => fs.writeFileSync(path.join(dir, "config", file), JSON.stringify(data, null, 2));
	writeConfig("global.json", {
		debug: false,
		server: { port: httpPort },
		osc: { port: oscPort },
		desk: { ip: LOCALHOST, port: desk.port },
		externalDevices: [],
		...config
	});
	if(state)
	{
		writeConfig("state.json", state);
	}
	if(mixes)
	{
		writeConfig("mixes.json", mixes);
	}
	if(presets)
	{
		writeConfig("presets.json", presets);
	}

	//an ADMIN_PASSWORD of the person running the tests must not leak into them
	const { ADMIN_PASSWORD, ADMIN_USER, ...cleanEnv } = process.env;
	proc = startProcess(t, ["index.js"], {
		cwd: dir,
		env: { ...cleanEnv, BIND_ADDRESS: LOCALHOST, NODE_PATH: path.join(ROOT, "node_modules"), ...env }
	});

	const mixer = {
		httpPort,
		oscPort,
		url: `http://${LOCALHOST}:${httpPort}`,
		get output() { return proc.output; },
		stop: proc.stop,
		get exited() { return proc.exited === true; },
		readConfig: (file) => JSON.parse(fs.readFileSync(path.join(dir, "config", file), "utf-8")),
		ready: (count = 1) => waitFor(
			() => proc.output.split("Webmixer ready to use.").length > count,
			`webmixer to load ${count} time(s). Output:\n${proc.output}`
		)
	};
	if(waitUntilReady)
	{
		await mixer.ready();
	}
	return mixer;
}

/**
 * Try to open a WebSocket.
 * @returns the HTTP status when the server refuses, otherwise 101
 */
function upgradeStatus(t, mixer, { path = "/", protocols = [], headers = {} } = {})
{
	const socket = new WebSocket(`ws://${LOCALHOST}:${mixer.httpPort}${path}`, protocols, { headers });
	t.after(() => socket.terminate());
	socket.on("error", () => {});
	return new Promise((resolve) =>
	{
		socket.on("open", () => resolve(101));
		socket.on("unexpected-response", (request, response) => resolve(response.statusCode));
	});
}

/**
 * Connect like a browser does.
 * @param {boolean} options.admin - connect like the admin page
 * @param {number} options.mix - open this mix
 * @returns client.config is the first message, client.messages all later ones
 */
async function connect(t, mixer, { admin = false, mix } = {})
{
	const url = `ws://${LOCALHOST}:${mixer.httpPort}`;
	const socket = admin ?
		new WebSocket(url + "/admin", [(await (await fetch(mixer.url + "/admin/token")).json()).token]) :
		new WebSocket(url);
	const received = [];
	const client = {
		closed: false,
		messages: received,
		send: (address, args = []) => socket.send(JSON.stringify({ address, args })),
		sendRaw: (text) => socket.send(text),
		/** stop reading, so the browser doesn't notice that the server closes the connection */
		pause: () => socket.pause(),
		openMix: (aux) => socket.send(JSON.stringify({ mix: aux })),
		/** ask for a value and wait for it. Unknown values can't be changed */
		load: async (address) =>
		{
			client.send(address + "/?");
			return (await client.waitForMessage(address)).args[0];
		},
		waitForMessage: (address, args) => waitFor(
			() => received.find((msg) => msg.address === address &&
				(args === undefined || JSON.stringify(msg.args) === JSON.stringify(args))),
			`${address} ${args === undefined ? "" : JSON.stringify(args)} in the browser`
		)
	};
	t.after(() => socket.terminate());
	socket.on("message", (data) =>
	{
		const msg = JSON.parse(data);
		if(msg.config)
		{
			client.config = msg.config;
			return;
		}
		received.push(msg);
	});
	socket.on("close", () => { client.closed = true; });
	socket.on("error", (err) => { client.error = err; });
	await waitFor(() => client.config, "the initial configuration");
	if(mix !== undefined)
	{
		client.openMix(mix);
	}
	return client;
}

/**
 * Start an external OSC device such as TouchOSC, on its own IP address.
 * @returns null when this computer can't use a second loopback address (macOS)
 */
async function startExternalDevice(t)
{
	const port = await freeUdpPort();
	const udp = new osc.UDPPort({ localAddress: EXTERNAL_IP, localPort: port });
	const device = {
		ip: EXTERNAL_IP,
		port,
		received: [],
		send: (mixer, address, args = []) => udp.send({ address, args }, LOCALHOST, mixer.oscPort)
	};
	udp.on("message", (msg) => device.received.push(msg));
	try
	{
		await new Promise((resolve, reject) =>
		{
			udp.on("ready", resolve);
			udp.on("error", reject);
			udp.open();
		});
	}
	catch(err)
	{
		if(err.code === "EADDRNOTAVAIL")
		{
			return null;
		}
		throw err;
	}
	t.after(() => udp.close());
	return device;
}

const levelAddress = (channel, aux) => `/Input_Channels/${channel}/Aux_Send/${aux}/send_level`;
const panAddress = (channel, aux) => `/Input_Channels/${channel}/Aux_Send/${aux}/send_pan`;
const channelNameAddress = (channel) => `/Input_Channels/${channel}/Channel_Input/name`;
const auxNameAddress = (aux) => `/Aux_Outputs/${aux}/Buss_Trim/name`;

module.exports = {
	waitFor, startDesk, startMixer, connect, upgradeStatus, startExternalDevice, freeTcpPort, freeUdpPort,
	levelAddress, panAddress, channelNameAddress, auxNameAddress
};
