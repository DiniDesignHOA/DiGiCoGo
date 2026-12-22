"use strict";

const osc = require("osc");
const express = require("express");
const http = require('http');
const webSocket = require("ws");
const fs = require('fs');
const net = require('net');
const dns = require('dns/promises');

const configManager = require("./lib/config/configManager.js")
const logger = require('./lib/logging/logger.js');
const { getMainIPAddress, generateColour } = require('./lib/utils/utils.js');
const { createAdminAuth, isSameOrigin } = require('./lib/adminAuth.js');
const { parseSend, isValidSendValue } = require('./lib/oscRules.js');

/**
 * Stores global configuration for webmixer
 */
configManager.ensureConfigDirectoryExists();
let config = configManager.getGlobalConfigOrDefault();
let currentState = configManager.getCurrentStateOrDefault();
let mixSettings;
try
{
	mixSettings = configManager.getMixSettings();
}
catch(err)
{
	logger.error(err.message);
	process.exit(1);
}

// Configure logger to use settings from global config
logger.configure(config.debug, false);

/**
 * the osc.js UDP Listening Port
 */
let udpPort = undefined;

/**
 * Socket connections that have connected
 * @type {Array}
 */
let connections = [];

/**
 * Whether or not the system has finished loading
 * @type {Boolean}
 */
let loaded = false;

/**
 * Stores OSC messages that have been cached
 * @type {Map}
 */
let cache = new Map();

/**
 * Stores the name of the current snapshot
 * @type string
 */
let currentSnapshotName = "";

/**
 * Stores the number of the current snapshot
 * @type int
 */
let currentSnapshot = -1;

/**
 * Last-resort handlers so an unexpected error is logged instead of silently
 * killing the server (which would drop every connected device mid-show).
 */
process.on('uncaughtException', function(err)
{
	logger.error("Uncaught exception: " + (err && err.stack ? err.stack : err));
});
process.on('unhandledRejection', function(reason)
{
	logger.error("Unhandled promise rejection: " + (reason && reason.stack ? reason.stack : reason));
});

/**
 * The main http server
 * @type {http.Server}
 */
let server = null;

/**
 * The socket server
 * @type {WebSocketServer}
 */
let wss = null;

/**
 * The IP address of the network card to listen on. Empty = all of them.
 */
const bindAddress = process.env.BIND_ADDRESS || "";
if(bindAddress && !net.isIPv4(bindAddress))
{
	logger.error(`BIND_ADDRESS "${bindAddress}" is not an IPv4 address.`);
	process.exit(1);
}

const mixServerIP = bindAddress && bindAddress != "0.0.0.0" ? bindAddress : getMainIPAddress();

/**
 * Protects the admin area. Unauthenticated by default (matches the trusted-LAN
 * deployment model); set ADMIN_USER/ADMIN_PASSWORD to require Basic Auth instead.
 */
const adminAuth = createAdminAuth();
if(!adminAuth.passwordSet)
{
	logger.warn("The admin area is not protected. Set ADMIN_PASSWORD to require a password.");
}


/**
 * Load all plugins from the ./plugins directory
 * @returns - Array of plugins (empty if none found/enabled)
 */
function loadPlugins() {
	if (!fs.existsSync('./plugins')) {
		logger.warn("Directory ./plugins/ not found. Creating empty directory.");
		fs.mkdirSync('./plugins');
		logger.info("To use plugins, please add them to the ./plugins/ directory.");
		return [];
	}

	let plugins = [];
	const pluginFiles = fs.readdirSync('./plugins');

	for (const file of pluginFiles) {
		if (file.startsWith('_')) {
			logger.info(`Not loading plugin "${file}".`);
			continue;
		}
		if (!file.endsWith('.js')) {
			logger.warn(`Ignoring non-JS file "${file}" in plugin directory.`);
			continue;
		}
		let plugin = require('./plugins/' + file);
		plugins.push(new plugin());
		logger.info(`Loaded plugin "${file}".`);
	}

	return plugins;
}

const plugins = loadPlugins();

/**
 * Whether musicians may use a mix. It has to be enabled in the admin area.
 * @param {number} aux
 */
function isReleased(aux)
{
	return currentState.auxes?.[aux - 1]?.enabled === true;
}

/**
 * Whether musicians may see and change a channel in their mix.
 * Channels are visible unless they are disabled in the admin area.
 * @param {number} channel
 */
function isChannelVisible(channel)
{
	return channel <= cache.get("/Console/Input_Channels")?.args[0] &&
		(currentState.channels?.[channel - 1]?.enabled ?? true) === true;
}

/**
 * Whether the desk has set up an aux as stereo
 * @param {number} aux
 */
function isStereo(aux)
{
	return cache.get("/Console/Aux_Outputs/modes")?.args[aux - 1] == 2;
}

/**
 * Whether a browser may read and change a send. Everything that isn't allowed here is forbidden.
 * @param {WebSocket} socket
 * @param {{channel: number, aux: number, parameter: string}} send
 */
function mayUseSend(socket, send)
{
	if(socket.isAdmin)
	{
		return true;
	}
	return socket.mix === send.aux && isReleased(send.aux) && isChannelVisible(send.channel) &&
		(send.parameter == "level" || isStereo(send.aux));
}

