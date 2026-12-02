'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { tfa3250 } = require('../node_modules/protocols/tfa');

const prefix = '1010101000000';
const frame191 = prefix + '010101100110' + '00111110';
const frame200 = prefix + '010101111000' + '00110000';
const payload = bits => Array.from(bits, Number);

test('decodes matching repeated captures at two temperatures', () => {
	const signal = new tfa3250();
	assert.ok(signal.parse(payload(frame191)) instanceof Error);
	assert.deepEqual(signal.parse(payload(frame191)), {
		id: parseInt(prefix, 2).toString(),
		data: { temperature: 19.1 }
	});
	assert.ok(signal.parse(payload(frame200)) instanceof Error);
	assert.deepEqual(signal.parse(payload(frame200.slice(0, 32))), {
		id: parseInt(prefix, 2).toString(),
		data: { temperature: 20 }
	});
});

test('matches the sensor display for a 12.0 °C reading', () => {
	const signal = new tfa3250();
	const frame = payload(prefix + '010011011001' + '00001110');
	assert.ok(signal.parse(frame) instanceof Error);
	assert.deepEqual(signal.parse(frame), {
		id: parseInt(prefix, 2).toString(),
		data: { temperature: 12 }
	});
});

test('reports observed channels without changing the existing sensor IDs', () => {
	const capturedFrame = '001100101101001010110011000111110';
	for (const [bits, channel] of [['01', 1], ['10', 2], ['11', 3], ['00', undefined]]) {
		const frame = capturedFrame.slice(0, 10) + bits + capturedFrame.slice(12);
		const signal = new tfa3250();
		assert.ok(signal.parse(payload(frame)) instanceof Error);
		const result = signal.parse(payload(frame));
		assert.equal(result.id, parseInt(frame.slice(0, 13), 2).toString());
		assert.equal(result.channel, channel);
		assert.equal(result.data.temperature, 19.1);
	}
});

test('queues a validated sensor update only after a repeated frame', () => {
	const signal = new tfa3250();
	assert.equal(signal.parser(payload(frame191)), 0);
	assert.equal(signal.parser(payload(frame191)), 1);
	const result = signal.getResult();
	assert.equal(result.valid, true);
	assert.equal(result.protocol, 'tfa3250');
	assert.equal(result.id, parseInt(prefix, 2).toString());
	assert.deepEqual(result.data, { temperature: 19.1 });
});

test('accepts the sensor temperature limits and rejects values outside them', () => {
	for (const temperature of [-40.1, -40, 60, 60.1]) {
		const signal = new tfa3250();
		const encoded = Math.round((temperature + 50) * 10).toString(2).padStart(11, '0');
		const frame = payload(prefix + encoded + '00000000');
		assert.ok(signal.parse(frame) instanceof Error);
		const result = signal.parse(frame);
		if (temperature < -40 || temperature > 60) {
			assert.ok(result instanceof Error);
		} else {
			assert.equal(result.data.temperature, temperature);
		}
	}
});

test('rejects invalid, nonmatching and stale frames', () => {
	const signal = new tfa3250();
	assert.ok(signal.parse(payload(frame191.slice(0, 31))) instanceof Error);
	assert.ok(signal.parse(payload(frame191)) instanceof Error);
	assert.ok(signal.parse(payload(frame200)) instanceof Error);
	signal.lastFrameTime -= 501;
	assert.ok(signal.parse(payload(frame200)) instanceof Error);
	assert.ok(signal.parse(payload(prefix + '111111111111' + '00000000')) instanceof Error);
});
