'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const EventEmitter = require('node:events');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadSettings(savedProtocols, statistics = {}, earlyEvent = false) {
	const html = fs.readFileSync(path.join(__dirname, '..', 'settings', 'index.html'), 'utf8');
	const script = html.match(/<script>\s*(angular\.module[\s\S]*?)<\/script>/)[1];
	let controller;
	const module = {
		directive() { return this; },
		controller(name, definition) {
			controller = definition[definition.length - 1];
			return this;
		}
	};
	vm.runInNewContext(script, {
		angular: { module: () => module },
		__: key => key
	});

	const handlers = {};
	const scope = {
		$on(name, callback) { handlers[name] = callback; },
		$apply(callback) { if (callback) callback(); }
	};
	const saved = {};
	const events = {};
	const homey = {
		__: key => key,
		on(name, callback) { events[name] = callback; },
		ready() {},
		get(key, callback) {
			callback(null, key === 'protocols' ? savedProtocols : null);
		},
		api(method, endpoint, body, callback) {
			const protocols = {
				tfa: { id: 'tfa', name: 'TFA' },
				tfa3250: { id: 'tfa3250', name: 'TFA' },
				upm: { id: 'upm', name: 'UPM' }
			};
			if (endpoint === '/getSensors/' && earlyEvent) {
				events.stats_update({ protocol: 'tfa', stats: { total: 1, ok: '0%', okCount: 0 } });
			}
			callback(null, endpoint === '/getProtocols/' ? protocols : endpoint === '/getStatistics/' ? statistics : {});
		},
		set(key, value) { saved[key] = value; }
	};
	controller(scope, () => {});
	handlers.ready(null, homey);
	return { scope, saved, events };
}

test('handles TFA statistics arriving before the protocol list', () => {
	assert.doesNotThrow(() => loadSettings({}, {}, true));
});

test('combines exact receiver counts into one weighted success rate', () => {
	const { scope, events } = loadSettings({}, {
		tfa: { enabled: true, stats: { total: 200, ok: '1%', okCount: 1 } },
		tfa3250: { enabled: true, stats: { total: 100, ok: '0%', okCount: 0 } }
	});
	assert.equal(scope.tfaStats.total, 300);
	assert.equal(scope.tfaStats.ok, '0%');

	events.stats_update({ protocol: 'tfa3250', stats: { total: 5, ok: '80%', okCount: 4 } });
	assert.equal(scope.tfaStats.total, 205);
	assert.equal(scope.tfaStats.ok, '2%');
});

test('combines a single active receiver including zero hits', () => {
	const { scope } = loadSettings({}, {
		tfa3250: { enabled: true, stats: { total: 0, ok: '0%', okCount: 0 } }
	});
	assert.equal(scope.tfaStats.total, 0);
	assert.equal(scope.tfaStats.ok, '0%');
});

test('preserves mixed legacy settings until the TFA switch is changed', () => {
	for (const [oldTfa, newTfa] of [[true, false], [false, true]]) {
		const { scope, saved } = loadSettings({
			tfa: { watching: oldTfa },
			tfa3250: { watching: newTfa },
			upm: { watching: true }
		});
		assert.equal(scope.tfaSelection.mixed, true);
		scope.appSettingSave();
		assert.equal(saved.protocols.tfa.watching, oldTfa);
		assert.equal(saved.protocols.tfa3250.watching, newTfa);
		assert.equal(saved.protocols.upm.watching, true);

		scope.tfaSelection.watching = true;
		scope.setTfaWatching();
		scope.appSettingSave();
		assert.equal(scope.tfaSelection.mixed, false);
		assert.equal(saved.protocols.tfa.watching, true);
		assert.equal(saved.protocols.tfa3250.watching, true);

		scope.tfaSelection.watching = false;
		scope.setTfaWatching();
		scope.appSettingSave();
		assert.equal(saved.protocols.tfa.watching, false);
		assert.equal(saved.protocols.tfa3250.watching, false);
		assert.equal(saved.protocols.upm.watching, true);
	}
});

test('initializes the TFA switch from both existing receiver settings', () => {
	for (const watching of [false, true]) {
		const { scope } = loadSettings({
			tfa: { watching },
			tfa3250: { watching }
		});
		assert.equal(scope.tfaSelection.watching, watching);
		assert.equal(scope.tfaSelection.mixed, false);
	}
});

test('preserves older settings without a TFA 30.3250 entry', () => {
	const { scope, saved } = loadSettings({ tfa: { watching: true } });
	assert.equal(scope.tfaSelection.mixed, true);
	scope.appSettingSave();
	assert.equal(saved.protocols.tfa.watching, true);
	assert.equal(saved.protocols.tfa3250.watching, undefined);
});