/**
 * Whether a browser may receive a message
 * @param {WebSocket} socket
 * @param {string} address
 */
function mayReceive(socket, address)
{
	if(socket.isAdmin || address == "/SnapshotName")
	{
		return true;
	}

	const send = parseSend(address);
	if(send)
	{
		return !send.isQuery && mayUseSend(socket, send);
	}

	const channelName = /^\/Input_Channels\/(\d+)\/Channel_Input\/name$/.exec(address);
	if(channelName)
	{
		return isChannelVisible(parseInt(channelName[1], 10));
	}

	const auxName = /^\/Aux_Outputs\/(\d+)\/Buss_Trim\/name$/.exec(address);
	return auxName !== null && isReleased(parseInt(auxName[1], 10));
}

/**
 * Build initial configuration for new connections
 * @param {boolean} isAdmin - musicians only get released mixes and visible channels
 * @returns - the initial configuration
 */
function buildConfig(isAdmin)
{
	let auxilaries = [];
	if(cache.has("/Console/Aux_Outputs/modes") && currentState.auxes != undefined)
	{
		let auxModes = cache.get("/Console/Aux_Outputs/modes").args;
		for(const [index, mode] of auxModes.entries())
		{
			//skip auxes whose name hasn't arrived from the desk yet (matches the /aux route)
			if(!cache.has(`/Aux_Outputs/${index+1}/Buss_Trim/name`))
			{
				continue;
			}

			auxilaries.push({
				enabled: isReleased(index + 1),
				label: cache.get(`/Aux_Outputs/${index+1}/Buss_Trim/name`).args[0],
				channel: index + 1,
				stereo: mode == 2,
				colour: currentState.auxes[index] ? currentState.auxes[index].colour : generateColour(auxModes.length, index),
				icon: currentState.auxes[index] ? currentState.auxes[index].icon : ""
			});
		}
	}

	let channels = [];
	if(cache.has("/Console/Input_Channels") && currentState.channels != undefined)
	{
		for(let i=0; i<cache.get("/Console/Input_Channels").args[0]; i++)
		{
			if(cache.has(`/Input_Channels/${i+1}/Channel_Input/name`))
			{
				channels.push({
					enabled: isChannelVisible(i + 1),
					label: cache.get(`/Input_Channels/${i+1}/Channel_Input/name`).args[0],
					channel: i + 1,
					order: currentState.channels[i]?.displayOrder ?? i,
					title: currentState.channels[i] ? currentState.channels[i].title : "",
					icon: currentState.channels[i] ? currentState.channels[i].icon : ""
				});
			}
		}
	}

	return JSON.stringify({
		"config": {
			channels: channels.filter((channel) => isAdmin || channel.enabled),
			aux: auxilaries.filter((aux) => isAdmin || aux.enabled),
			snapshot: currentSnapshotName
		}
	});
}

/**
 * Without the network card we should listen on, webmixer can't work
 * @param {Error} err
 */
function exitOnWrongBindAddress(err)
{
	if(err.code == "EADDRNOTAVAIL" && err.syscall != "send")
	{
		logger.error(`This computer has no network card with the address ${bindAddress}. Check BIND_ADDRESS.`);
		process.exit(1);
	}
}

/**
 * Start the main web server
 */
