/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Copyright 2018 John Maloney, Bernat Romagosa, and Jens Mönig

// ideComm.cpp - Primitives to communicate with the MicroBlocks IDE.
// John Maloney, December 2023

#include <Arduino.h>

#include "mem.h"
#include "interp.h"
#include "persist.h"

// MicroBlocks IDE Service UUIDs

#define MB_SERVICE_UUID				"BB37A001-B922-4018-8E74-E14824B3A638"
#define MB_CHARACTERISTIC_UUID_RX	"BB37A002-B922-4018-8E74-E14824B3A638"
#define MB_CHARACTERISTIC_UUID_TX	"BB37A003-B922-4018-8E74-E14824B3A638"

// Nordic UART Service (NUS)

#define UART_SERVICE_UUID			"6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
#define UART_UUID_RX				"6E400002-B5A3-F393-E0A9-E50E24DCCA9E"
#define UART_UUID_TX				"6E400003-B5A3-F393-E0A9-E50E24DCCA9E"

// BLE Variables

int BLE_connected_to_IDE = false;
int USB_connected_to_IDE = false;
int BLE_allowShutdown = false;
int bleRunning = false;

// Other Variables

static uint32 lastSendTime = 0;

char BLE_ThreeLetterID[4];
static char bleDeviceName[32];

// Generic helper functions

void BLE_initThreeLetterID() {
	#if defined(BLE_PICO)
		memset(BLE_ThreeLetterID, 0, sizeof(BLE_ThreeLetterID));
		if (!__isPicoW) return;
	#endif
	unsigned char mac[6] = {0, 0, 0, 0, 0, 0};
	getMACAddress(mac);
	int machineNum = (mac[4] << 8) | mac[5]; // 16 least signifcant bits

	BLE_ThreeLetterID[0] = 65 + (machineNum % 26);
	machineNum = machineNum / 26;
	BLE_ThreeLetterID[1] = 65 + (machineNum % 26);
	machineNum = machineNum / 26;
	BLE_ThreeLetterID[2] = 65 + (machineNum % 26);
	BLE_ThreeLetterID[3] = 0;
}

static void initBLEDeviceName(const char *prefix) {
	// Create BLE name from three letter ID.

	BLE_initThreeLetterID();
	sprintf(bleDeviceName, "%s %s", prefix, BLE_ThreeLetterID);
}

static void showShapeForMSecs(int msecs) {
	uint32 endMSecs = millisecs() + msecs;
	while (millisecs() < endMSecs) {
		captureIncomingBytes();
		updateMicrobitDisplay();
		delay(1);
	}
}

static void show_BLE_ID() {
	OBJ args[5]; // used to call primitives

	int nameLen = strlen(bleDeviceName);
	for (int i = nameLen - 4; i < nameLen; i++) {
		args[0] = newStringFromBytes(&bleDeviceName[i], 1);
		OBJ letterShape = primMBShapeForLetter(1, args);

		args[0] = letterShape;
		args[1] = int2obj(1);
		args[2] = int2obj(1);
		primMBDrawShape(3, args);
		showShapeForMSecs(300);

		args[0] = int2obj(0); // clear screen
		primMBDrawShape(3, args);
		showShapeForMSecs(100);
	}
	primMBDisplayOff(0, args);
}

static void flashUserLED() {
	// used for debugging
	OBJ on = trueObj;
	OBJ off = falseObj;
	primSetUserLED(&on);
	updateMicrobitDisplay();
	delay(10);
	primSetUserLED(&off);
	updateMicrobitDisplay();
}

extern "C" void consolePrint(const char *s) {
	// Note: on micro:bit v2 and Calliope V3 (non-BLE), serialWrite() puts UART0 in UARTE mode,
	// where Serial.print() writes a register UARTE mode does not have, so it is not safe there.
	// Nothing calls this on those boards today.
	Serial.println(s);
}

extern "C" void consoleReportNum(const char *label, int n) {
	Serial.print(label);
	Serial.print(": ");
	Serial.println(n);
}

