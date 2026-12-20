// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
//
// Copyright 2026 John Maloney, Bernat Romagosa, and Jens Mönig

// mb-firmware.js - Installing the MicroBlocks firmware (the VM) on a board
// Sam McHardy, September 2026

const MB_Firmware = {
	boardMenu: [
		'micro:bit', 'Calliope', '-',
		'Citilab ED1', 'CoCube', 'Springbot', '-',
		'micro:STEAMakers', 'ESP32 STEAMakers','STEAMakers AI', 'KidsBits', '-',
		'Nezha ESP32', '-',
		'Databot', 'Databot v3', '-',
		'RP2040 (Pico or Pico W)', 'MakerPort', '-',
		'WeAct STM32H743', 'DUELink', '-',
		'ESP32', 'handpy'],
	espBoards: [
		'Citilab ED1', 'CoCube', 'Databot', 'Databot v3', 'ESP32', 'micro:STEAMakers',
		'ESP32 STEAMakers', 'STEAMakers AI', 'KidsBits', 'CodingBox', 'KidsIOT',
		'Springbot', 'Springbot Green', 'Springbot Gold', 'Nezha ESP32', 'handpy'],
	dfuBoards: [
		'WeAct STM32H743', 'DUELink', 'CincoBit', 'PixoBit', 'Clipit', 'DueSTEM', 'Ghizzy', 'Holiday Tree'],

	// Boards installed by saving a file for the user to drag to the board's drive.
	hexOrUF2Files: {
		'micro:bit': ['vm_microbit-universal.hex', 'MICROBIT'],
		'Calliope': ['vm_calliope-universal.hex', 'MINI'],
		'Circuit Playground Express': ['vm_circuitplay.uf2', 'CPLAYBOOT'],
		'Circuit Playground Bluefruit': ['vm_cplay52.uf2', 'CPLAYBTBOOT'],
		'Clue': ['vm_clue.uf2', 'CLUEBOOT'],
		'MakerPort': ['vm_makerport.uf2', 'MAKERBOOT'],
		'RP2040 (Pico or Pico W)': ['vm_pico_w.uf2', 'RPI-RP2'],
	},
	// Board types a connected board reports that share a firmware file with another board.
	boardVariants: {
		'micro:bit v2': 'micro:bit',
		'Calliope v3': 'Calliope',
		'RP2040': 'RP2040 (Pico or Pico W)',
		'Pico W': 'RP2040 (Pico or Pico W)',
	},
	// Friendlier menu labels for boards whose manifest name is cryptic.
	boardMenuLabels: {
		'handpy': '掌控板 (mPython)',
	},
};

// Board model

MB_Firmware.hexOrUF2File = function (boardName) {
	// Return [firmware file, drive name] for a board installed by file download, or null.
	const name = this.boardVariants[boardName] || boardName;
	return this.hexOrUF2Files[name] || null;
}

MB_Firmware.installMethod = function (boardType) {
	// Return how installVM installs a connected board of the given type:
	// { method: 'hexOrUF2' | 'dfu' | 'esp' | 'menu', board: name or null }.
	// The Adafruit boards are reached only from the menu.
	const name = this.boardVariants[boardType] || boardType;
	if (['micro:bit', 'Calliope', 'MakerPort', 'RP2040 (Pico or Pico W)'].includes(name)) {
		return { method: 'hexOrUF2', board: name };
	}
	if (this.dfuBoards.includes(boardType)) return { method: 'dfu', board: boardType };
	if (this.espBoards.includes(boardType)) return { method: 'esp', board: boardType };
	return { method: 'menu', board: null };
}

// Firmware files

MB_Firmware.fetchVM = async function (vmFileName) {
	// Answer the bytes of the named firmware file from the precompiled folder beside the page, or null.
	try {
		const response = await fetch('precompiled/' + vmFileName);
		if (response.ok) return new Uint8Array(await response.arrayBuffer());
	} catch (error) {
		// a page that cannot reach the file rejects rather than answering 404
	}
	return null;
}