function startServer()
{
	// Create an Express-based Web Socket server that clients can connect to
	let app = express();

	// Only our own pages may change something
	app.use((req, res, next) => {
		if(!["GET", "HEAD", "OPTIONS"].includes(req.method) && !isSameOrigin(req))
		{
			return res.status(403).send("Forbidden");
		}
		next();
	});

	// Everything that belongs to the admin area needs the password and must not be cached.
	// The admin files are kept outside of /web, so the static files below can't expose them.
	app.use(["/admin", "/admin.html", "/admin.js", "/admin.css", "/config", "/aux", "/channels", "/api"], (req, res, next) => {
		res.set("Cache-Control", "no-store");
		next();
	}, adminAuth.middleware);

	// Tell express to use all the static files in /web
	app.use("/", express.static(__dirname + "/web"));

	// Tell express that we are expecting post data
	app.use(express.urlencoded({
		extended: true
	}));

	app.use(express.json());

	// Create the web server
	server = http.createServer(app);
	server.on("error", function(err)
	{
		exitOnWrongBindAddress(err);
		if(err.code == "EADDRINUSE" || err.code == "EACCES")
		{
			logger.error(`Web server port ${config.server.port} is ${err.code == "EACCES" ? "not permitted (ports below 1024 need elevated privileges)" : "already in use"}. ` +
				`Close whatever is using it or change the Webserver Port in the admin area.`);
			process.exit(1);
		}
		logger.error("Web server error: " + (err && err.stack ? err.stack : err));
	});
	server.listen(config.server.port, bindAddress || undefined);
	startWebSocketServer();

	//when a post request occurs in the admin area
	app.post('/admin', (req, res) => {

		//update config with new values
		let portChanged = false;
		if(config.server.port != req.body.server_port)
		{
			portChanged = true;
			config.server.port = req.body.server_port;
		}

		let oscPortChanged = false;
		if(config.osc.port != req.body.osc_port)
		{
			oscPortChanged = true;
			config.osc.port = req.body.osc_port;
		}

		config.debug = req.body.debug == "debug";
		logger.setDebug(config.debug);

		const deskIP = String(req.body.desk_ip ?? "").trim();
		const deskChanged = config.desk.ip != deskIP || config.desk.port != req.body.desk_port;
		config.desk.ip = deskIP;
		config.desk.port = req.body.desk_port;

		config.externalDevices = [];
		if(req.body.externalName)
		{
			for(let x = 0; x<req.body.externalName.length; x++)
			{
				config.externalDevices.push({
					broadcast: req.body.externalBroadcast[x] == "true",
					name: req.body.externalName[x],
					ip: req.body.externalIP[x].trim(),
					port: req.body.externalReceive[x],
					loopback: req.body.externalLoopback[x] == "true"
				});
			}
		}

		if (req.body.auxEnabled && req.body.auxColour && req.body.auxIcon) {
			const auxConfig = req.body.auxEnabled.map((enabledValue, index) => ({
				enabled: enabledValue === "true",
				colour: req.body.auxColour[index],
				icon: req.body.auxIcon[index]
			}));
			currentState.auxes = auxConfig;
		}

		if(req.body.channelEnabled && req.body.channelOrder && req.body.channelIcon)
		{
			const channelConfig = req.body.channelEnabled.map((enabledValue, index) => ({
				enabled: enabledValue === "true",
				displayOrder: parseInt(req.body.channelOrder[index]) || index,
				title: req.body.sectionTitle ? req.body.sectionTitle[index] : "",
				icon: req.body.channelIcon ? req.body.channelIcon[index] : ""
			}))
			currentState.channels = channelConfig;
		}

		logger.info("Configuration updated via web interface. Saving current configuration state to disk.")
		configManager.saveGlobalConfig(config);
		configManager.saveCurrentState(currentState);

		if(req.body.auxName)
		{
			for(let i=0; i<req.body.auxName.length; i++)
			{
				if(
					cache.has(`/Aux_Outputs/${i+1}/Buss_Trim/name`) &&
					cache.get(`/Aux_Outputs/${i+1}/Buss_Trim/name`).args[0] != req.body.auxName[i]
				)
				{
					//store new name
					cache.get(`/Aux_Outputs/${i+1}/Buss_Trim/name`).args[0] = req.body.auxName[i];

					//let other connections know about new name
					broadcast({
							"address": `/Aux_Outputs/${i+1}/Buss_Trim/name`,
							"args": [
								req.body.auxName[i]
							]
						}
					);
				}
			}
		}

		if(req.body.channelName)
		{
			for(let i=0; i<req.body.channelName.length; i++)
			{
				if(
					cache.has(`/Input_Channels/${i+1}/Channel_Input/name`) &&
					cache.get(`/Input_Channels/${i+1}/Channel_Input/name`).args[0] != req.body.channelName[i]
				)
				{
					//store new name
					cache.get(`/Input_Channels/${i+1}/Channel_Input/name`).args[0] = req.body.channelName[i];

					//let other connections know about new name
					broadcast({
							"address": `/Input_Channels/${i+1}/Channel_Input/name`,
							"args": [
								req.body.channelName[i]
							]
						}
					);
				}
			}
		}

		refreshTrustedSources();

		//force webmixer client and admin connections to reload
		closeAllWebsocketConnections();

		if(deskChanged)
		{
			reloadFromDesk();
		}
		else if(loaded)
		{
			startPriming(); //for mixes and channels that have just been released
		}

		if(oscPortChanged)
		{
			stopOSC();
			startOSC();
		}

		if(portChanged)
		{
			closeAllWebsocketConnections();

			//close web socket server if it is running
			if(wss)
			{
				wss.close();
			}

			//close web server
			server.close();

			logger.warn(`Server port has changed. Please visit ${getServerURL()} to continue.`);

			//respond with redirection to the new port
			res.send(`<script>document.location.href="${getServerURL()}/admin";</script>`);

			startServer();
			return;
		}

		res.sendFile(__dirname + "/admin/admin.html");
	});

	//when a get request occurs in the admin area
	app.get(['/admin', '/admin.html'], (req, res) => {
		res.sendFile(__dirname + "/admin/admin.html");
	});
	app.get('/admin.js', (req, res) => {
		res.sendFile(__dirname + "/admin/admin.js");
	});
	app.get('/admin.css', (req, res) => {
		res.sendFile(__dirname + "/admin/admin.css");
	});

	//the admin page needs this token to open its web socket
	app.get('/admin/token', (req, res) => {
		res.json({ token: adminAuth.token });
	});

	//provide the current config to the admin area when it has been requested by ajax.
	app.get('/config', (req, res) => {
		if(!config.server)
		{
			config.server = {};
		}
		config.server.ip = mixServerIP;
		res.json({ ...config, adminPasswordSet: adminAuth.passwordSet });
	});

	app.get('/api/presets', (req, res) => {
		let presets = configManager.getPresets()

		res.json(presets.map(p => ({
			uuid: p.uuid,
			name: p.name,
			lastChanged: p.lastChanged
		})));
	});

	app.post('/api/presets/:uuid/load', (req, res) => {
		try {
			const { uuid } = req.params;

			if (!uuid) {
				return res.status(400).json({
					success: false,
					message: "Preset UUID is required."
				});
			}

			const preset = configManager.getPresetById(uuid);

			if (!preset) {
				return res.status(404).json({
					success: false,
					message: `Preset with ID "${uuid}" not found.`
				});
			}

			currentState = structuredClone(preset)
			configManager.saveCurrentState(currentState);
			closeAllWebsocketConnections();
			if(loaded)
			{
				startPriming();
			}

			res.json({
				success: true,
				message: `Preset "${preset.name}" loaded successfully.`,
				state: currentState
			});
		} catch (err) {
			logger.error(`Error loading preset: ${err}`);
			res.status(500).json({
				success: false,
				message: "An internal server error occurred."
			});
		}
	});

	app.post('/api/presets/save-current-state', (req, res) => {
		try {
			const { name } = req.body;

			if (!name || name.trim() === "") {
				return res.status(400).json({ success: false, message: "Preset name is required." });
			}

			const newPreset = configManager.saveCurrentStateAsPreset(currentState, name);

			res.status(201).json({
				success: true,
				message: "Preset saved successfully.",
				preset: newPreset
			});
		} catch (err) {
			if (err.code === 'PRESET_EXISTS') {
				return res.status(409).json({
					success: false,
					message: err.message
				});
			}

			logger.error(`Error saving preset: ${err}`);
			res.status(500).json({
				success: false,
				message: "An internal server error occurred."
			});
		}
	});

	app.delete('/api/presets/:uuid', (req, res) => {
		try {
			const { uuid } = req.params;
			configManager.deletePreset(uuid);

			res.json({ 
				success: true, 
				message: "Preset deleted successfully." 
			});

		} catch (err) {
			if (err.code === 'PRESET_NOT_FOUND') {
				return res.status(404).json({ 
					success: false, 
					message: err.message 
				});
			}

			logger.error("Error deleting preset:", err);
			res.status(500).json({ 
				success: false, 
				message: "Failed to delete preset." 
			});
		}
	});

	app.get('/api/presets/:uuid/download', (req, res) => {
		try {
			const { uuid } = req.params;
			const preset = configManager.getPresetById(uuid);

			if (!preset) {
				return res.status(404).json({ success: false, message: "Preset not found." });
			}

			const filename = `${preset.name.replace(/\s+/g, '_')}.json`;
			res.setHeader('Content-Type', 'application/json');
			res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

			res.send(JSON.stringify(preset, null, 4));
		} catch (err) {
			res.status(500).send("Error generating download.");
		}
	});

	//provide the current config for the auxilaries
	app.get('/aux', (req, res) => {
		let auxDetails = [];

		if(cache.has("/Console/Aux_Outputs/modes"))
		{
			let auxModes = cache.get("/Console/Aux_Outputs/modes").args;
			for(let i=0; i<auxModes.length; i++)
			{
				if(!cache.has(`/Aux_Outputs/${i+1}/Buss_Trim/name`))
				{
					continue;
				}

				let colour = generateColour(auxModes.length, i);
				let icon = "";
				if(currentState.auxes && currentState.auxes[i])
				{
					if(currentState.auxes[i].colour != undefined)
					{
						colour = currentState.auxes[i].colour;
					}
					if(currentState.auxes[i].icon != undefined)
					{
						icon = currentState.auxes[i].icon;
					}
				}
				auxDetails.push({
					"enabled": isReleased(i + 1),
					"name": cache.get(`/Aux_Outputs/${i+1}/Buss_Trim/name`).args[0],
					"colour": colour,
					"icon": icon
				});
			}
		}
		res.json(auxDetails);
	});

	//provide the current config for the channels
	app.get('/channels', (req, res) => {

		let channelDetails = [];
		if(cache.has("/Console/Input_Channels"))
		{
			for(let i=0; i<cache.get("/Console/Input_Channels").args[0]; i++)
			{
				if(!cache.has(`/Input_Channels/${i+1}/Channel_Input/name`))
				{
					continue;
				}

				let order = i + 1;
				let title = "";
				let icon = "";
				if(currentState.channels && currentState.channels[i])
				{
					if(currentState.channels[i].displayOrder != undefined)
					{
						order = currentState.channels[i].displayOrder;
					}
					if(currentState.channels[i].title != undefined)
					{
						title = currentState.channels[i].title;
					}
					if(currentState.channels[i].icon != undefined)
					{
						icon = currentState.channels[i].icon;
					}
				}
				channelDetails.push({
					"enabled": isChannelVisible(i + 1),
					"name": cache.get(`/Input_Channels/${i+1}/Channel_Input/name`).args[0],
					"order": order,
					"title": title,
					"icon": icon
				});
			}
		}
		res.json(channelDetails);
	});

	logger.info(`Web Server Ready. Please visit ${getServerURL()}/admin in a web browser to configure OSC Web Mixer.`);
}