#if defined(BLE_IDE)

// BLE Communications

#include <NimBLEDevice.h>

// BLE_SEND_MAX - maximum bytes to send in a single attribute write (max is 512)
// INTER_SEND_TIME - don't send data more often than this to avoid NimBLE error & disconnect
#define BLE_SEND_MAX 240
#define INTER_SEND_TIME 40

static NimBLEServer *pServer = NULL;
static NimBLEService *pService = NULL;
static NimBLEService *pUARTService = NULL;
static NimBLECharacteristic *pTxCharacteristic;
static NimBLECharacteristic *pRxCharacteristic;
static NimBLECharacteristic *pUARTTxCharacteristic;
static NimBLECharacteristic *pUARTRxCharacteristic;

static int lastRC = 0;

// incoming BLE buffer
#define RECV_BUF_SIZE 1024
static uint8_t bleRecvBuf[RECV_BUF_SIZE];
static int bleBytesAvailable = 0;
static int overRuns = 0;

// How long a quiet serial link keeps the IDE session on USB. ideConnected() times out
// after five seconds, but it counts only messages the board receives, and the IDE stops
// pinging while it decompiles or installs a project. Giving up USB ownership mid-session
// re-advertises the MicroBlocks service, which lets a second IDE find a board in use.
// Ten seconds clears the IDE's own eight second ping timeout, past which it has closed
// the port anyway.
#define USB_IDE_TIMEOUT_USECS 10000000

static int usbIDESessionEnded() {
	if (0 == lastRcvTime) return true;

	uint32 now = microsecs();
	uint32 elapsed = (lastRcvTime > now) ? now : (now - lastRcvTime);
	return elapsed > USB_IDE_TIMEOUT_USECS;
}

// BLE_resumeAdvertising() rebuilds NimBLEAdvertising's payload, and that object has no
// lock of its own. The connection callbacks run on the NimBLE host task while
// updateConnectionState() runs on this one, so the callbacks ask for a restart here
// instead of doing it themselves, leaving one task to touch the advertisement.
static volatile int restartAdvertising = false;

static void disconnectBLEClients() {
	if (!pServer) return;
	for (uint16_t handle : pServer->getPeerDevices()) pServer->disconnect(handle);
}

static void updateConnectionState() { // NimBLE
	if (USB_connected_to_IDE && usbIDESessionEnded()) {
		// lost USB connection; resume advertisting
		USB_connected_to_IDE = false;
		BLE_resumeAdvertising();
	}
	if (BLE_connected_to_IDE && pServer && (pServer->getConnectedCount() == 0)) {
		// lost BLE connection
		BLE_connected_to_IDE = false;
		BLE_resumeAdvertising();
	}
	if (!USB_connected_to_IDE) { // either not connected or connected via BLE
		if (Serial.available() > 0) {
			// New serial connection. A connected BLE client is left alone; it may be
			// using BLE serial, which stays available while the IDE is on USB.
			// tell runtime that we've gotten a ping
			lastRcvTime = microsecs();
			USB_connected_to_IDE = true;
			bleBytesAvailable = 0; // drop any partial BLE message; USB owns the session now
			BLE_resumeAdvertising(); // re-advertise, as BLE serial only
		}
	}
	if (restartAdvertising) { // requested by a connection callback on the NimBLE task
		restartAdvertising = false;
		BLE_resumeAdvertising();
	}
}

// BLE Operation

static void bleReceiveData(const uint8_t *data, int byteCount) {
	if (USB_connected_to_IDE) return; // USB owns the IDE session; ignore BLE IDE traffic

	int available = RECV_BUF_SIZE - bleBytesAvailable;
	if (byteCount > available) {
		overRuns++;
		byteCount = available;
	}

	memcpy(&bleRecvBuf[bleBytesAvailable], data, byteCount);
	bleBytesAvailable += byteCount;
}

