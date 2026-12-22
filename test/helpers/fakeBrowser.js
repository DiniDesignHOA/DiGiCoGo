"use strict";

/**
 * Runs web/mixer.js with just enough of a browser to test what it sends.
 */

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

class FakeElement
{
	constructor(tag)
	{
		this.nodeName = tag.toUpperCase();
		this.children = [];
		//like in a browser, every value becomes text
		this.dataset = new Proxy({}, { set: (data, key, value) => { data[key] = String(value); return true; } });
		this.className = "";
		this.listeners = {};
		this.style = { setProperty() {} };
		const classes = () => this.className.split(" ").filter(Boolean);
		this.classList = {
			contains: (name) => classes().includes(name),
			add: (name) => { this.className = [...classes(), name].join(" "); },
			remove: (name) => { this.className = classes().filter((c) => c !== name).join(" "); }
		};
	}
	appendChild(child) { child.parentNode = this; this.children.push(child); }
	set innerHTML(html) { this.children = []; this.selected = undefined; }
	addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
	dispatchEvent(event)
	{
		event.target ??= this;
		event.preventDefault = event.stopImmediatePropagation = () => {};
		for(const listener of this.listeners[event.type] ?? [])
		{
			listener.call(this, event);
		}
	}
	getElementsByTagName(tag) { return this.all().filter((el) => el.nodeName === tag.toUpperCase()); }
	all() { return this.children.flatMap((child) => child instanceof FakeElement ? [child, ...child.all()] : []); }
	//for <select>
	get options() { return this.children; }
	get selectedIndex()
	{
		return this.selected ?? (this.children.length ? 0 : -1);
	}
	set value(value)
	{
		if(this.nodeName === "SELECT") { this.selected = this.children.findIndex((option) => option.value == value); }
		else { this.stored = this.nodeName === "INPUT" ? String(value) : value; }
	}
	get value() { return this.nodeName === "SELECT" ? String(this.children[this.selectedIndex]?.value) : this.stored; }
}

/**
 * Open the page.
 * @returns page.receive() passes on a message from the server, page.sent has all messages to it
 */
function openMixer()
{
	const byId = {}, stored = {}, sockets = [];
	for(const id of ["channels", "panning", "auxiliaries", "snapshot"])
	{
		byId[id] = new FakeElement("div");
	}
	byId.aux = new FakeElement("select");
	byId.aux.previousElementSibling = new FakeElement("span");
	byId.aux.previousElementSibling.previousElementSibling = new FakeElement("img");
	byId.panning.parentNode = new FakeElement("label");

	const document = new FakeElement("document");
	const withClass = (name) => byId.channels.all().filter((el) => el.classList.contains(name));
	Object.assign(document, {
		body: new FakeElement("body"),
		location: { host: "mixer" },
		getElementById: (id) => byId[id],
		createElement: (tag) => new FakeElement(tag),
		createTextNode: (text) => ({ nodeValue: text }),
		getElementsByClassName: withClass,
		querySelectorAll: (selector) => selector.split(",").flatMap((part) => withClass(part.trim().slice(1)))
	});

	class WebSocket
	{
		static OPEN = 1;
		readyState = 1;
		sent = [];
		constructor() { sockets.push(this); }
		send(text) { this.sent.push(JSON.parse(text)); }
		close() {}
	}

	vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "..", "web", "mixer.js"), "utf-8"), {
		document, WebSocket,
		Event: class { constructor(type) { this.type = type; } },
		localStorage: {
			getItem: (key) => stored[key] ?? null,
			setItem: (key, value) => { stored[key] = String(value); },
			removeItem: (key) => { delete stored[key]; }
		},
		setTimeout: () => 0,
		clearTimeout() {}
	});
	document.dispatchEvent({ type: "DOMContentLoaded" });

	const [socket] = sockets;
	return {
		sent: socket.sent,
		stored,
		auxiliaries: byId.auxiliaries,
		receive: (msg) => socket.onmessage({ data: JSON.stringify(msg) }),
		selectMix(aux)
		{
			byId.aux.value = aux;
			byId.aux.dispatchEvent({ type: "change" });
		},
		slider: (type, channel) => withClass(type === "level" ? "volumeInput" : "panInput").find((el) => el.dataset.channel == channel)
	};
}

module.exports = { openMixer };
