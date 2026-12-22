"use strict";

const crypto = require("crypto");

/**
 * Compare two secrets without revealing through timing where they differ.
 */
function safeEqual(a, b)
{
	const bufA = Buffer.from(a), bufB = Buffer.from(b);
	return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Whether a request comes from our own pages. Browsers name the website a request comes
 * from, so other websites can't use a device in this network to control webmixer.
 * Programs that aren't browsers send no origin.
 * @param {import('http').IncomingMessage} req
 */
function isSameOrigin(req)
{
	const origin = req.headers.origin;
	if(origin === undefined)
	{
		return true;
	}
	try
	{
		return new URL(origin).host === req.headers.host;
	}
	catch(e)
	{
		return false;
	}
}

/**
 * Optionally protects the admin area with HTTP Basic Auth.
 *
 * Auth is opt-in: if ADMIN_PASSWORD is not set, the middleware calls next() immediately,
 * preserving the unauthenticated behaviour that trusted-LAN deployments rely on by default.
 *
 * Browsers can't be relied on to send Basic Auth when opening a WebSocket. The admin page
 * therefore requests the token through a protected route and passes it on when connecting.
 * @param {NodeJS.ProcessEnv} env
 */
function createAdminAuth(env = process.env)
{
	const expectedPass = env.ADMIN_PASSWORD;
	const expectedUser = env.ADMIN_USER || "admin";

	const token = crypto.randomBytes(32).toString("hex");

	function requireAdminAuth(req, res, next)
	{
		if(!expectedPass)
		{
			return next();
		}

		const header = req.headers.authorization || "";
		const [scheme, encoded] = header.split(" ");
		let user = "", pass = "";
		if(scheme === "Basic" && encoded)
		{
			const decoded = Buffer.from(encoded, "base64").toString("utf-8");
			const sep = decoded.indexOf(":");
			user = decoded.slice(0, sep);
			pass = decoded.slice(sep + 1);
		}

		const userOk = safeEqual(user, expectedUser);
		const passOk = safeEqual(pass, expectedPass);

		if(!userOk || !passOk)
		{
			res.set("WWW-Authenticate", "Basic realm=\"Admin\"");
			return res.status(401).send("Unauthorized");
		}

		next();
	}

	return {
		middleware: requireAdminAuth,
		passwordSet: Boolean(expectedPass),
		token,
		isValidToken: (candidate) => typeof candidate === "string" && safeEqual(candidate, token)
	};
}

module.exports = { createAdminAuth, isSameOrigin };