static int bleSendData(uint8_t *data, int byteCount) {
	// do not send more often than INTER_SEND_TIME msecs
	uint32 now = millisecs();
	if (lastSendTime > now) lastSendTime = 0; // clock wrap
	if ((now - lastSendTime) < INTER_SEND_TIME) return 0;

	if (byteCount <= 0) return 0;

	// send byteCount bytes
	if (byteCount > BLE_SEND_MAX) byteCount = BLE_SEND_MAX;
	lastRC = 0; // will be set to non-zero if notify() call fails
	pTxCharacteristic->setValue(data, byteCount);
	pTxCharacteristic->indicate();
	if (lastRC != 0) {
		byteCount = 0; // write+notify failed; retry later
	}

	lastSendTime = now;
	return byteCount;
}

class ConnectionCallbacks: public NimBLEServerCallbacks {
	void onConnect(NimBLEServer* pServer, ble_gap_conn_desc* desc) override {
		lastRcvTime = microsecs();
		BLE_allowShutdown = false;
		BLE_connected_to_IDE = true;
		restartAdvertising = true; // stay connectable so another device can use BLE serial
	}
	void onDisconnect(NimBLEServer* pServer, ble_gap_conn_desc* desc) override {
		BLE_connected_to_IDE = (pServer->getConnectedCount() > 0);
		restartAdvertising = true;
	}
};

class IDECallbacks: public NimBLECharacteristicCallbacks {
	void onWrite(NimBLECharacteristic *pCharacteristic, ble_gap_conn_desc* desc) override {
		// Handle incoming BLE data.

		NimBLEAttValue value = pCharacteristic->getValue();
		bleReceiveData(value.data(), value.length());
	}
	void onStatus(NimBLECharacteristic* pCharacteristic, Status s, int code) override {
		// Record the last return code. This is used to tell when a notify() has failed
		// (because there are no buffers) so that it can be re-tried later.

		lastRC = code;
	}
};

// BLE UART Support (NimBLE)

class UARTCallbacks: public NimBLECharacteristicCallbacks {
	void onWrite(NimBLECharacteristic *pCharacteristic, ble_gap_conn_desc* desc) override {
		int byteCount = pCharacteristic->getDataLength();
		BLE_UART_ReceiveCallback((uint8 *) pCharacteristic->getValue().c_str(), byteCount);
	}
};

void BLE_UART_Send(uint8 *data, int byteCount) {
	pUARTTxCharacteristic->setValue(data, byteCount);
	pUARTTxCharacteristic->notify();
	taskSleep(15); // data will be dropped if sent too fast
}

// Start/Stop BLE

void BLE_start() {
	if (bleRunning) return; // BLE already running

	// Initialize three letter ID and name
	initBLEDeviceName(BOARD_BLE_NAME);

	// Create BLE Device
	NimBLEDevice::init(bleDeviceName);

	// Create BLE Server
	pServer = NimBLEDevice::createServer();
	pServer->setCallbacks(new ConnectionCallbacks());

	// Create IDE Service
	pService = pServer->createService(MB_SERVICE_UUID);
	pTxCharacteristic = pService->createCharacteristic(MB_CHARACTERISTIC_UUID_TX, NIMBLE_PROPERTY::NOTIFY);
	pTxCharacteristic->setCallbacks(new IDECallbacks());
	pRxCharacteristic = pService->createCharacteristic(MB_CHARACTERISTIC_UUID_RX, NIMBLE_PROPERTY::WRITE_NR);
	pRxCharacteristic->setCallbacks(new IDECallbacks());

	// Create Nordic UART Service
	NimBLEService *pUARTService = NimBLEDevice::getServer()->createService(UART_SERVICE_UUID);
	pUARTTxCharacteristic = pUARTService->createCharacteristic(UART_UUID_TX, NIMBLE_PROPERTY::NOTIFY | NIMBLE_PROPERTY::READ);
	pUARTTxCharacteristic->setCallbacks(new UARTCallbacks());
	pUARTRxCharacteristic = pUARTService->createCharacteristic(UART_UUID_RX, NIMBLE_PROPERTY::WRITE_NR | NIMBLE_PROPERTY::WRITE);
	pUARTRxCharacteristic->setCallbacks(new UARTCallbacks());

	// Start Services
	pService->start();
	pUARTService->start();

	bleRunning = true;

	BLE_resumeAdvertising();
	#if !defined(NEZHA_ESP32) && !defined(NO_BLE_ID_DISPLAY)
		show_BLE_ID();
	#endif
}

