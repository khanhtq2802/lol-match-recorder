const { app, Menu, Notification, Tray, dialog, nativeImage, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const ffmpegPath = require('ffmpeg-static');
const { Recorder } = require('./recorder.cjs');
const { connectHub } = require('./hubLink.cjs');
const { MatchWatcher } = require('./matchWatcher.cjs');
const { getSettings, updateSettings } = require('./settings.cjs');

const APP_NAME = 'LOL Match Recorder';
const TRAY_ICON = path.join(__dirname, '..', 'static', 'desktop-icon.ico');
const BITRATES = [6, 8, 12];
const AUDIO_HELPER = path.join(__dirname, '..', 'vendor', 'process-audio.exe');

/** @type {Tray | null} */
let tray = null;
/** @type {ReturnType<typeof connectHub> | null} */
let hub = null;
/** @type {Recorder} */
let recorder;
/** @type {MatchWatcher} */
let watcher;
/** @type {string[]} */
let mics = [];
let icons = { idle: null, recording: null };
let quitting = false;
// the recording is finished, the app can quit
let saved = false;

// the app icon with a red dot in the bottom right corner
function createIcons() {
	const size = 16;
	const idle = nativeImage.createFromPath(TRAY_ICON).resize({ width: size, height: size });
	const bitmap = Buffer.from(idle.toBitmap());
	const [cx, cy, r] = [11.5, 11.5, 4.5];
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
			if (d > r) continue;
			const i = (y * size + x) * 4;
			// BGRA, with a white border
			const border = d > r - 1;
			bitmap[i] = border ? 255 : 40;
			bitmap[i + 1] = border ? 255 : 40;
			bitmap[i + 2] = 255;
			bitmap[i + 3] = 255;
		}
	}
	return { idle, recording: nativeImage.createFromBitmap(bitmap, { width: size, height: size }) };
}

function notify(body, file) {
	if (!Notification.isSupported()) return;
	const notification = new Notification({ title: APP_NAME, body, icon: TRAY_ICON });
	if (file) notification.on('click', () => shell.showItemInFolder(file));
	notification.show();
}

const formatElapsed = (ms) => {
	const s = Math.floor(ms / 1000);
	const pad = (n) => String(n).padStart(2, '0');
	return s >= 3600
		? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`
		: `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
};

function statusText() {
	if (watcher.state === 'champSelect') return 'Recording champ select';
	if (watcher.state === 'inGame') return 'Recording the match';
	return getSettings().autoRecord ? 'Waiting for champ select...' : 'Auto record is off';
}

function updateTooltip() {
	if (!tray) return;
	const elapsed = recorder.recording ? ` ${formatElapsed(recorder.elapsed)}` : '';
	tray.setToolTip(`${APP_NAME} - ${statusText()}${elapsed}`);
}

// LOL Hub closes the app by starting it once more with this argument
const QUIT_ARG = '--hub-quit';

async function refreshMics() {
	mics = await recorder.listMics();
	update();
}

async function changeFolder() {
	const { canceled, filePaths } = await dialog.showOpenDialog({
		title: 'Folder for the recordings',
		defaultPath: getSettings().outputDir,
		properties: ['openDirectory', 'createDirectory']
	});
	if (canceled || !filePaths[0]) return;
	change({ outputDir: filePaths[0] });
}

function change(changes) {
	updateSettings(changes);
	update();
}

function openFolder() {
	const { outputDir } = getSettings();
	fs.mkdirSync(outputDir, { recursive: true });
	shell.openPath(outputDir);
}

// the default mic is the first one found
function currentMic() {
	const { micName } = getSettings();
	return micName && mics.includes(micName) ? micName : mics[0];
}

const bitrateLabel = (mbps) => `${mbps} Mbps (~${Math.round((mbps * 60) / 8 / 10) * 10} MB/min)`;

/** Shows the current state, in the hub or else in the tray menu */
function update() {
	updateHub();
	updateTrayMenu();
}

const NO_MIC = '';

function updateHub() {
	const settings = getSettings();
	const recording = watcher.state !== 'idle';
	hub?.show({
		status: statusText(),
		badge: recording,
		since: recording && recorder.recording ? Date.now() - recorder.elapsed : null,
		items: [
			...(recording
				? [
						{ type: 'action', id: 'stopAndKeep', label: 'Stop and keep the recording' },
						{ type: 'action', id: 'discard', label: 'Stop and delete the recording' }
				  ]
				: []),
			{ type: 'toggle', id: 'autoRecord', label: 'Auto record', value: settings.autoRecord },
			{
				type: 'choice',
				id: 'mic',
				label: 'Microphone',
				value: settings.micEnabled ? currentMic() ?? NO_MIC : NO_MIC,
				options: [
					{ value: NO_MIC, label: 'No microphone' },
					...mics.map((name) => ({ value: name, label: name }))
				]
			},
			{ type: 'action', id: 'refreshMics', label: 'Refresh the microphones' },
			{
				type: 'toggle',
				id: 'discordEnabled',
				label: 'Record Discord voice chat',
				hint: 'From the next recording on. Tell the people you record.',
				value: settings.discordEnabled
			},
			{
				type: 'choice',
				id: 'bitrateMbps',
				label: 'Quality',
				value: settings.bitrateMbps,
				options: BITRATES.map((mbps) => ({ value: mbps, label: bitrateLabel(mbps) }))
			},
			{ type: 'folder', id: 'outputDir', label: 'Recordings folder', value: settings.outputDir },
			{ type: 'action', id: 'openFolder', label: 'Open the recordings folder' },
			{ type: 'text', label: `Encoder: ${recorder.encoder?.name ?? 'detecting...'}` }
		]
	});
}