MB_Firmware.saveFile = async function (data, fileName) {
	// Save through the browser's save dialog, which can save straight to the board's drive,
	// or as a download where there is no dialog. Answer false if the user cancelled.
	let handle = null;
	if (this.hasSaveDialog()) {
		const ext = fileName.slice(fileName.lastIndexOf('.'));
		try {
			handle = await window.showSaveFilePicker({
				suggestedName: fileName, id: 'vmInstall',
				types: [{ accept: { 'application/octet-stream': [ext] } }] });
		} catch (error) {
			if ('AbortError' == error.name) return false;
			// otherwise the dialog was refused, e.g. for want of a user gesture: download instead
		}
	}
	if (handle) {
		const writable = await handle.createWritable();
		await writable.write(new Blob([data]));
		await writable.close().catch(() => {});
		return true;
	}
	MB_editor.saveDataAsFile(data, fileName);
	return true;
}

MB_Firmware.hasSaveDialog = function () {
	return (typeof window !== 'undefined') && (typeof window.showSaveFilePicker === 'function');
}

// Installing

MB_Firmware.isUpdatableBoard = function (boardType) {
	// Whether the IDE may offer to update this board's firmware.
	if (['micro:bit v2', 'Calliope v3', 'RP2040'].includes(boardType)) return true; // variants
	return this.boardMenu.includes(boardType) || this.espBoards.includes(boardType) ||
		this.dfuBoards.includes(boardType);
}

MB_Firmware.installVM = async function (eraseFlashFlag) {
	// Install the firmware for the connected board, or ask which board it is.
	const boardType = MB_connection.boardType;
	const install = this.installMethod(boardType);
	if ('hexOrUF2' == install.method) {
		await this.installHexOrUF2File(install.board, false);
	} else if ('dfu' == install.method) {
		this.installDFUFirmware(boardType);
	} else if (('esp' == install.method) && ('ESP32' == boardType)) {
		// A generic ESP32 board type is also reported by older mPython firmware.
		// Let the user choose from the board menu so a 掌控板 can be switched to handpy.
		this.presentBoardTypeMenu(eraseFlashFlag);
	} else if (('esp' == install.method) &&
			(await MB_editor.confirm(localized('Use board type ') + boardType + '?'))) {
		await this.flashVM(boardType, eraseFlashFlag);
	} else {
		this.presentBoardTypeMenu(eraseFlashFlag);
	}
}

MB_Firmware.boardLabel = function (boardName) {
	return this.boardMenuLabels[boardName] || localized(boardName);
}

MB_Firmware.presentBoardTypeMenu = function (eraseFlashFlag) {
	// Erasing Flash is for ESP boards, so the erase menu offers only those.
	const items = [];
	for (const item of this.boardMenu) {
		if (!eraseFlashFlag || this.espBoards.includes(item)) {
			items.push(('-' == item) ? '-' : [this.boardLabel(item), () => this.installBoardFromMenu(item, eraseFlashFlag)]);
		}
	}
	chromeMenuFor(world, items);
}

MB_Firmware.installBoardFromMenu = function (boardName, eraseFlashFlag) {
	if (boardName.startsWith('Springbot')) {
		this.flashVM('Springbot', eraseFlashFlag);
	} else if (this.espBoards.includes(boardName)) {
		this.flashVM(boardName, eraseFlashFlag);
	} else if (this.dfuBoards.includes(boardName)) {
		this.installDFUFirmware(boardName);
	} else if (this.hexOrUF2File(boardName)) {
		this.installHexOrUF2File(boardName, true);
	} else {
		this.notSupportedYet(boardName);
	}
}

MB_Firmware.notSupportedYet = function (boardName) {
	MB_editor.inform(localized('Installing firmware on this board is not supported yet in this version of MicroBlocks') +
		(boardName ? ': ' + boardName : '') + '.');
}