void BLE_stop() {
	if (!bleRunning) return; // BLE already stopped

	disconnectBLEClients();
	BLE_connected_to_IDE = false;

	// the following lines cause a crash on ESP32 boards and do not seem to be needed
	// NimBLEDevice::getAdvertising()->stop();
	// if (pServer) pServer->removeService(pService);

	NimBLEDevice::deinit(true);

	pServer = NULL;
	pService = NULL;
	pTxCharacteristic = NULL;
	pRxCharacteristic = NULL;

	bleRunning = false;
}

// Stop and resume advertising (for use by Octo primitives)

void BLE_pauseAdvertising() {
	// Stop advertising and remove all service UUID's.

	if (!bleRunning) return;

	NimBLEAdvertising *pAdvertising = NimBLEDevice::getAdvertising();
	pAdvertising->reset();
	pAdvertising->removeServices();
}

void BLE_resumeAdvertising() {
	if (!bleRunning) return;

	// While USB holds the IDE session, advertise the UART service alone. The IDE
	// filters its scan on the MicroBlocks service UUID, so leaving that UUID out
	// of both the advertisement and the scan response is what keeps a second IDE
	// from being offered this board.
	NimBLEAdvertising *pAdvertising = NimBLEDevice::getAdvertising();
	pAdvertising->reset();
	pAdvertising->removeServices();
	if (!USB_connected_to_IDE) {
		// include MB service only if there is no USB connection
		pAdvertising->addServiceUUID(MB_SERVICE_UUID);
	}
	// always include UART service
	pAdvertising->addServiceUUID(UART_SERVICE_UUID);
	pAdvertising->setName(bleDeviceName);
	pAdvertising->setMinInterval(480); // 300 msecs
	pAdvertising->setMaxInterval(640); // 400 msecs
	pAdvertising->start();
}

#elif defined(BLE_PICO)

extern bool __isPicoW;

// uncomment these to test BLE
#include <BTstackLib.h>
#include <ble/att_server.h>

static hci_con_handle_t connectionHandle = 0;
static uint16_t txCharacteristic = 0;
static uint16_t rxCharacteristic = 0;
static uint16_t uartTxCharacteristic = 0;
static uint16_t uartRxCharacteristic = 0;

// BLE_BUF_MAX max size of send and receive payloads
#define BLE_BUF_MAX 240 // 360 works, 380 fails; making both charactistics dynamic allows larger buffers

// incoming BLE buffer
#define RECV_BUF_SIZE 1024
static uint8_t bleRecvBuf[RECV_BUF_SIZE];
static int bleBytesAvailable = 0;
static int overRuns = 0;

// Pico advertising

static uint8_t adv_data[31]; // advertisting data is limited to 31 bytes on Pico
static int adv_data_len = 0;

void BLE_setPicoAdvertisingData(char *name, const char *uuidString) {
	// See Common Data Types in:
	// https://www.bluetooth.com/wp-content/uploads/Files/Specification/HTML/Assigned_Numbers/out/en/Assigned_Numbers.pdf?v=1716217306904

	if (!__isPicoW) return;

	int pos = 0;

	// flags
	const uint8_t flags[] = { 2, 1, 6 }; // flags = 6 LE General Discoverable Mode, BR/EDR not supported
	memcpy(&adv_data[pos], flags, sizeof(flags));
	pos += sizeof(flags);

	// service UUID (low byte first)
	if (uuidString) {
		adv_data[pos++] = 17; // field size
		adv_data[pos++] = 6; // "Incomplete List of 128-bit Service Class UUIDs"
		const uint8_t *uuidBytes = UUID(uuidString).getUuid();
		for (int i = 0; i < 16; i++) {
			adv_data[pos++] = uuidBytes[15 - i];
		}
	}

	// name
	// Note: BTstack only supports 31-byte adverstising packets
	if (name) {
		int nameBytes = strlen(name);
		if (nameBytes > (29 - pos)) nameBytes = 29 - pos; // truncate name to fit
		adv_data[pos++] = nameBytes + 1; // field size
		adv_data[pos++] = 9; // "Complete Local Name"
		memcpy(&adv_data[pos], name, nameBytes);
		pos += nameBytes;
	}

	adv_data_len = pos;
	BTstack.setAdvData(adv_data_len, adv_data);
}