/**
 * Get the current server url
 */
function getServerURL()
{
	let url = `http://${mixServerIP}`;
	if(config.server.port != 80)
	{
		url += ":" + config.server.port;
	}
	return url;
}

/**
 * Whether a web socket is opened by the admin page
 * @param {http.IncomingMessage} req
 */
function isAdminSocket(req)
{
	return req.url.split("?")[0] == "/admin";
}

function startWebSocketServer() {
	// Create the web socket server
	wss = new webSocket.Server({
		server: server,
		maxPayload: 4096,
		verifyClient: function(info, callback)
		{
			if(!isSameOrigin(info.req))
			{
				return callback(false, 403);
			}
			if(isAdminSocket(info.req) && !adminAuth.isValidToken(info.req.headers["sec-websocket-protocol"]))
			{
				return callback(false, 401);
			}
			callback(true);
		}
	});

	//when a webmixer user has connected
	wss.on("connection", function(socket, req)
	{
		socket.isAdmin = isAdminSocket(req);

		//the mix a musician has opened
		socket.mix = null;

		//only allow connections once everything has loaded
		if(!loaded)
		{
			socket.close();
			return;
		}

		//invalid data closes the connection, "close" below does the rest
		socket.on("error", function(err)
		{
			logger.warn("Websocket client error: " + err.message);
		});

		//save the new connection
		connections.push(socket);

		//drop it from the list as soon as it closes, rather than waiting for the
		//next broadcast to prune it
		socket.on('close', function()
		{
			connections = connections.filter(function(c) { return c !== socket; });
		});

		//drop it from the list as soon as it closes, rather than waiting for the
		//next broadcast to prune it
		socket.on('close', function()
		{
			connections = connections.filter(function(c) { return c !== socket; });
		});

		logger.debug(`New WebSocket client connected. (Total: ${connections.length})`);

		//send config for new connections
		socket.send(buildConfig(socket.isAdmin));

		//when a message has been sent from a webmixer user
		socket.on('message', function message(data)
		{
			//messages may still arrive while a connection is being closed, for example
			//after a session change. They belong to the old session or to old rights
			if(socket.readyState !== webSocket.OPEN)
			{
				return;
			}
			handleBrowserMessage(socket, data);
		});

		socket.on("close", function(code, reason) {
			connections = connections.filter(conn => conn !== socket);
			logger.debug(`Websocket client disconnected. (Total: ${connections.length})`);
		});
	});

	//when a websocket error occurs
	wss.on("error", function (err)
	{
		logger.error("wss error: " + (err && err.stack ? err.stack : err));
	});
}