test('activates and decodes both TFA receivers independently', async () => {
	const source = fs.readFileSync(path.join(__dirname, '..', 'drivers', 'sensor', 'driver.js'), 'utf8');
	const factory = vm.runInThisContext(`(function(require, module, exports) { ${source}\n})`);
	const driverModule = { exports: {} };
	const localRequire = id => {
		if (id === 'homey') return { Driver: class {} };
		if (id === 'protocols') return require('../node_modules/protocols');
		if (id === 'utils') return require('../node_modules/utils');
		if (id === '../sensor/device.js') return class {};
		return require(id);
	};
	factory(localRequire, driverModule, driverModule.exports);

	const settings = new EventEmitter();
	let protocols = { tfa: { watching: true }, tfa3250: { watching: false } };
	settings.get = key => key === 'protocols' ? protocols : null;
	const receivers = {};
	const updates = [];
	const driver = new driverModule.exports();
	driver.log = () => {};
	driver.homey = {
		settings,
		i18n: { getLanguage: () => 'en' },
		clock: { getTimezone: () => 'UTC' },
		api: { realtime(name, value) { if (name === 'stats_update') updates.push(value); } },
		drivers: { getDriver: () => driver },
		setInterval() {},
		rf: {
			getSignal433(name) {
				const receiver = new EventEmitter();
				receiver.enableRX = () => Promise.resolve();
				receiver.disableRX = () => {};
				receivers[name] = receiver;
				return receiver;
			}
		}
	};
	driver.onInit();
	await Promise.resolve();
	assert.ok(receivers.TFA);
	assert.equal(receivers.TFA3250, undefined);
	protocols = { tfa: { watching: true }, tfa3250: { watching: true } };
	settings.emit('set', 'protocols');
	await Promise.resolve();
	assert.ok(receivers.TFA3250);

	const originalFrame = Array.from('0000101111010000110000111010', Number);
	const newFrame = Array.from('001100101101001010110011000111110', Number);
	const newId = parseInt('0011001011010', 2).toString();
	const deviceId = `tfa3250:${newId}:0`;
	let reportedChannel;
	driver.helper.Devices.set(deviceId, { getName: () => 'Paired sensor' });
	driver.helper.on(`update:${deviceId}`, (when, whenUTC, channel) => { reportedChannel = channel; });
	receivers.TFA.emit('payload', originalFrame);
	receivers.TFA3250.emit('payload', newFrame);
	assert.equal(updates.at(-1).stats.total, 1);
	assert.equal(updates.at(-1).stats.okCount, 0);
	receivers.TFA3250.emit('payload', newFrame);
	assert.equal(updates.at(-1).stats.okCount, 1);
	const sensors = driver.helper.getAllSensors();
	const original = sensors.find(sensor => sensor.id === '189');
	const added = sensors.find(sensor => sensor.id === newId);
	assert.equal(original.protocol, 'TFA');
	assert.equal(original.data.temperature, 19.5);
	assert.equal(added.protocol, 'TFA');
	assert.equal(added.data.temperature, 19.1);
	assert.equal(added.channel, '1');
	assert.equal(added.paired, true);
	assert.equal(reportedChannel, 1);
	const pairable = driver.helper.getSensors('T').find(sensor => sensor.data.id === deviceId);
	assert.equal(pairable.settings.channel, '1');
	assert.ok(driver.helper.Sensors.has('tfa:189:2'));
	assert.ok(driver.helper.Sensors.has(deviceId));
	const utils = require('../node_modules/utils');
	assert.equal(utils.WeatherSignal.get('tfa').getStatistics().total, 1);
	assert.equal(utils.WeatherSignal.get('tfa').getStatistics().okCount, 1);

	protocols = { tfa: { watching: false }, tfa3250: { watching: false } };
	settings.emit('set', 'protocols');
	assert.equal(driver.helper.signals.tfa, undefined);
	assert.equal(driver.helper.signals.tfa3250, undefined);
	protocols = { tfa: { watching: true }, tfa3250: { watching: true } };
	settings.emit('set', 'protocols');
	await Promise.resolve();
	receivers.TFA3250.emit('payload', newFrame);
	assert.equal(updates.at(-1).stats.total, 1);
	assert.equal(updates.at(-1).stats.okCount, 0);
});

test('updates the channel label on an already paired TFA 30.3250 device', async () => {
	const source = fs.readFileSync(path.join(__dirname, '..', 'drivers', 'sensor', 'device.js'), 'utf8');
	const factory = vm.runInThisContext(`(function(require, module, exports) { ${source}\n})`);
	const deviceModule = { exports: {} };
	factory(id => id === 'homey' ? { Device: class {} } : require(id), deviceModule, deviceModule.exports);

	const helper = new EventEmitter();
	helper.Devices = new Map();
	helper.getSensorValues = () => [];
	const device = new deviceModule.exports();
	const deviceSettings = { id: '1626', channel: '-' };
	const writes = [];
	device.homey = { drivers: { getDriver: () => ({ helper }) } };
	device.getData = () => ({ id: 'tfa3250:1626:0' });
	device.getStoreValue = () => undefined;
	device.getSetting = key => deviceSettings[key];
	device.getAvailable = () => true;
	device.log = () => {};
	device.setAvailable = async () => {};
	device.setSettings = async settings => { writes.push(settings); Object.assign(deviceSettings, settings); };
	device.setStoreValue = async () => {};
	device.onInit();

	helper.emit('update:tfa3250:1626:0', 'now', new Date(), 1);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(deviceSettings.channel, '1');
	assert.equal(writes[0].channel, '1');
	helper.emit('update:tfa3250:1626:0', 'later', new Date(), 1);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(Object.hasOwn(writes[1], 'channel'), false);
});