void setAdvertisingInterval(int minInterval, int maxInterval) {
	// Set the min and max advertising interval in 0.625 msec units.

	// minimum interval is 20 msecs (32 units)
	if (minInterval < 32) minInterval = 32;
	if (maxInterval < 32) maxInterval = 32;

	uint8_t adv_type = 0;
	bd_addr_t null_addr;
	memset(null_addr, 0, 6);
	gap_advertisements_set_params(minInterval, maxInterval, adv_type, 0, null_addr, 0x07, 0x00);
}

// Stop and resume advertising (for use by Octo primitives)

void BLE_pauseAdvertising() {
	if (!__isPicoW) return;

	BTstack.stopAdvertising();
}

void BLE_resumeAdvertising() {
	if (!__isPicoW) return;

	if (BLE_connected_to_IDE || USB_connected_to_IDE) {
		return; // don't advertise if connected to IDE
	}

	// The following experimental alternative code uses scan result to provide the name:
	BTstack.stopAdvertising();

	// Experimental: use 31-byte scan response to provide the device name since 16-byte UUID
	// and the full name can not both fit into the Pico's 31-byte advertisting packet.
	uint8_t scan_resp_data[17] = {
    	16, 9, 'M', 'i', 'c', 'r', 'o', 'B', 'l', 'o', 'c', 'k', 's', ' ', '0', '0', '0'};
    scan_resp_data[14] = BLE_ThreeLetterID[0];
    scan_resp_data[15] = BLE_ThreeLetterID[1];
    scan_resp_data[16] = BLE_ThreeLetterID[2];
	gap_scan_response_set_data(sizeof(scan_resp_data), scan_resp_data);

	BLE_setPicoAdvertisingData(NULL, MB_SERVICE_UUID); // resume BLE advertisting
	setAdvertisingInterval(480, 640); // 300 to 400 msecs
	BTstack.startAdvertising();
}

// Pico connect/disconnect callbacks

static void deviceConnectedCallback(BLEStatus status, BLEDevice *device) {
	if (BLE_STATUS_OK == status) {
		connectionHandle = device->getHandle();
		BTstack.stopAdvertising();
		lastRcvTime = microsecs();
		BLE_allowShutdown = false;
		BLE_connected_to_IDE = true;
	}
}

static void deviceDisconnectedCallback(BLEDevice *device) {
	connectionHandle = 0;
	BLE_connected_to_IDE = false;
	BLE_resumeAdvertising();
}

void bleDisconnect() {
	if (connectionHandle) {
		BLEDevice device(connectionHandle);
		BTstack.bleDisconnect(&device);
		connectionHandle = 0;
	}
}

// Pico data receive callback

static int gattWriteCallback(uint16_t attribute_handle, uint8_t *data, uint16_t byteCount) {
	if (attribute_handle == rxCharacteristic) {
		int available = RECV_BUF_SIZE - bleBytesAvailable;
		if (byteCount > available) {
			overRuns++;
			byteCount = available;
		}
		memcpy(&bleRecvBuf[bleBytesAvailable], data, byteCount);
		bleBytesAvailable += byteCount;
	}
	if (attribute_handle == uartRxCharacteristic) {
		BLE_UART_ReceiveCallback(data, byteCount);
	}
	return 0;
}