MB_Firmware.installHexOrUF2File = async function (boardName, fromMenu) {
	// Save the firmware file and tell the user to drag it to the board's drive.
	const boardType = MB_connection.boardType;
	if (!fromMenu && !(await MB_editor.confirm(localized('Use board type ') + boardType + '?'))) {
		this.presentBoardTypeMenu();
		return;
	}
	let [vmFileName, driveName] = this.hexOrUF2File(boardName);

	let prefix = '';
	if (vmFileName.endsWith('.uf2')) {
		if ('RPI-RP2' == driveName) {
			prefix = localized('Connect USB cable while holding down the white BOOTSEL button before proceeding.');
		} else if ('MAKERBOOT' == driveName) {
			prefix = localized('Press the reset button on the board twice before proceeding.');
		} else {
			prefix = localized('Press the reset button on the board twice before proceeding. The NeoPixels should turn green.');
		}
		prefix += '\n\n';
	}

	const vmData = await this.fetchVM(vmFileName);
	if (!vmData) {
		MB_editor.inform(localized('Could not find the firmware file %1.').replace('%1', 'precompiled/' + vmFileName));
		return;
	}

	// disconnect before updating the VM; avoids a micro:bit autoconnect issue on Chromebooks
	MB_connection.disconnect();

	if (vmFileName.endsWith('.hex')) {
		// the micro:bit and Calliope drives need a name of at most 9 letters before the extension
		vmFileName = vmFileName.slice(0, -4).slice(0, 9) + '.hex';
	}

	const title = localized('Firmware Install');
	const saveMsg = this.hasSaveDialog() ?
		localized('Save the firmware file when prompted.') :
		localized('The firmware file will be saved to your downloads folder.');
	if (!(await MB_editor.informAndWait(prefix + saveMsg, title))) return;
	if (!(await this.saveFile(vmData, vmFileName))) return;
	await MB_editor.informAndWait(localized('Drag the firmware file you just saved to the %1 drive.').replace('%1', driveName));

	if (vmFileName.endsWith('.uf2') && !['MAKERBOOT', 'RPI-RP2'].includes(driveName)) {
		await MB_editor.informAndWait(localized('When the NeoPixels turn off') + ', ' +
			localized('reconnect to the board by clicking the "Connect" button.'));
	} else {
		await MB_editor.informAndWait(localized('Reconnect to the board by clicking the "Connect" button.'),
			localized('Firmware Installed'));
	}
}

// DFU boards

MB_Firmware.installDFUFirmware = function (boardName) {
	// DFUpload asks the user to put the board in DFU mode and flashes it over WebUSB.
	if ((typeof navigator === 'undefined') || !navigator.usb) {
		MB_editor.inform(localized('Installing firmware on this board needs WebUSB, which only Chrome and Edge support. You can still program the board from this browser once it has MicroBlocks firmware.'),
			localized('Firmware Install'));
		return;
	}
	MB_connection.disconnect();
	DFUpload.flashBoard(boardName);
}

// ESP boards

MB_Firmware.installFirmwareFile = function (fileName, data) {
	// Install a firmware file the user dropped on an ESP board, without erasing Flash.
	return this.flashVM(fileName, false, data);
}

MB_Firmware.installESPFirmwareFromURL = async function () {
	// Ask for the address of an ESP32 firmware file and install it.
	const defaultURL = ('Databot' == MB_connection.boardType) ?
		'http://microblocks.fun/downloads/databot/databot2.0_V2.18.bin' : '';
	const url = ((await MB_editor.prompt(localized('ESP32 firmware URL?'), defaultURL)) || '').trim();
	if (url) await this.flashESPFirmwareFromURL(url);
}

MB_Firmware.installESPFirmwareFromRepo = async function () {
	// Offer the ESP firmware files on microblocks.fun for this IDE version, and install the one chosen.
	const version = MB_editor.isPilot ? 'pilot' : 'latest';
	const folder = 'https://microblocks.fun/downloads/' + version + '/vm/';
	const listing = await this.download(folder, false);
	const items = [];
	for (const line of (listing ? new TextDecoder().decode(listing) : '').split(/\r?\n/)) {
		const binIndex = line.indexOf('.bin');
		if (line.startsWith('<a href="vm_') && (binIndex > 0)) {
			const boardName = line.slice(12, binIndex);
			items.push([boardName, () => this.flashESPFirmwareFromURL(folder + 'vm_' + boardName + '.bin')
				.catch((e) => MB_editor.reportError(e))]);
		}
	}
	if (0 == items.length) {
		MB_editor.inform(localized('Could not find firmware files at') + ' ' + folder);
		return;
	}
	chromeMenuFor(world, items);
}

MB_Firmware.flashESPFirmwareFromURL = async function (url) {
	const vmData = await this.download(url, true);
	if (!vmData) {
		if (this.downloadCancelled) return;
		MB_editor.inform(localized('Could not download') + ' ' + url);
		return;
	}
	await this.installFirmwareFile(url, vmData);
}