/**
 * Log that a message from a browser was refused, only once per connection
 */
function refuse(socket, reason, data)
{
	const text = `Refused message from browser (${reason}): ${data}`;
	if(socket.hasRefusal)
	{
		logger.debug(text);
		return;
	}
	socket.hasRefusal = true;
	logger.warn(text);
}

/**
 * Handle a message from a browser. A browser can
 * - open a mix: {"mix": 3}
 * - ask for a level or pan: {"address": "/Input_Channels/1/Aux_Send/3/send_level/?"}
 * - change a level or pan: {"address": "/Input_Channels/1/Aux_Send/3/send_level", "args": [-6]}
 * Anything else is refused, see mayUseSend().
 * @param {WebSocket} socket
 * @param {Buffer} data
 */
function handleBrowserMessage(socket, data)
{
	let msg;
	try
	{
		msg = JSON.parse(data);
	}
	catch(e)
	{
		logger.warn("Ignoring malformed message from socket client: " + data);
		return;
	}
	logger.debug("Message recieved from websocket client: " + data);

	if(msg?.mix !== undefined)
	{
		const released = Number.isInteger(msg.mix) && isReleased(msg.mix);
		socket.mix = released ? msg.mix : null;
		if(!released)
		{
			refuse(socket, "mix is not released", data);
		}
		return;
	}

	const send = parseSend(msg?.address);
	if(!send || !mayUseSend(socket, send))
	{
		refuse(socket, "not allowed", data);
		return;
	}

	let oscMsg;
	if(send.isQuery)
	{
		oscMsg = { address: msg.address, args: [] };
	}
	else
	{
		//a value the desk hasn't told us yet is unknown, so nobody can change it
		const current = cache.get(msg.address);
		const isValid = Array.isArray(msg.args) && msg.args.length == 1 && isValidSendValue(send.parameter, msg.args[0]);
		if(!current || !isValid)
		{
			refuse(socket, current ? "invalid value" : "value is unknown", data);
			if(current)
			{
				socket.send(JSON.stringify(current));
			}
			return;
		}

		let value = msg.args[0];
		if(send.parameter == "level" && !socket.isAdmin)
		{
			//a level that is already above the limit isn't pulled down, it just can't go up
			const limit = Math.max(mixSettings[send.aux]?.maxLevel ?? 10, current.args[0]);
			if(value > limit)
			{
				value = limit;
				socket.send(JSON.stringify({ address: msg.address, args: [value] }));
			}
		}

		if(value === current.args[0])
		{
			return;
		}
		oscMsg = { address: msg.address, args: [value] };
	}

	oscMsg = processPlugins(oscMsg);
	if(oscMsg === false)
	{
		return;
	}

	//respond from cache if a value exists
	const key = oscMsg.address.slice(0,-2);
	if(oscMsg.address.endsWith("/?") && cache.has(key))
	{
		socket.send(JSON.stringify(cache.get(key)));
		return;
	}

	maybeCacheResponse(oscMsg);

	broadcast(oscMsg, socket);
}

/**
 * Write the current configuration to disk
 */