static void updateConnectionState() { // PicoBLE
	if (!__isPicoW) return;

	if (USB_connected_to_IDE && !ideConnected()) {
		// lost connection to IDE; resume advertisting
		USB_connected_to_IDE = false;
		BLE_connected_to_IDE = false;
		BLE_resumeAdvertising();
	}
	if (!USB_connected_to_IDE) { // either not connected or connected via BLE
		if (Serial.available() > 0) {
			// new serial connection; disconnect BLE if it is connected
			bleDisconnect();
			BTstack.stopAdvertising();
			BLE_connected_to_IDE = false;
			// tell runtime that we've gotten a ping
			lastRcvTime = microsecs();
			USB_connected_to_IDE = true;
		}
	}
}

#define INTER_SEND_TIME 35

static int bleSendData(uint8_t *data, int byteCount) {
	// do not send more often than INTER_SEND_TIME msecs
	uint32 now = millisecs();
	if (lastSendTime > now) lastSendTime = 0; // clock wrap
	if ((now - lastSendTime) < INTER_SEND_TIME) return 0;
	lastSendTime = now;

	if (byteCount <= 0) return 0;
	if (byteCount > BLE_BUF_MAX) byteCount = BLE_BUF_MAX;

	int mtu = att_server_get_mtu(connectionHandle);
	if (byteCount > mtu) byteCount = mtu; // send at most MTU bytes

	// send byteCount bytes
	int err = att_server_notify(connectionHandle, txCharacteristic, data, byteCount);
	return err ? 0 : byteCount;
}

void BLE_start() {
	if (!__isPicoW) return;
	if (bleRunning) return; // BLE already running

	// Initialize three letter ID and name
	initBLEDeviceName("Pico");

	// add BLE service
	BTstack.addGATTService(new UUID(MB_SERVICE_UUID));
	txCharacteristic = BTstack.addGATTCharacteristicDynamic(new UUID(MB_CHARACTERISTIC_UUID_TX), ATT_PROPERTY_READ | ATT_PROPERTY_NOTIFY, BLE_BUF_MAX);
	rxCharacteristic = BTstack.addGATTCharacteristicDynamic(new UUID(MB_CHARACTERISTIC_UUID_RX), ATT_PROPERTY_WRITE | ATT_PROPERTY_WRITE_WITHOUT_RESPONSE, BLE_BUF_MAX);

	// add Nordic UART Service
	BTstack.addGATTService(new UUID(UART_SERVICE_UUID));
	uartTxCharacteristic = BTstack.addGATTCharacteristicDynamic(new UUID(UART_UUID_TX), ATT_PROPERTY_READ | ATT_PROPERTY_NOTIFY, BLE_BUF_MAX);
	uartRxCharacteristic = BTstack.addGATTCharacteristicDynamic(new UUID(UART_UUID_RX), ATT_PROPERTY_WRITE | ATT_PROPERTY_WRITE_WITHOUT_RESPONSE, BLE_BUF_MAX);

	// set callbacks
	BTstack.setBLEDeviceConnectedCallback(deviceConnectedCallback);
	BTstack.setBLEDeviceDisconnectedCallback(deviceDisconnectedCallback);
	BTstack.setGATTCharacteristicWrite(gattWriteCallback);

	// start BLE and advertising
	BTstack.setup();
	BLE_resumeAdvertising();
	show_BLE_ID();
	bleRunning = true;
}

void BLE_stop() {
	if (!__isPicoW) return;

	bleDisconnect();
	BLE_connected_to_IDE = false;
	bleRunning = false;
}

// BLE UART Support (Pico)

void BLE_UART_Send(uint8 *data, int byteCount) {
	if (!__isPicoW) return;

	if (byteCount <= 0) return;
	if (byteCount > BLE_BUF_MAX) byteCount = BLE_BUF_MAX;
	int err = att_server_notify(connectionHandle, uartTxCharacteristic, data, byteCount);
}

#endif

