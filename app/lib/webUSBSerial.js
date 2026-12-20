/*
 * Copyright 2019 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in
 * compliance with the License. You may obtain a copy of
 * the License at
 *
 *    https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in
 * writing, software distributed under the License is
 * distributed on an "AS IS" BASIS, WITHOUT WARRANTIES
 * OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing
 * permissions and limitations under the License.
 */

// Web Serial polyfill over WebUSB (USB CDC-ACM devices only).
// Plain-Javascript version of Google's web-serial-polyfill (TypeScript source),
// loaded as a classic script. It defines one global, webUSBSerial, an object
// with the same requestPort() and getPorts() methods as navigator.serial.
// It does not replace navigator.serial; mb-comm-port.js chooses which to use.

'use strict';

var webUSBSerial = (function () {

const kSetLineCoding = 0x20;
const kSetControlLineState = 0x22;
const kSendBreak = 0x23;

const kDefaultBufferSize = 255;
const kDefaultDataBits = 8;
const kDefaultParity = 'none';
const kDefaultStopBits = 1;

const kAcceptableDataBits = [16, 8, 7, 6, 5];
const kAcceptableStopBits = [1, 2];
const kAcceptableParity = ['none', 'even', 'odd'];

const kParityIndexMapping = ['none', 'odd', 'even'];
const kStopBitsIndexMapping = [1, 1.5, 2];

const kDefaultPolyfillOptions = {
	usbControlInterfaceClass: 2,
	usbTransferInterfaceClass: 10,
};

// Return the first interface of the device implementing the given class.
function findInterface(device, classCode) {
	const configuration = device.configurations[0];
	for (const iface of configuration.interfaces) {
		const alternate = iface.alternates[0];
		if (alternate.interfaceClass === classCode) {
			return iface;
		}
	}
	throw new TypeError(`Unable to find interface with class ${classCode}.`);
}

// Return the first endpoint of the interface with the given direction ('in' or 'out').
function findEndpoint(iface, direction) {
	const alternate = iface.alternates[0];
	for (const endpoint of alternate.endpoints) {
		if (endpoint.direction == direction) {
			return endpoint;
		}
	}
	throw new TypeError(`Interface ${iface.interfaceNumber} does not have an ` +
		`${direction} endpoint.`);
}

// Underlying byte source that reads data from a USB endpoint.
class UsbEndpointUnderlyingSource {
	constructor(device, endpoint, onError) {
		this.type = 'bytes';
		this.device_ = device;
		this.endpoint_ = endpoint;
		this.onError_ = onError;
	}

	// MicroBlocks change: skip zero-length packets. The ESP32-S3/C3 USB Serial/JTAG
	// firmware sends them after a reply ("Hardware CDC and JTAG" mode), and
	// controller.enqueue() throws a TypeError for an empty chunk, which used to
	// error the stream. pull() also returns its promise now, so the stream waits for
	// this read to finish before it calls pull() again.
	async pull(controller) {
		let chunkSize;
		if (controller.desiredSize) {
			const d = controller.desiredSize / this.endpoint_.packetSize;
			chunkSize = Math.ceil(d) * this.endpoint_.packetSize;
		} else {
			chunkSize = this.endpoint_.packetSize;
		}

		try {
			while (true) {
				const result = await this.device_.transferIn(
					this.endpoint_.endpointNumber, chunkSize);
				if (result.status != 'ok') {
					controller.error(`USB error: ${result.status}`);
					this.onError_();
					return;
				}
				if (result.data && (result.data.byteLength > 0)) {
					const chunk = new Uint8Array(
						result.data.buffer, result.data.byteOffset,
						result.data.byteLength);
					controller.enqueue(chunk);
					return;
				}
				// zero-length packet: read again
			}
		} catch (error) {
			controller.error(error.toString());
			this.onError_();
		}
	}
}

// Underlying sink that writes data to a USB endpoint.
class UsbEndpointUnderlyingSink {
	constructor(device, endpoint, onError) {
		this.device_ = device;
		this.endpoint_ = endpoint;
		this.onError_ = onError;
	}

	async write(chunk, controller) {
		try {
			const result =
				await this.device_.transferOut(this.endpoint_.endpointNumber, chunk);
			if (result.status != 'ok') {
				controller.error(result.status);
				this.onError_();
			}
		} catch (error) {
			controller.error(error.toString());
			this.onError_();
		}
	}
}

// A serial port over a WebUSB device, with the same API as a Web Serial SerialPort.
class SerialPort {
	constructor(device, polyfillOptions) {
		this.polyfillOptions_ = { ...kDefaultPolyfillOptions, ...polyfillOptions };
		this.outputSignals_ = {
			dataTerminalReady: false,
			requestToSend: false,
			break: false,
		};
		this.serialOptions_ = {};
		this.readable_ = null;
		this.writable_ = null;

		this.device_ = device;
		this.controlInterface_ = findInterface(
			this.device_, this.polyfillOptions_.usbControlInterfaceClass);
		this.transferInterface_ = findInterface(
			this.device_, this.polyfillOptions_.usbTransferInterfaceClass);
		this.inEndpoint_ = findEndpoint(this.transferInterface_, 'in');
		this.outEndpoint_ = findEndpoint(this.transferInterface_, 'out');
	}

	get readable() {
		if (!this.readable_ && this.device_.opened) {
			this.readable_ = new ReadableStream(
				new UsbEndpointUnderlyingSource(
					this.device_, this.inEndpoint_, () => {
						this.readable_ = null;
					}),
				{
					highWaterMark: this.serialOptions_.bufferSize ?? kDefaultBufferSize,
				});
		}
		return this.readable_;
	}

	get writable() {
		if (!this.writable_ && this.device_.opened) {
			this.writable_ = new WritableStream(
				new UsbEndpointUnderlyingSink(
					this.device_, this.outEndpoint_, () => {
						this.writable_ = null;
					}),
				new ByteLengthQueuingStrategy({
					highWaterMark: this.serialOptions_.bufferSize ?? kDefaultBufferSize,
				}));
		}
		return this.writable_;
	}

	// Open the device and claim the interfaces needed to talk to it.
	async open(options) {
		this.serialOptions_ = options;
		this.validateOptions();

		try {
			await this.device_.open();
			if (this.device_.configuration === null) {
				await this.device_.selectConfiguration(1);
			}

			await this.device_.claimInterface(this.controlInterface_.interfaceNumber);
			if (this.controlInterface_ !== this.transferInterface_) {
				await this.device_.claimInterface(
					this.transferInterface_.interfaceNumber);
			}

			await this.setLineCoding();
			await this.setSignals({ dataTerminalReady: true });
		} catch (error) {
			if (this.device_.opened) {
				await this.device_.close();
			}
			throw new Error('Error setting up device: ' + error.toString());
		}
	}

	async close() {
		const promises = [];
		if (this.readable_) {
			promises.push(this.readable_.cancel());
		}
		if (this.writable_) {
			promises.push(this.writable_.abort());
		}
		await Promise.all(promises);
		this.readable_ = null;
		this.writable_ = null;
		if (this.device_.opened) {
			await this.setSignals({ dataTerminalReady: false, requestToSend: false });
			await this.device_.close();
		}
	}

	async forget() {
		return this.device_.forget();
	}

	getInfo() {
		return {
			usbVendorId: this.device_.vendorId,
			usbProductId: this.device_.productId,
		};
	}

	reconfigure(options) {
		this.serialOptions_ = { ...this.serialOptions_, ...options };
		this.validateOptions();
		return this.setLineCoding();
	}

	// Set the control signals (dataTerminalReady, requestToSend, break).
	async setSignals(signals) {
		this.outputSignals_ = { ...this.outputSignals_, ...signals };

		if (signals.dataTerminalReady !== undefined ||
			signals.requestToSend !== undefined) {
			// The Set_Control_Line_State command expects a bitmap containing the
			// values of all output signals that should be enabled or disabled.
			//
			// Ref: USB CDC specification version 1.1 §6.2.14.
			const value = (this.outputSignals_.dataTerminalReady ? 1 << 0 : 0) |
				(this.outputSignals_.requestToSend ? 1 << 1 : 0);

			await this.device_.controlTransferOut({
				'requestType': 'class',
				'recipient': 'interface',
				'request': kSetControlLineState,
				'value': value,
				'index': this.controlInterface_.interfaceNumber,
			});
		}

		if (signals.break !== undefined) {
			// The SendBreak command expects to be given a duration for how long the
			// break signal should be asserted. Passing 0xFFFF enables the signal
			// until 0x0000 is send.
			//
			// Ref: USB CDC specification version 1.1 §6.2.15.
			const value = this.outputSignals_.break ? 0xFFFF : 0x0000;

			await this.device_.controlTransferOut({
				'requestType': 'class',
				'recipient': 'interface',
				'request': kSendBreak,
				'value': value,
				'index': this.controlInterface_.interfaceNumber,
			});
		}
	}

	validateOptions() {
		if (!this.isValidBaudRate(this.serialOptions_.baudRate)) {
			throw new RangeError('invalid Baud Rate ' + this.serialOptions_.baudRate);
		}
		if (!this.isValidDataBits(this.serialOptions_.dataBits)) {
			throw new RangeError('invalid dataBits ' + this.serialOptions_.dataBits);
		}
		if (!this.isValidStopBits(this.serialOptions_.stopBits)) {
			throw new RangeError('invalid stopBits ' + this.serialOptions_.stopBits);
		}
		if (!this.isValidParity(this.serialOptions_.parity)) {
			throw new RangeError('invalid parity ' + this.serialOptions_.parity);
		}
	}

	isValidBaudRate(baudRate) {
		return baudRate % 1 === 0;
	}

	isValidDataBits(dataBits) {
		if (typeof dataBits === 'undefined') return true;
		return kAcceptableDataBits.includes(dataBits);
	}

	isValidStopBits(stopBits) {
		if (typeof stopBits === 'undefined') return true;
		return kAcceptableStopBits.includes(stopBits);
	}

	isValidParity(parity) {
		if (typeof parity === 'undefined') return true;
		return kAcceptableParity.includes(parity);
	}

	// Send the serial options to the device over the control interface.
	async setLineCoding() {
		// Ref: USB CDC specification version 1.1 §6.2.12.
		const buffer = new ArrayBuffer(7);
		const view = new DataView(buffer);
		view.setUint32(0, this.serialOptions_.baudRate, true);
		view.setUint8(
			4, kStopBitsIndexMapping.indexOf(
				this.serialOptions_.stopBits ?? kDefaultStopBits));
		view.setUint8(
			5, kParityIndexMapping.indexOf(
				this.serialOptions_.parity ?? kDefaultParity));
		view.setUint8(6, this.serialOptions_.dataBits ?? kDefaultDataBits);

		const result = await this.device_.controlTransferOut({
			'requestType': 'class',
			'recipient': 'interface',
			'request': kSetLineCoding,
			'value': 0x00,
			'index': this.controlInterface_.interfaceNumber,
		}, buffer);
		if (result.status != 'ok') {
			throw new DOMException('NetworkError', 'Failed to set line coding.');
		}
	}
}

// Stand-in for navigator.serial.
class Serial {
	// Ask the user to choose a device; answer a SerialPort for it.
	async requestPort(options, polyfillOptions) {
		polyfillOptions = { ...kDefaultPolyfillOptions, ...polyfillOptions };

		const usbFilters = [];
		if (options && options.filters) {
			for (const filter of options.filters) {
				const usbFilter = {
					classCode: polyfillOptions.usbControlInterfaceClass,
				};
				if (filter.usbVendorId !== undefined) {
					usbFilter.vendorId = filter.usbVendorId;
				}
				if (filter.usbProductId !== undefined) {
					usbFilter.productId = filter.usbProductId;
				}
				usbFilters.push(usbFilter);
			}
		}

		if (usbFilters.length === 0) {
			usbFilters.push({
				classCode: polyfillOptions.usbControlInterfaceClass,
			});
		}

		// MicroBlocks change: also offer the USB-serial bridge chips handled by webUSBBridges.js
		const bridges = (typeof webUSBBridges !== 'undefined') ? webUSBBridges : null;
		if (bridges) usbFilters.push(...bridges.filters);

		const device = await navigator.usb.requestDevice({ 'filters': usbFilters });
		return (bridges && bridges.portFor(device)) || new SerialPort(device, polyfillOptions);
	}

	// Answer SerialPorts for the devices the user has already granted access to.
	async getPorts(polyfillOptions) {
		polyfillOptions = { ...kDefaultPolyfillOptions, ...polyfillOptions };

		const devices = await navigator.usb.getDevices();
		const ports = [];
		devices.forEach((device) => {
			try {
				const bridgePort = (typeof webUSBBridges !== 'undefined') ? webUSBBridges.portFor(device) : null;
				ports.push(bridgePort || new SerialPort(device, polyfillOptions));
			} catch (e) {
				// Skip unrecognized port.
			}
		});
		return ports;
	}
}

return new Serial();

})();