/** The user changed something in the hub */
function onHubSet(id, value) {
	if (id === 'stopAndKeep') watcher.stopAndKeep();
	else if (id === 'discard') watcher.discard();
	else if (id === 'refreshMics') refreshMics();
	else if (id === 'openFolder') openFolder();
	else if (id === 'autoRecord' || id === 'discordEnabled') change({ [id]: value === true });
	else if (id === 'bitrateMbps' && BITRATES.includes(value)) change({ bitrateMbps: value });
	else if (id === 'outputDir' && typeof value === 'string' && path.isAbsolute(value)) {
		change({ outputDir: value });
	} else if (id === 'mic' && value === NO_MIC) change({ micEnabled: false });
	else if (id === 'mic' && mics.includes(value)) change({ micEnabled: true, micName: value });
}

function showTray(visible) {
	if (visible && !tray) {
		tray = new Tray(icons.idle);
		tray.on('click', () => tray?.popUpContextMenu());
		updateTrayMenu();
	} else if (!visible && tray) {
		tray.destroy();
		tray = null;
	}
}

function updateTrayMenu() {
	if (!tray) return;
	const settings = getSettings();
	const recording = watcher.state !== 'idle';
	const mic = currentMic();

	tray.setImage(recording ? icons.recording : icons.idle);
	updateTooltip();
	tray.setContextMenu(
		Menu.buildFromTemplate([
			{ label: `${recording ? '● ' : ''}${statusText()}`, enabled: false },
			{ label: `Encoder: ${recorder.encoder?.name ?? 'detecting...'}`, enabled: false },
			...(recording
				? [
						{ type: 'separator' },
						{ label: 'Stop and keep the recording', click: () => watcher.stopAndKeep() },
						{ label: 'Stop and delete the recording', click: () => watcher.discard() }
				  ]
				: []),
			{ type: 'separator' },
			{
				label: 'Auto record',
				type: 'checkbox',
				checked: settings.autoRecord,
				click: (item) => {
					change({ autoRecord: item.checked });
				}
			},
			{
				label: 'Microphone',
				submenu: [
					{
						label: 'No microphone',
						type: 'radio',
						checked: !settings.micEnabled,
						click: () => {
							change({ micEnabled: false });
						}
					},
					...mics.map((name) => ({
						label: name,
						type: 'radio',
						checked: settings.micEnabled && name === mic,
						click: () => {
							change({ micEnabled: true, micName: name });
						}
					})),
					{ type: 'separator' },
					{ label: 'Refresh the list', click: refreshMics }
				]
			},
			{
				label: 'Record Discord voice chat',
				type: 'checkbox',
				checked: settings.discordEnabled,
				click: (item) => {
					change({ discordEnabled: item.checked });
				}
			},
			{
				label: 'Quality',
				submenu: BITRATES.map((mbps) => ({
					label: bitrateLabel(mbps),
					type: 'radio',
					checked: settings.bitrateMbps === mbps,
					click: () => {
						change({ bitrateMbps: mbps });
					}
				}))
			},
			{ type: 'separator' },
			{ label: 'Open the recordings folder', click: openFolder },
			{ label: `Change the folder... (${settings.outputDir})`, click: changeFolder },
			{ type: 'separator' },
			{ label: 'Quit', click: () => app.quit() }
		])
	);
}

// with the argument the first instance quits, or this one when no other is running
if (!app.requestSingleInstanceLock() || process.argv.includes(QUIT_ARG)) {
	app.quit();
} else {
	app.on('second-instance', (_event, argv) => {
		if (argv.includes(QUIT_ARG)) app.quit();
	});
	app.whenReady().then(() => {
		app.setAppUserModelId(APP_NAME);
		recorder = new Recorder({
			// the packaged app keeps node_modules unpacked (no asar)
			ffmpegPath,
			helperPath: AUDIO_HELPER,
			logFile: path.join(app.getPath('userData'), 'ffmpeg-last.log')
		});
		watcher = new MatchWatcher({ recorder, getSettings });

		icons = createIcons();
		hub = connectHub({ onSet: onHubSet, onChange: (connected) => showTray(!connected) });
		update();

		watcher.on('change', update);
		watcher.on('saved', (file) => notify(`Saved ${path.basename(file)}`, file));
		watcher.on('discarded', (reason) => {
			if (reason === 'dodge') notify('Champ select ended without a match, recording deleted');
		});
		watcher.on('error', (error) => notify(`Recording failed: ${error?.message ?? error}`));
		setInterval(updateTooltip, 1000);

		recorder
			.probeEncoder()
			.catch((error) => notify(error.message))
			.finally(update);
		refreshMics();
		watcher.start();
	});

	// finish the file before quitting, also when asked to quit again meanwhile
	app.on('before-quit', (event) => {
		if (saved || !watcher || (!quitting && watcher.state === 'idle')) return;
		event.preventDefault();
		if (quitting) return;
		quitting = true;
		watcher.stopAndKeep().finally(() => {
			saved = true;
			app.quit();
		});
	});

	// tray only, no windows
	app.on('window-all-closed', () => {});
}