#if (CONFIG_IDF_TARGET_ESP32S3 || CONFIG_IDF_TARGET_ESP32C3) && ARDUINO_USB_MODE && ARDUINO_USB_CDC_ON_BOOT

#include "hal/usb_serial_jtag_ll.h"

static int serialWrite(uint8 *buf, int count) {
	// Serial (HWCDC) in arduino-esp32 2.0.17 can miss the interrupt that drains its send buffer,
	// leaving a reply unsent until the next write. Flushing the FIFO commits a packet (zero-length
	// if the FIFO is empty) and the host's pickup of that packet raises the interrupt again.
	int sent = Serial.write(buf, count);
	if (sent > 0) usb_serial_jtag_ll_txfifo_flush();
	return sent;
}

#elif (defined(ARDUINO_BBC_MICROBIT_V2) || defined(CALLIOPE_V3)) && !defined(BLE_IDE)

// The nRF5 Arduino core's Serial.write() has no transmit buffer: it waits for each byte to leave
// the UART (87 usecs at 115200 baud), so a 40-byte message stalls the VM for 3.5 msecs. Instead,
// switch UART0 to UARTE mode and send with EasyDMA, as serialPrims.cpp does for UARTE1, and
// return at once. Bytes are copied to ideTxBuf because outBuf can change during the transfer.
// Receive still goes through the core's interrupt handler, which reads the legacy RXD register;
// that register is not in the UARTE register map but works, as it has for UARTE1 in serialPrims.cpp.
// Once UARTE mode is on, Serial.write() must not be used on UART0 (see consolePrint).

static uint8 ideTxBuf[256];
static int ideTxActive = false; // a DMA transfer was started and its ENDTX not yet seen

static int serialWrite(uint8 *buf, int count) {
	if (NRF_UARTE0->ENABLE != UARTE_ENABLE_ENABLE_Enabled) {
		// first call, or Serial.begin() has run since (see restartSerial())
		NRF_UARTE0->ENABLE = UARTE_ENABLE_ENABLE_Enabled;
		ideTxActive = false;
	}
	if (ideTxActive && !NRF_UARTE0->EVENTS_ENDTX) return 0; // last transfer is still in progress
	if (count <= 0) return 0;
	if (count > (int) sizeof(ideTxBuf)) count = sizeof(ideTxBuf);

	memcpy(ideTxBuf, buf, count);
	NRF_UARTE0->EVENTS_ENDTX = 0;
	NRF_UARTE0->TXD.PTR = (uint32_t) ideTxBuf;
	NRF_UARTE0->TXD.MAXCNT = count;
	NRF_UARTE0->TASKS_STARTTX = 1;
	ideTxActive = true;
	return count;
}

#else

static int serialWrite(uint8 *buf, int count) { return Serial.write(buf, count); }

#endif

#if defined(BLE_IDE) || defined(BLE_PICO)

// IDE receive and send (same for both version of BLE)

int recvBytes(uint8 *buf, int count) {
	int bytesRead;

	updateConnectionState();

	if (!BLE_connected_to_IDE || USB_connected_to_IDE) { // USB wins; use Serial
		bytesRead = Serial.available();
		if (bytesRead <= 0) return 0; // -1 if Serial not ready; readBytes() would wait for timeout
		if (bytesRead > count) bytesRead = count; // there is only enough room for count bytes
		return Serial.readBytes((char *) buf, bytesRead);
	}

	// use BLE connection
	bytesRead = (count < bleBytesAvailable) ? count : bleBytesAvailable;
	if (bytesRead == 0) return 0;

	memcpy(buf, bleRecvBuf, bytesRead); // copy bytes to buf

	int remainingBytes = bleBytesAvailable - bytesRead;
	if (remainingBytes > 0) {
		// remove bytesRead bytes from bleRecvBuf
		memcpy(bleRecvBuf, &bleRecvBuf[bytesRead], remainingBytes);
	}
	bleBytesAvailable = remainingBytes;

	return bytesRead;
}