function writeConfig()
{
	let err = fs.writeFileSync('config.json', JSON.stringify(config, null, 2));
	if(err)
	{
		throw err;
	}
	logger.debug("Config Saved.");
}

/**
 * Load config from disk. If it doesn't exist then use default values.
 */
function loadConfig()
{
	if(fs.existsSync("config.json"))
	{
		return JSON.parse(
			fs.readFileSync("config.json", "utf-8")
		)
	}
	
	return {
		debug: false,
		server: {
			port: 80
		},
		osc: {
			port: 8000
		},
		desk: {
			ip: "",
			port: 9000
		},
		external: []
	};
}

let fetchTimeout = null;

/**
 * Callback to request values from the desk. Will keep trying until values have loaded.
 * It asks for the first value that is still missing, so a lost message only causes a delay.
 * @returns null
 */
function fetchValues()
{
	clearTimeout(fetchTimeout);
	if(loaded)
	{
		return;
	}

	refreshTrustedSources();

	logger.debug("Requesting values from Mixing Desk");
	loadNextRequiredParameter();

	fetchTimeout = setTimeout(fetchValues, 3000);
}

/**
 * Forget everything we know about the desk, disconnect all browsers and load again.
 * Nothing is written to the desk.
 */
function reloadFromDesk()
{
	loaded = false;
	cache.clear();
	stopPriming();
	currentSnapshot = -1;
	currentSnapshotName = "";
	closeAllWebsocketConnections();
	fetchValues();
}

const DESK_CHECK_AFTER = 2000;
const DESK_LOST_AFTER = 8000;

/**
 * When the last message from the desk arrived
 * @type {number}
 */
let lastDeskMessage = 0;

/**
 * Notice when the desk stops answering. An idle desk sends nothing, so ask it for a
 * value we already know.
 */
function checkDesk()
{
	if(!loaded)
	{
		return;
	}

	const silence = Date.now() - lastDeskMessage;
	if(silence > DESK_LOST_AFTER)
	{
		logger.warn("The mixing desk is not responding. Webmixer is locked until it answers again.");
		reloadFromDesk();
	}
	else if(silence > DESK_CHECK_AFTER)
	{
		udpPort.send({address: "/Console/Aux_Outputs/modes/?", args: []}, config.desk.ip, config.desk.port);
	}
}

/**
 * The IP addresses we accept OSC messages from => the address as entered in the admin area
 * @type {Map<string, string>}
 */
let trustedSources = new Map();

/**
 * Update the list of trusted IP addresses. The desk comes last, so it wins when an
 * external device runs on the same address.
 */
async function refreshTrustedSources()
{
	const desk = config.desk.ip;
	const hosts = [...(config.externalDevices ?? []).map((external) => external.ip), desk].filter(Boolean);
	const sources = new Map();
	for(const host of hosts)
	{
		if(net.isIPv4(host))
		{
			sources.set(host, host);
			continue;
		}
		try
		{
			sources.set((await dns.lookup(host, { family: 4 })).address, host);
		}
		catch(e)
		{
			logger.warn(`Could not find the address of "${host}".`);
		}
	}

	//ignore a slow lookup when the config has changed in the meantime
	if(desk === config.desk.ip)
	{
		trustedSources = sources;
	}
}

/**
 * IP addresses whose messages were refused, to log each of them only once
 * @type {Set<string>}
 */
const refusedSources = new Set();

/**
 * Whether an OSC message is allowed to come from this source
 * @param {object} oscMsg
 * @param {boolean} fromDesk
 */
function isAcceptable(oscMsg, fromDesk)
{
	//only the desk knows about its session and structure, others may just ask
	if(!fromDesk && oscMsg.address.startsWith("/Console/") && !oscMsg.address.endsWith("/?"))
	{
		return false;
	}

	const send = parseSend(oscMsg.address);
	if(send && !send.isQuery)
	{
		const value = oscMsg.args?.[0];
		return fromDesk ? Number.isFinite(value) : isValidSendValue(send.parameter, value);
	}
	return true;
}

/**
 * Start listening to OSC messages from the network
 */
