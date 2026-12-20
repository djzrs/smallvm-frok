// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
//
// Copyright 2026 John Maloney, Bernat Romagosa, and Jens Mönig

// webUSBBridges.js - Serial ports over WebUSB for CH340 and CP210x USB-serial bridge chips
// Sam McHardy, December 2026

// Most classic ESP32 and ESP8266 boards use one of these chips instead of USB CDC, so the
// polyfill in webUSBSerial.js cannot talk to them. Each port here has the same API as a
// Web Serial SerialPort. The chips' request codes are those the Linux drivers use (ch341.c, cp210x.c).

'use strict';

var webUSBBridges = (function () {

const kReadSize = 4096; // many packets per read: the chips' buffers overflow between reads of one packet

class BridgePort {
	constructor(device) {
		this.device_ = device;
		this.readable_ = null;
		this.writable_ = null;
		this.signals_ = { dataTerminalReady: false, requestToSend: false };
		const iface = device.configurations[0].interfaces[0];
		this.interfaceNumber_ = iface.interfaceNumber;
		const endpoints = iface.alternates[0].endpoints;
		this.inEndpoint_ = endpoints.find((e) => (e.direction === 'in') && (e.type === 'bulk'));
		this.outEndpoint_ = endpoints.find((e) => (e.direction === 'out') && (e.type === 'bulk'));
	}

	async open(options) {
		try {
			await this.device_.open();
			if (this.device_.configuration === null) await this.device_.selectConfiguration(1);
			await this.device_.claimInterface(this.interfaceNumber_);
			await this.configure(options.baudRate);
			await this.setSignals({ dataTerminalReady: true, requestToSend: true }); // as desktop browsers do
		} catch (error) {
			if (this.device_.opened) await this.device_.close();
			throw new Error('Error setting up device: ' + error.toString());
		}
	}

	async setSignals(signals) {
		// Both lines go out in one request, so a board's reset circuit never sees one change first.
		const dtr = signals.dataTerminalReady ?? signals.dtr;
		const rts = signals.requestToSend ?? signals.rts;
		if (dtr !== undefined) this.signals_.dataTerminalReady = dtr;
		if (rts !== undefined) this.signals_.requestToSend = rts;
		await this.writeSignals(this.signals_.dataTerminalReady, this.signals_.requestToSend);
	}

	get readable() {
		if (!this.readable_ && this.device_.opened) {
			const device = this.device_, endpoint = this.inEndpoint_;
			this.readable_ = new ReadableStream({
				pull: async (controller) => {
					try {
						while (true) {
							const result = await device.transferIn(endpoint.endpointNumber, kReadSize);
							if (result.status !== 'ok') {
								controller.error(`USB error: ${result.status}`);
								this.readable_ = null;
								return;
							}
							if (result.data && (result.data.byteLength > 0)) {
								controller.enqueue(new Uint8Array(
									result.data.buffer, result.data.byteOffset, result.data.byteLength));
								return;
							}
							// zero-length packet: read again
						}
					} catch (error) {
						controller.error(error.toString());
						this.readable_ = null;
					}
				},
			});
		}
		return this.readable_;
	}

	get writable() {
		if (!this.writable_ && this.device_.opened) {
			const device = this.device_, endpoint = this.outEndpoint_;
			this.writable_ = new WritableStream({
				write: async (chunk, controller) => {
					try {
						const result = await device.transferOut(endpoint.endpointNumber, chunk);
						if (result.status !== 'ok') {
							controller.error(result.status);
							this.writable_ = null;
						}
					} catch (error) {
						controller.error(error.toString());
						this.writable_ = null;
					}
				},
			});
		}
		return this.writable_;
	}

	async close() {
		const promises = [];
		if (this.readable_) promises.push(this.readable_.cancel());
		if (this.writable_) promises.push(this.writable_.abort());
		await Promise.all(promises);
		this.readable_ = null;
		this.writable_ = null;
		if (this.device_.opened) {
			await this.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => {});
			await this.closeChip().catch(() => {});
			await this.device_.close();
		}
	}

	async closeChip() {}

	async forget() {
		return this.device_.forget();
	}

	getInfo() {
		return { usbVendorId: this.device_.vendorId, usbProductId: this.device_.productId };
	}
}

// --- CH340 / CH341 ---

// Prescaler and divisor register values for the chip's 48 MHz clock, from the chip's
// table of standard rates (bit 7, short packets, is added separately).
const kCH340BaudRegisters = {
	2400: 0xD901, 4800: 0x6402, 9600: 0xB202, 19200: 0xD902, 38400: 0x6403,
	57600: 0x9803, 115200: 0xCC03, 230400: 0xE603, 460800: 0xF303, 921600: 0xF307,
};

class CH340Port extends BridgePort {
	async vendorOut(request, value, index) {
		const result = await this.device_.controlTransferOut({
			requestType: 'vendor', recipient: 'device', request, value, index });
		if (result.status !== 'ok') throw new Error(`CH340 request 0x${request.toString(16)}: ${result.status}`);
	}

	async configure(baud) {
		const divisor = kCH340BaudRegisters[baud];
		if (divisor === undefined) throw new RangeError('unsupported baud rate: ' + baud);
		const version = await this.device_.controlTransferIn({
			requestType: 'vendor', recipient: 'device', request: 0x5F, value: 0, index: 0 }, 2);
		const chipVersion = (version.data && (version.data.byteLength > 0)) ? version.data.getUint8(0) : 0;
		await this.vendorOut(0xA1, 0, 0); // serial init
		// Bit 7 makes the chip send short packets instead of waiting for a full one;
		// version 0x27 and older appear to treat it as inverted.
		await this.vendorOut(0x9A, 0x1312, divisor | ((chipVersion > 0x27) ? 0x80 : 0)); // prescaler and divisor
		// Versions before 0x30 keep line control in other registers, already 8N1.
		if (chipVersion >= 0x30) await this.vendorOut(0x9A, 0x2518, 0xC3); // line control: rx and tx on, 8N1
	}

	writeSignals(dtr, rts) {
		const bits = (dtr ? 0x20 : 0) | (rts ? 0x40 : 0);
		return this.vendorOut(0xA4, (~bits) & 0xFFFF, 0); // the chip takes the modem lines inverted
	}
}

// --- CP210x ---

class CP210xPort extends BridgePort {
	async interfaceOut(request, value, data) {
		const result = await this.device_.controlTransferOut({
			requestType: 'vendor', recipient: 'interface', request, value, index: this.interfaceNumber_ }, data);
		if (result.status !== 'ok') throw new Error(`CP210x request 0x${request.toString(16)}: ${result.status}`);
	}

	async configure(baud) {
		await this.interfaceOut(0x00, 0x0001); // enable the UART
		const baudBytes = new DataView(new ArrayBuffer(4));
		baudBytes.setUint32(0, baud, true);
		await this.interfaceOut(0x1E, 0, baudBytes.buffer); // baud rate
		await this.interfaceOut(0x03, 0x0800); // line control: 8 data bits, no parity, 1 stop bit
		await this.interfaceOut(0x12, 0x000F); // purge the chip's buffers
	}

	writeSignals(dtr, rts) {
		return this.interfaceOut(0x07, 0x0300 | (dtr ? 0x01 : 0) | (rts ? 0x02 : 0)); // 0x0300: write both lines
	}

	closeChip() {
		return this.interfaceOut(0x00, 0x0000); // disable the UART
	}
}

// --- Matching devices ---

const kBridges = [
	{ vendorId: 0x1A86, productId: 0x7523, portClass: CH340Port }, // CH340
	{ vendorId: 0x1A86, productId: 0x7522, portClass: CH340Port }, // CH340K
	{ vendorId: 0x1A86, productId: 0x5523, portClass: CH340Port }, // CH341
	{ vendorId: 0x10C4, productId: 0xEA60, portClass: CP210xPort }, // CP2102, CP2104, CP2102N
];

function isCDC(device) {
	return device.configurations[0].interfaces.some((iface) => (iface.alternates[0].interfaceClass === 2));
}

return {
	// USB chooser filters for the bridge chips
	filters: kBridges.map((b) => ({ vendorId: b.vendorId, productId: b.productId })),

	portFor(device) {
		// Answer a port for the device if it is a bridge chip, otherwise null.
		if (isCDC(device)) return null;
		const bridge = kBridges.find((b) => (b.vendorId === device.vendorId) && (b.productId === device.productId));
		return bridge ? new bridge.portClass(device) : null;
	},

};

})();