int sendBytes(uint8 *buf, int start, int end) {
	// Send bytes buf[start] through buf[end - 1] and return the number of bytes sent.

	if (!BLE_connected_to_IDE || USB_connected_to_IDE) { // USB wins; use Serial
		// don't send serial data too often (needed on boards with USB serial)
		uint32 now = millisecs();
		if (lastSendTime > now) lastSendTime = 0; // clock wrap
		if ((now - lastSendTime) < 15) return 0;
		lastSendTime = now;

		return serialWrite(&buf[start], end - start);
	}

	// use BLE connection
	return bleSendData(&buf[start], end - start);
}

#else

// BLE not supported -- use serial communications only

int recvBytes(uint8 *buf, int count) {
	int bytesRead = Serial.available();
	if (bytesRead <= 0) return 0; // -1 if Serial not ready; readBytes() would wait for timeout
	if (bytesRead > count) bytesRead = count; // there is only enough room for count bytes
	return Serial.readBytes((char *) buf, bytesRead);
}

int sendBytes(uint8 *buf, int start, int end) {
	// Send bytes buf[start] through buf[end - 1] and return the number of bytes sent.

	return serialWrite(&buf[start], end - start);
}

// stubs for non-BLE:
void BLE_start() { }
void BLE_stop() { }
void BLE_pauseAdvertising() { }
void BLE_resumeAdvertising() { }
//void setAdvertisingInterval(int minInterval, int maxInterval);

#endif

void restartSerial() {
	// Needed to work around a micro:bit issue that Serial can lock up during Flash compaction.

#if (defined(ARDUINO_BBC_MICROBIT_V2) || defined(CALLIOPE_V3)) && !defined(BLE_IDE)
	// let a DMA transfer in progress finish; serialWrite() re-enables UARTE mode
	uint32 start = microsecs();
	while (ideTxActive && !NRF_UARTE0->EVENTS_ENDTX &&
		((microsecs() - start) < 30000)) { }
#endif
	Serial.end();
	Serial.begin(115200);
}

// BLE enable/disable functions (do nothing on non-BLE boards)

#define BLE_DISABLED_FILE "/_BLE_DISABLED_"

void BLE_setEnabled(int enableFlag) {
	// Invoked by BLE command to enable/diable BLE. Feature not supported on nRF52 boards.

	#if defined(ARDUINO_ARCH_ESP32) || defined(RP2040_PHILHOWER)
		// Disable BLE connections from IDE if BLE_DISABLED_FILE file exists.

		if (enableFlag) {
			deleteFile(BLE_DISABLED_FILE);
		} else {
			createFile(BLE_DISABLED_FILE);
		}
	#elif defined(NRF52)
		// xxx todo: use user settings registers or Flash page just before persistent code store
	#endif

	if (enableFlag) {
		BLE_start();
	} else {
		BLE_stop();
	}

	BLE_allowShutdown = false;
}

int BLE_isEnabled() {
	#if defined(SPRINGBOT)
		BLE_allowShutdown = true; // only allow BLE shutdown on Springbot boards for now
	#endif

	#if defined(ARDUINO_ARCH_ESP32) || defined(RP2040_PHILHOWER)
		if (fileExists(BLE_DISABLED_FILE)) {
			BLE_allowShutdown = false;
			return false;
		}
		return true;
	#elif defined(NRF52)
		// xxx todo: use user settings registers or Flash page just before persistent code store
		return true;
	#endif

	// board does not support BLE
	BLE_allowShutdown = false;
	return false;
}

#if defined(NEZHA_ESP32)

extern "C" void suspendIDEComm() {
	if (BLE_isEnabled()) {
		BLE_stop();
		BLE_connected_to_IDE = false;
	}
	Serial.end();
	USB_connected_to_IDE = false;
	clearIDECommBuffers();
}

extern "C" void resumeIDEComm() {
	if (BLE_isEnabled()) {
		BLE_start();
	}
	clearIDECommBuffers();
	Serial.begin(115200);
}

#endif