function startOSC()
{
	udpPort = new osc.UDPPort({
		localAddress: bindAddress || "0.0.0.0",
		localPort: config.osc.port
	});

	udpPort.on("error", function (err)
	{
		exitOnWrongBindAddress(err);
		if(err.code == "EHOSTDOWN" || err.code == "EHOSTUNREACH")
		{
			logger.error(err.address + " is not responding");
			return;
		}
		if(err.code == "EADDRINUSE" || err.code == "EACCES")
		{
			//can't receive OSC without this port - retrying is pointless, so fail loudly
			logger.error("Could not open OSC port.");
			logger.error(`OSC port ${config.osc.port} is ${err.code == "EACCES" ? "not permitted" : "already in use"}. ` +
				`Close whatever is using it or change the OSC Receive Port in the admin area.`);
			process.exit(1);
		}
		logger.error("UDP error: " + (err && err.stack ? err.stack : err));
	});

	udpPort.on("message", function(oscMsg, timeTag, info)
	{
		logger.debug("Message received over UDP: " + JSON.stringify(oscMsg));

		//the address as entered in the admin area. broadcast() uses it to skip the sender
		const source = trustedSources.get(info.address);
		if(source === undefined)
		{
			if(!refusedSources.has(info.address) && refusedSources.size < 100)
			{
				refusedSources.add(info.address);
				logger.warn(`Ignoring OSC messages from ${info.address}, because it is not registered as desk or external device.`);
			}
			return;
		}

		const fromDesk = source === config.desk.ip;
		if(fromDesk)
		{
			lastDeskMessage = Date.now();
		}

		if(!isAcceptable(oscMsg, fromDesk))
		{
			logger.warn(`Ignoring invalid message from ${info.address}: ${JSON.stringify(oscMsg)}`);
			return;
		}

		//session has changed. Reload
		if(oscMsg.address == "/Console/Session/!")
		{
			reloadFromDesk();
			return;
		}

		//ignore messages that are already cached
		if(cache.has(oscMsg.address) && JSON.stringify(cache.get(oscMsg.address)) == JSON.stringify(oscMsg))
		{
			logger.debug("Message already in cache " + JSON.stringify(oscMsg));
			return;
		}

		oscMsg = processPlugins(oscMsg);
		if(oscMsg === false)
		{
			return;
		}

		//while loading only the desk can tell us its values
		if(!loaded && !fromDesk)
		{
			return;
		}

		processSnapshotMsg(oscMsg);

		maybeCacheResponse(oscMsg);

		if(!loaded)
		{
			loadNextRequiredParameter();
			return;
		}

		//respond from cache if a value exists
		const key = oscMsg.address.slice(0,-2);
		if(oscMsg.address.substr(-2) == "/?" && cache.has(key))
		{
			broadcast(cache.get(key), config.desk.ip); //the desk knows its own values
			return;
		}

		broadcast(oscMsg, source); //send to everyone except the IP that it came from
	});

	udpPort.on("ready", fetchValues);

	udpPort.open();
	logger.info("Loading values from mixing desk...");
}

/**
 * Handles Current Snapshot messages sent by the console
 * @param {object} oscMsg
 */
function processSnapshotMsg(oscMsg)
{
	if(oscMsg.address == "/Snapshots/Current_Snapshot")
	{
		currentSnapshot = oscMsg.args[0];

		//when the current snapshot has been deleted
		if(currentSnapshot < 0)
		{
			currentSnapshotName = "";
			broadcast({
				"address": "/SnapshotName",
				args: [
					currentSnapshotName
				]
			}, config.desk.ip);
			return;
		}

		//request the names for the current snapshots. We will use the response to store the snapshot name below.
		udpPort.send({address: "/Snapshots/names/?", args: []}, config.desk.ip, config.desk.port);

		return;
	}

	//rename the current snapshot
	let renameSnapshot = oscMsg.address.match(/^\/Snapshots\/Rename_Snapshot\/([0-9]+)$/);
	if(renameSnapshot !== null && renameSnapshot[1] == currentSnapshot)
	{
		currentSnapshotName = oscMsg.args[0];

		broadcast({
			"address": "/SnapshotName",
			args: [
				currentSnapshotName
			]
		}, config.desk.ip);

		return;
	}

	//if the message is the snapshot name we are waiting for
	if(oscMsg.address == "/Snapshots/name" && oscMsg.args[0] == currentSnapshot)
	{
		currentSnapshotName = oscMsg.args[oscMsg.args.length - 1];

		broadcast({
			"address": "/SnapshotName",
			args: [
				currentSnapshotName
			]
		}, config.desk.ip);
	}
}

/**
 * Close all webmixer connections
 */
function closeAllWebsocketConnections()
{
	for(let connection of connections)
	{
		connection.close();
	}
	connections = [];
}

/**
 * Broadcast an OSC message to all connections
 * @param {Object} oscMsg - the OSC message to send
 * @param {string|WebSocketConnection} source - don't broadcast to this connection
 * @returns {void}
 */
function broadcast(oscMsg, source)
{
	//notify desk
	if(config.desk.ip != source)
	{
		udpPort.send(oscMsg, config.desk.ip, config.desk.port);
		logger.debug(`Sent ${JSON.stringify(oscMsg)} to Mixing Desk (${config.desk.ip}:${config.desk.port})`);
	}

	//notify all external devices
	if(config.externalDevices)
	{
		for(let external of config.externalDevices)
		{
			if(external.broadcast && (external.loopback || external.ip != source))
			{
				udpPort.send(oscMsg, external.ip, external.port);
				logger.debug(`Sent ${JSON.stringify(oscMsg)} to External "${external.name}" (${external.ip}:${external.port})`);
			}
		}
	}

	//notify all webmixer connections
	let validConnections = [];
	connections.forEach(function(connection)
	{
		/**
		* CONNECTING = 0
		* OPEN = 1
		*/
		if(connection.readyState <= 1)
		{
			validConnections.push(connection);
			if(connection != source && mayReceive(connection, oscMsg.address))
			{
				connection.send(JSON.stringify(oscMsg));
				logger.debug(`Sent ${JSON.stringify(oscMsg)} to socket ${validConnections.length}`);
			}
		}
	});
	connections = validConnections;
}

/**
 * Stop listening to OSC messages
 */
function stopOSC()
{
	udpPort.close();
}

