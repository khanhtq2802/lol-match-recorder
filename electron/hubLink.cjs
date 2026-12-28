// The connection to LOL Hub, which then shows the status and the settings of this app instead of a
// tray icon of its own. The hub starts the app with the name of its pipe in the environment. The
// messages are JSON, one per line.
// This file is the same in every app of the hub.
const net = require('node:net');

const RETRY_INTERVAL = 1000;
// long enough for the hub to update itself, which ends the connection for a moment
const LOST_AFTER = 30000;

/**
 * @param {{
 *   onSet: (id: string, value: any) => void,
 *   onChange: (connected: boolean) => void
 * }} options onSet: the user changed a setting or clicked an action in the hub.
 * onChange(false): there is no hub (any more), the app needs its own tray icon.
 */
function connectHub({ onSet, onChange }) {
	const { LOL_HUB_PIPE: pipe, LOL_HUB_APP: app } = process.env;
	if (!pipe || !app) {
		onChange(false);
		return { connected: () => false, show() {}, open() {} };
	}

	/** @type {net.Socket | null} the connected socket */
	let socket = null;
	let panel = null;
	let lostTimer = null;
	const send = (message) => socket?.write(`${JSON.stringify(message)}\n`);
	const waitForHub = () => {
		lostTimer ??= setTimeout(() => onChange(false), LOST_AFTER);
	};

	function connect() {
		const current = net.connect(pipe);
		let buffer = '';
		current.setEncoding('utf8');
		current.on('connect', () => {
			clearTimeout(lostTimer);
			lostTimer = null;
			socket = current;
			send({ type: 'hello', app });
			if (panel) send({ type: 'panel', panel });
			onChange(true);
		});
		current.on('data', (chunk) => {
			const lines = (buffer + chunk).split('\n');
			buffer = lines.pop();
			for (const line of lines) {
				let message;
				try {
					message = JSON.parse(line);
				} catch {
					continue;
				}
				if (message?.type === 'set') onSet(message.id, message.value);
			}
		});
		current.on('error', () => {});
		current.on('close', () => {
			if (socket === current) socket = null;
			waitForHub();
			setTimeout(connect, RETRY_INTERVAL);
		});
	}
	waitForHub();
	connect();

	return {
		connected: () => socket !== null,
		/** What the hub shows of the app, see "Settings in the hub" in the README of the hub */
		show(next) {
			if (JSON.stringify(next) === JSON.stringify(panel)) return;
			panel = next;
			send({ type: 'panel', panel });
		},
		/** Opens the settings of the app in the window of the hub */
		open: () => send({ type: 'open' })
	};
}

module.exports = { connectHub };
