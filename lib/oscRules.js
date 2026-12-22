"use strict";

const SEND_ADDRESS = /^\/Input_Channels\/([1-9]\d{0,2})\/Aux_Send\/([1-9]\d{0,2})\/send_(level|pan)(\/\?)?$/;

const SEND_RANGES = {
	level: [-150, 10], //dB
	pan: [0, 1] //left to right
};

/**
 * Take the address of an aux send apart.
 * @param {string} address
 * @returns {{channel: number, aux: number, parameter: "level"|"pan", isQuery: boolean}|null} null for any other address
 */
function parseSend(address)
{
	const match = typeof address === "string" && SEND_ADDRESS.exec(address);
	return match ? {
		channel: parseInt(match[1], 10),
		aux: parseInt(match[2], 10),
		parameter: match[3],
		isQuery: match[4] !== undefined
	} : null;
}

/**
 * @param {"level"|"pan"} parameter
 * @param {any} value
 */
function isValidSendValue(parameter, value)
{
	const [min, max] = SEND_RANGES[parameter];
	return Number.isFinite(value) && value >= min && value <= max;
}

module.exports = { parseSend, isValidSendValue };