/**
 * Determine if we should cache the message and store it in memory.
 * @param {object} msg - the osc message to
 */
function maybeCacheResponse(msg)
{
	let matchAddresses = [
		/^\/Input_Channels\/(\d{1,3})\/Aux_Send\/(\d{1,3})\/send_level$/, //cache channel aux level
		/^\/Input_Channels\/(\d{1,3})\/Aux_Send\/(\d{1,3})\/send_pan$/, //cache channel aux pan
		/^\/Input_Channels\/(\d{1,3})\/Channel_Input\/name$/, //cache channel name
		/^\/Aux_Outputs\/([0-9]+)\/Buss_Trim\/name$/, //cache aux name
		/^\/Console\/Aux_Outputs\/modes$/, //cache aux modes (stereo or mono)
		/^\/Console\/Input_Channels$/ //cache total number of channels
	];

	for(let address of matchAddresses)
	{
		if(address.test(msg.address))
		{
			cache.set(msg.address, msg);
			logger.debug(`Cached ${JSON.stringify(msg)}`);
			return;
		}
	}
}

/**
 * Request the required parameters from the desk in order.
 * This gets called every time a mesage arrives until all the required parameters have loaded.
 */
function loadNextRequiredParameter()
{
	if(!cache.has("/Console/Input_Channels"))
	{
		//reguest channel count (amoung other things)
		udpPort.send({address: "/Console/Channels/?", args: []}, config.desk.ip, config.desk.port);
		return;
	}

	if(!cache.has("/Console/Aux_Outputs/modes"))
	{
		//request aux modes
		udpPort.send({address: "/Console/Aux_Outputs/modes/?", args: []}, config.desk.ip, config.desk.port);
		return;
	}

	//request aux names
	for(let i=1; i<=cache.get("/Console/Aux_Outputs/modes").args.length; i++)
	{
		if(!cache.has(`/Aux_Outputs/${i}/Buss_Trim/name`))
		{
			udpPort.send({address: `/Aux_Outputs/${i}/Buss_Trim/name/?`, args: []}, config.desk.ip, config.desk.port);
			return;
		}
	}

	//request channel names
	for(let i=1; i<=cache.get("/Console/Input_Channels").args[0]; i++)
	{
		if(!cache.has(`/Input_Channels/${i}/Channel_Input/name`))
		{
			udpPort.send({address: `/Input_Channels/${i}/Channel_Input/name/?`, args: []}, config.desk.ip, config.desk.port);
			return;
		}
	}

	//request current snapshot. If there is a snapshot then the index on the snapshot will be returned.
	//We can then request the name of that snapshot
	udpPort.send({address: "/Snapshots/Current_Snapshot/?", args: []}, config.desk.ip, config.desk.port);

	loaded = true;
	startPriming();
	logger.info("Loaded values from mixing desk.");
	logger.info("Webmixer ready to use.");
}

let cachePrimeInterval = null;

/**
 * Load the levels and pans of all released mixes into the cache.
 * These aren't essential to using webmixer so they can load in the background.
 */
function startPriming()
{
	stopPriming();

	let missing = [];
	for(let aux=1; aux<=cache.get("/Console/Aux_Outputs/modes").args.length; aux++)
	{
		for(let channel=1; isReleased(aux) && channel<=cache.get("/Console/Input_Channels").args[0]; channel++)
		{
			if(!isChannelVisible(channel))
			{
				continue;
			}
			missing.push(`/Input_Channels/${channel}/Aux_Send/${aux}/send_level`);
			if(isStereo(aux))
			{
				missing.push(`/Input_Channels/${channel}/Aux_Send/${aux}/send_pan`);
			}
		}
	}

	cachePrimeInterval = setInterval(function()
	{
		missing = missing.filter((address) => !cache.has(address));
		if(missing.length == 0)
		{
			stopPriming();
			logger.debug("Cache Primed");
			return;
		}

		//ask for one value at a time and put it at the end, in case the answer gets lost
		const address = missing.shift();
		missing.push(address);
		udpPort.send({address: address + "/?", args: []}, config.desk.ip, config.desk.port);
	}, 100);
}

function stopPriming()
{
	clearInterval(cachePrimeInterval);
}

/**
 * Send a OSC message to a device via UDP
 * @param {string} name - the name of the device to send to
 * @param {object} msg - the OSC message to send
 */
function sendUDP(name, msg)
{
	if(config.externalDevices)
	{
		for(let external of config.externalDevices)
		{
			if(external.name == name)
			{
				udpPort.send(msg, external.ip, external.port);
					logger.debug(`Sent ${JSON.stringify(msg)} to External "${external.name}" (${external.ip}:${external.port})`);
			}
		}
	}
}

/**
 * Processes all loaded plugins.
 * @param {Object} oscMsg
 * @return {bool|object} - false when nothing should happen after the plugins have executed or the OSC message which may have been modified.
 */
function processPlugins(oscMsg)
{
	for(const plugin of plugins)
	{
		let response = plugin.handleOSC(oscMsg, {broadcast: broadcast, cache: cache, send: sendUDP});
		if(response === false)
		{
			return false;
		}
		if(response !== undefined)
		{
			oscMsg = response;
		}
	}
	return oscMsg;
}

startServer();
startOSC();
setInterval(checkDesk, 1000);