MB_Firmware.download = async function (url, showProgress) {
	// Answer the bytes at url, fetched over https, or null. A page served over https
	// cannot fetch http, and microblocks.fun answers both. Escape stops a download with progress.
	url = url.replace(/^http:/, 'https:');
	const aborter = new AbortController();
	this.downloadCancelled = false;
	if (showProgress) {
		this.downloadAborter = aborter;
		fireIDEEvent('spinner.show', { title: localized('Downloading...'), subtitle: '',
			note: '(press ESC to cancel)', percent: 0 });
		url += (url.includes('?') ? '&' : '?') + 'v=' + Math.floor(Math.random() * 1000000); // skip any cached copy
	}
	try {
		const response = await fetch(url, { signal: aborter.signal });
		if (!response.ok) return null;
		if (!showProgress || !response.body) return new Uint8Array(await response.arrayBuffer());
		// content-length counts compressed bytes when the server compresses, so it only paces the spinner
		const total = Number(response.headers.get('content-length')) || 0;
		const chunks = [];
		let received = 0;
		const reader = response.body.getReader();
		for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
			chunks.push(chunk.value);
			received += chunk.value.length;
			if (total) fireIDEEvent('spinner.setPercent', Math.min(100, Math.round((100 * received) / total)));
		}
		return new Uint8Array(await new Blob(chunks).arrayBuffer());
	} catch (error) {
		return null; // cancelled, or the host is down or does not let web pages read it
	} finally {
		this.downloadCancelled = aborter.signal.aborted;
		if (this.downloadAborter === aborter) this.downloadAborter = null;
		if (showProgress) fireIDEEvent('spinner.hide');
	}
}

MB_Firmware.flashVM = async function (boardName, eraseFlashFlag, vmData) {
	// Install vmData, or the board's own VM, on an ESP board through the chip's ROM
	// boot loader. boardName may instead be the name of the firmware file vmData came from.
	MB_connection.disconnect(); // so the board's messages do not interfere with the install
	this.showSpinner();
	const port = new MB_CommPort();
	if (!(await this.openESPPort(port))) {
		fireIDEEvent('spinner.hide');
		if (!port.openFailed) MB_editor.inform(localized('Could not open serial port'));
		return;
	}
	this.showSpinner();
	const espTool = new MB_ESPTool(port);
	this.espTool = espTool; // for Escape on the spinner to cancel
	// the spinner shows the install's progress twice a second
	const ticker = setInterval(() => fireIDEEvent('spinner.setTitle', espTool.status), 500);
	if (!vmData) vmData = await this.fetchVM(MB_ESPTool.vmNameForBoard(boardName));
	const ok = await espTool.installFirmware(boardName, eraseFlashFlag, vmData);
	clearInterval(ticker);
	this.espTool = null;
	// the board must be reconnected through the port chooser after an install
	await port.serialDisconnect();
	if (espTool.cancelled) {
		return; // the person cancelled it and needs no message
	} else if (ok) {
		MB_editor.informAndWait(localized('Reconnect to the board by clicking the "Connect" button.'),
			localized('Firmware Installed'));
	} else if ('wrongChip' == espTool.failure) {
		MB_editor.informAndWait(localized('This firmware is for %1, but the board is an %2.')
			.replace('%1', espTool.fileChip).replace('%2', espTool.chipType), localized('Firmware Install'));
	} else if ('unsupportedChip' == espTool.failure) {
		MB_editor.informAndWait(localized('This firmware is for %1, which MicroBlocks cannot install yet.')
			.replace('%1', espTool.fileChip), localized('Firmware Install'));
	} else if ('notFirmware' == espTool.failure) {
		MB_editor.informAndWait(localized('This file is not firmware for an ESP board.'), localized('Firmware Install'));
	} else if ('noResponse' == espTool.failure) {
		MB_editor.informAndWait(localized('The board is not responding.'), localized('Firmware Install'));
	} else {
		MB_editor.informAndWait(localized('The firmware install did not finish.'), localized('Firmware Install'));
	}
}

MB_Firmware.showSpinner = function () {
	fireIDEEvent('spinner.show', { title: '', subtitle: 'Do not switch browser tabs!',
		note: '(press ESC to cancel)', percent: 0 });
}

MB_Firmware.openESPPort = async function (port) {
	// Open the given MB_CommPort for the install and answer whether it is open.
	// Opening a port needs a user gesture, which the answer to this question provides.
	if (!(await MB_editor.confirm(localized('Open port?')))) return false;
	await port.serialConnect();
	return port.isConnected();
}
