/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Copyright 2018 John Maloney, Bernat Romagosa, and Jens Mönig

// sensorPrims.cpp - Microblocks I2C, SPI, tilt, and temperature primitives
// John Maloney, May 2018

#include <Arduino.h>
#include <SPI.h>
#include <Wire.h>
#include <stdio.h>
#include <stdlib.h>

#include "mem.h"
#include "interp.h"

#if defined(NEZHA_ESP32)
	#include <NezhaMicroBlocks.h> // nezha_microblocks library (lib_deps)
#endif

#if defined(PICO_ED) || defined(XRP) || defined(GIZMO_MECHATRONICS) || \
	defined(ARDUINO_SEEED_XIAO_RP2350)
		#define Wire Wire1
#endif

#if defined(MAKERPORT_V2) || defined(MAKERPORT_V3)
	#define MAKERPORT_ACCEL
#endif

// Override the default i2c pins on some boards

#if defined(XRP_2350)
	#define PIN_WIRE_SCL 39
	#define PIN_WIRE_SDA 38
#elif defined(PICO_ED) || defined(XRP)
	#define PIN_WIRE_SCL 19
	#define PIN_WIRE_SDA 18
#elif defined(GIZMO_MECHATRONICS)
	#define PIN_WIRE_SCL 3
	#define PIN_WIRE_SDA 2
#elif defined(WUKONG2040)
	#define PIN_WIRE_SCL 17
	#define PIN_WIRE_SDA 16
#elif defined(PI_BODY)
	#define PIN_WIRE_SCL 1
	#define PIN_WIRE_SDA 0
#elif defined(ARDUINO_Mbits)
	// Note: SDA and SCL are reversed from most other ESP32 boards!
	#define PIN_WIRE_SCL 21
	#define PIN_WIRE_SDA 22
#elif defined(COCUBE)
	#define PIN_WIRE_SCL 22
	#define PIN_WIRE_SDA 21
#elif defined(XESGAME)
	#define PIN_WIRE_SCL 15
	#define PIN_WIRE_SDA 21
#elif defined(ARDUINO_M5Stick_C2)
	#define PIN_WIRE_SCL 33
	#define PIN_WIRE_SDA 32
#elif defined(HALOCODE) || defined(LUWU_CYKEBOT)
	#define PIN_WIRE_SCL 18
	#define PIN_WIRE_SDA 19
#elif defined(FUTURE_LITE) || defined(M5_CARDPUTER) || defined(M5_DIN_METER) || \
	defined(M5_ATOMS3LITE) || defined(M5_ATOMS3)
	#define PIN_WIRE_SCL 1
	#define PIN_WIRE_SDA 2
#elif defined(TX_FT_BOX)
	#define PIN_WIRE_SCL 40
	#define PIN_WIRE_SDA 39
#elif defined(CHAONENG)
	#define PIN_WIRE_SCL 25
	#define PIN_WIRE_SDA 26
#elif defined(GRAPEBIT)
	#define PIN_WIRE_SCL 7
	#define PIN_WIRE_SDA 6
#elif defined(DF_K10)
	#define PIN_WIRE_SCL I2C_SCL_PIN
	#define PIN_WIRE_SDA I2C_SDA_PIN
#elif defined(M5Atom_Matrix) || defined(M5Atom_Lite) || defined(ARDUINO_M5Atom_Lite_ESP32)
	#define PIN_WIRE_SCL 21
	#define PIN_WIRE_SDA 25
#elif defined(M5Stick_S3)
	#define PIN_WIRE_SCL 10
	#define PIN_WIRE_SDA 9
#elif defined(ARDUINO_M5Stack_ATOMS3)
	#define PIN_WIRE_SCL 1
	#define PIN_WIRE_SDA 2
#elif defined(ARDUINO_SEEED_XIAO_RP2350)
	#define PIN_WIRE_SCL 7
	#define PIN_WIRE_SDA 6
#elif defined(METRO_S3)
	#define PIN_WIRE_SCL 48
	#define PIN_WIRE_SDA 47
#elif defined(DUELink)
	// 0 and 1 are edge connector pins 19 and 20 or DUELink standard pins 16 and 15
	#undef PIN_WIRE_SCL
	#undef PIN_WIRE_SDA
	#define PIN_WIRE_SCL 1
	#define PIN_WIRE_SDA 0
#elif defined(DOMINO4_CWA)
	#define PIN_WIRE_SCL 18
	#define PIN_WIRE_SDA 17
#elif defined(SPRINGBOT)
	#define PIN_WIRE_SCL 4
	#define PIN_WIRE_SDA 5
#elif !defined(PIN_WIRE_SCL)
	#if defined(PIN_WIRE0_SCL)
		#define PIN_WIRE_SCL PIN_WIRE0_SCL
		#define PIN_WIRE_SDA PIN_WIRE0_SDA
	#elif defined(ARDUINO_ARCH_ESP32)
		#define PIN_WIRE_SCL SCL
		#define PIN_WIRE_SDA SDA
	#endif
#endif

// i2c helper functions

static int wireStarted = false;

int hasI2CPullups() {
	// Return true if the board has pullup resistors on the i2c pins.
	// To avoid hanging, do not use Wire if I2C lines do not have pullups.

	// First, drive the I2C lines low to discharge them
	pinMode(PIN_WIRE_SCL, OUTPUT);
	pinMode(PIN_WIRE_SDA, OUTPUT);
	digitalWrite(PIN_WIRE_SCL, LOW);
	digitalWrite(PIN_WIRE_SDA, LOW);

	// Switch to input mode
	pinMode(PIN_WIRE_SCL, INPUT);
	pinMode(PIN_WIRE_SDA, INPUT);

	wireStarted = false; // force Wire to be restarted

	// Both SCL and SDA should read high if those pins have pullups
	return ((digitalRead(PIN_WIRE_SCL) == HIGH) && (digitalRead(PIN_WIRE_SDA) == HIGH));
}

static void startWire() {
	#if !defined(ESP8266) && !defined(DUELink)
		// Ensure Wire is stopped before setting pins.
		Wire.end();
	#endif
	#if defined(ARDUINO_ARCH_RP2040) || defined(DUELink)
		Wire.setSDA(PIN_WIRE_SDA);
		Wire.setSCL(PIN_WIRE_SCL);
	#elif defined(ARDUINO_ARCH_ESP32)
		#if defined(NEZHA_ESP32)
			// External (RJ11) bus. The internal bus, SDA 39 / SCL 38, carries the
			// gyro, mic, speaker and expansion MCU and is not exposed here.
			// Set at compile time rather than by i2cSetPins because 40 and 41 are
			// reserved pins, and primI2cSetPins rejects those via mapDigitalPinNum.
			Wire.setPins(41, 40);
		#else
			Wire.setPins(PIN_WIRE_SDA, PIN_WIRE_SCL);
		#endif
	#elif defined(ESP8266)
		Wire.pins(PIN_WIRE_SDA, PIN_WIRE_SCL);
	#endif

	#if defined(ARDUINO_ARCH_SAMD)
		// Some Adafruit SAMD21 boards lack external pullups.
		// To avoid hang on I2C operations, do not start Wire if the I2C lines are not high.
		if (!hasI2CPullups()) return;
	#endif

	Wire.begin();
	Wire.setClock(400000); // i2c fast mode (seems pretty ubiquitous among i2c devices)
	#if defined(ARDUINO_ARCH_RP2040)
		// Needed on RP2040 to reset the I2C bus after a timeout
		Wire.setTimeout(100, true);
	#endif
	wireStarted = true;

	// Ping the DUELink address so any connected DUELink modules will use I2C mode.
	// This must be the first I2C transaction after power up.
	Wire.beginTransmission(82);
	Wire.endTransmission();
}

int readI2CReg(int deviceID, int reg) {
	if (!wireStarted) startWire();
	if (!wireStarted) return -100; // could not start I2C; missing pullup resistors?

	Wire.beginTransmission(deviceID);
	Wire.write(reg);
	#if defined(ARDUINO_ARCH_ESP32)
		// This is needed to avoid error reports on ESP32.
		int error = Wire.endTransmission();
	#else
		int error = Wire.endTransmission((bool) false);
	#endif
	if (error) {
		taskSleep(5);
		return -error; // error; bad device ID?
	}

	#if defined(NRF51)
		noInterrupts();
		Wire.requestFrom(deviceID, 1);
		interrupts();
	#else
		Wire.requestFrom(deviceID, 1);
	#endif

	return Wire.available() ? Wire.read() : 0;
}

void writeI2CReg(int deviceID, int reg, int value) {
	if (!wireStarted) startWire();
	if (!wireStarted) return;

	Wire.beginTransmission(deviceID);
	Wire.write(reg);
	Wire.write(value);
	int error = Wire.endTransmission();
	if (error) {
		reportNum("i2c write error", error);
		taskSleep(5);
	}
}

#if defined(ARDUINO_BBC_MICROBIT_V2) || defined(CALLIOPE_V3) || \
	defined(ARDUINO_SEEED_XIAO_NRF52840_SENSE) || defined(M5Stick_S3)

#define HAS_INTERNAL_I2C 1

#if defined(DUELink)
	// DUELink pins 52 and 47 are the downlink connector
	TwoWire Wire1 = TwoWire(PA2, PA3);
#endif

static int internalWireStarted = false;

static void startInternalWire() {
	#if defined(M5Stick_S3)
		#define M5Stick_S3_INTERNAL_SDA 47
		#define M5Stick_S3_INTERNAL_SCL 48
		Wire1.setPins(M5Stick_S3_INTERNAL_SDA, M5Stick_S3_INTERNAL_SCL);
	#endif
	Wire1.begin();
	Wire1.setClock(400000); // i2c fast mode (seems pretty ubiquitous among i2c devices)
	internalWireStarted = true;
}

int readInternalI2CReg(int deviceID, int reg) {
	if (!internalWireStarted) startInternalWire();
	Wire1.beginTransmission(deviceID);
	Wire1.write(reg);
	int error = Wire1.endTransmission();
	if (error) return -error; // error; bad device ID?

	Wire1.requestFrom(deviceID, 1);
	return Wire1.available() ? Wire1.read() : 0;
}

void writeInternalI2CReg(int deviceID, int reg, int value) {
	if (!internalWireStarted) startInternalWire();
	Wire1.beginTransmission(deviceID);
	Wire1.write(reg);
	Wire1.write(value);
	Wire1.endTransmission();
}

#endif

// other helper functions

static inline int fix16bitSign(int n) {
	if (n >= 32768) n -= 65536; // negative 16-bit value
	return n;
}

// i2c prims

OBJ primI2cGet(OBJ *args) {
	if (!isInt(args[0]) || !isInt(args[1])) return fail(needsIntegerError);
	int deviceID = obj2int(args[0]);
	int registerID = obj2int(args[1]);
	if ((deviceID < 0) || (deviceID > 127)) return fail(i2cDeviceIDOutOfRange);
	if ((registerID < 0) || (registerID > 255)) return fail(i2cRegisterIDOutOfRange);

	return int2obj(readI2CReg(deviceID, registerID));
}

OBJ primI2cSet(OBJ *args) {
	if (!isInt(args[0]) || !isInt(args[1]) || !isInt(args[2])) return fail(needsIntegerError);
	int deviceID = obj2int(args[0]);
	int registerID = obj2int(args[1]);
	int value = obj2int(args[2]);
	if ((deviceID < 0) || (deviceID > 127)) return fail(i2cDeviceIDOutOfRange);
	if ((registerID < 0) || (registerID > 255)) return fail(i2cRegisterIDOutOfRange);
	if ((value < 0) || (value > 255)) return fail(i2cValueOutOfRange);

	writeI2CReg(deviceID, registerID, value);
	return falseObj;
}

// internal i2c primitives

#if defined(HAS_INTERNAL_I2C)

static OBJ primInternalI2cGet(int argCount, OBJ *args) {
	if (!isInt(args[0]) || !isInt(args[1])) return fail(needsIntegerError);
	int deviceID = obj2int(args[0]);
	int registerID = obj2int(args[1]);
	if ((deviceID < 0) || (deviceID > 127)) return fail(i2cDeviceIDOutOfRange);
	if ((registerID < 0) || (registerID > 255)) return fail(i2cRegisterIDOutOfRange);

	return int2obj(readInternalI2CReg(deviceID, registerID));
}

static OBJ primInternalI2cSet(int argCount, OBJ *args) {
	if (!isInt(args[0]) || !isInt(args[1]) || !isInt(args[2])) return fail(needsIntegerError);
	int deviceID = obj2int(args[0]);
	int registerID = obj2int(args[1]);
	int value = obj2int(args[2]);
	if ((deviceID < 0) || (deviceID > 127)) return fail(i2cDeviceIDOutOfRange);
	if ((registerID < 0) || (registerID > 255)) return fail(i2cRegisterIDOutOfRange);
	if ((value < 0) || (value > 255)) return fail(i2cValueOutOfRange);

	writeInternalI2CReg(deviceID, registerID, value);
	return falseObj;
}

#else

static OBJ primInternalI2cGet(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }
static OBJ primInternalI2cSet(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }

#endif

OBJ primI2cExists(int argCount, OBJ *args) {
	// Return true if there is an i2c device at the given address. Used for i2c scanning.

	if ((argCount < 1) || !isInt(args[0])) return falseObj;
	int i2cAddress = obj2int(args[0]);
	if ((i2cAddress < 0) || (i2cAddress > 127)) return falseObj;

	if (!wireStarted) startWire();
	if (!wireStarted) return falseObj;

	Wire.beginTransmission(i2cAddress);
	int error = Wire.endTransmission();
	return error ? falseObj : trueObj;
}

static OBJ primI2cRead(int argCount, OBJ *args) {
	// Read multiple bytes from the given I2C device into the given list and return the
	// number of bytes read. The list size determines the number of bytes to read (up to a
	// max of 32). This operation is usually preceded by an I2C write to request some data.

	if ((argCount < 2) || !isInt(args[0])) return zeroObj;
	int deviceID = obj2int(args[0]);
	if ((deviceID < 0) || (deviceID > 127)) return fail(i2cDeviceIDOutOfRange);
	OBJ obj = args[1];
	int count = 0;
	uint8 *bytes = NULL; // will point to byte array bytes if obj is a byte array

	if (IS_TYPE(obj, ListType)) {
		count = obj2int(FIELD(obj, 0));
	} else if (IS_TYPE(obj, ByteArrayType)) {
		count = BYTES(obj);
		bytes = (uint8 *) &FIELD(obj, 0);
	} else {
		return fail(needsByteArray);
	}
	if (count <= 0) return zeroObj;
	if (count > 32) count = 32; // the Arduino Wire library limits reads to a max of 32 bytes

	if (!wireStarted) startWire();
	if (!wireStarted) return zeroObj;

	taskSleep(-1); // do background tasks sooner
	#if defined(NRF51)
		noInterrupts();
		Wire.requestFrom(deviceID, count);
		interrupts();
	#else
		Wire.requestFrom(deviceID, count);
	#endif

	for (int i = 0; i < count; i++) {
		uint8 byte = Wire.available() ? Wire.read() : 255; // 255 if no data available
		if (bytes) {
			bytes[i] = byte;
		} else {
			FIELD(obj, i + 1) = int2obj(byte);
		}
	}
	return int2obj(count);
}

static OBJ primI2cWrite(int argCount, OBJ *args) {
	// Write one or multiple bytes to the given I2C device. If the second argument is an
	// integer, write it as a single byte. If it is a byte array or list of bytes, write them.
	// The list should contain integers in the range 0..255.

	if ((argCount < 2) || !isInt(args[0])) return zeroObj;
	int deviceID = obj2int(args[0]);
	if ((deviceID < 0) || (deviceID > 127)) return fail(i2cDeviceIDOutOfRange);
	OBJ data = args[1];
	int stop = ((argCount < 3) || (trueObj == args[2]));

	if (!wireStarted) startWire();
	if (!wireStarted) return falseObj;

	taskSleep(-1); // do background tasks sooner
	Wire.beginTransmission(deviceID);
	if (isInt(data)) {
		int byteValue = obj2int(data);
		if ((byteValue < 0) || (byteValue > 255)) fail(i2cValueOutOfRange);
		Wire.write(byteValue & 255);
	} else if (IS_TYPE(data, ListType)) {
		int count = obj2int(FIELD(data, 0));
		for (int i = 0; i < count; i++) {
			OBJ item = FIELD(data, i + 1);
			if (isInt(item)) {
				int byteValue = obj2int(item);
				if ((byteValue < 0) || (byteValue > 255)) fail(i2cValueOutOfRange);
				Wire.write(byteValue & 255);
			} else {
				fail(i2cValueOutOfRange);
			}
		}
	} else if (IS_TYPE(data, ByteArrayType)) {
		uint8 *src = (uint8 *) &FIELD(data, 0);
		int count = BYTES(data);
		for (int i = 0; i < count; i++) {
			Wire.write(*src++);
		}
	} else if (IS_TYPE(data, StringType)) {
		uint8 *src = (uint8 *) obj2str(data);
		int count = strlen((char *) src);
		for (int i = 0; i < count; i++) {
			Wire.write(*src++);
		}
	}
	int error = Wire.endTransmission(stop);
	if (error) taskSleep(5); // sleep a bit if error occurred; do not print error message

	return falseObj;
}

static OBJ primI2cSetClockSpeed(int argCount, OBJ *args) {
	if ((argCount < 1) || !isInt(args[0])) return falseObj;
	int newSpeed = obj2int(args[0]);
	if (newSpeed > 1) {
		if (!wireStarted) startWire();
		if (!wireStarted) return falseObj;
		Wire.setClock(newSpeed);
	}
	return falseObj;
}

#if defined(ARDUINO_ARCH_RP2040)

static int legal_rp2040_SDA_pin(int pin) {
	if ((pin < 0) || (pin > 29)) return false;
	return (&Wire != &Wire1) ? ((pin % 4) == 0) : ((pin % 4) == 2);
}

static int legal_rp2040_SCL_pin(int pin) {
	if ((pin < 0) || (pin > 29)) return false;
	return (&Wire != &Wire1) ? ((pin % 4) == 1) : ((pin % 4) == 3);
}

#endif

static OBJ primI2cSetPins(int argCount, OBJ *args) {
	if (argCount < 2) return fail(notEnoughArguments);
	if (!isInt(args[0]) || !isInt(args[1])) return fail(needsIntegerError);
	int pinSDA = obj2int(args[0]);
	int pinSCL = obj2int(args[1]);

	#if defined(ARDUINO_ARCH_ESP32) || defined(NRF52_SERIES)
		// mapDigitalPinNum() returns -1 for reserved or out of range pins
		if ((mapDigitalPinNum(pinSDA) < 0) || (mapDigitalPinNum(pinSCL) < 0)) return fail(badPinError);

		Wire.end();
		Wire.setPins(pinSDA, pinSCL);
		Wire.begin();
		Wire.setClock(400000);
	#elif defined(ESP8266)
		Wire.begin(pinSDA, pinSCL);
		Wire.setClock(400000);
	#elif defined(ARDUINO_ARCH_RP2040)
		if (!legal_rp2040_SDA_pin(pinSDA)) return falseObj;
		if (!legal_rp2040_SCL_pin(pinSCL)) return falseObj;

		// stop Wire and set pins
		Wire.end();
		Wire.setSDA(pinSDA);
		Wire.setSCL(pinSCL);

		// restart Wire
		Wire.begin();
		Wire.setClock(400000);
		#if defined(ARDUINO_ARCH_RP2040)
			// Needed on RP2040 to reset the I2C bus after a timeout
			Wire.setTimeout(100, true);
		#endif
	#else
		return fail(primitiveNotImplemented);
	#endif
	wireStarted = true; // so the next I2C operation does not restart Wire on the default pins
	return falseObj;
}

// SPI prims

#if defined(PICO_ED)
	#define SPI SPI1
	#define PIN_SPI_MISO (8u)
	#define PIN_SPI_SS   (9u)
	#define PIN_SPI_SCK  (10u)
	#define PIN_SPI_MOSI (11u)
#elif defined(WUKONG2040)
	#define PIN_SPI_MISO (4u)
	#define PIN_SPI_SS   (5u)
	#define PIN_SPI_SCK  (2u)
	#define PIN_SPI_MOSI (3u)
#elif defined(STEAMaker) || defined(FOXBIT)
	// edge pins 13-16: 18, 19, 23, 5
	#define PIN_SPI_SCK  (18u)
	#define PIN_SPI_MISO (19u)
	#define PIN_SPI_MOSI (23u)
	#define PIN_SPI_SS   (5u)
#elif defined(DOMINO4_CWA)
	#define PIN_SPI_MISO (38u)
	#define PIN_SPI_SS   (35u)
	#define PIN_SPI_SCK  (36u)
	#define PIN_SPI_MOSI (37u)
#elif defined(SPRINGBOT)
	#define PIN_SPI_MISO (37u)
	#define PIN_SPI_SS   (34u)
	#define PIN_SPI_SCK  (36u)
	#define PIN_SPI_MOSI (35u)
#elif defined(ARDUINO_ARCH_RP2040) && !defined(PIN_SPI_MISO)
	#define PIN_SPI_MISO PIN_SPI0_MISO
	#define PIN_SPI_MOSI PIN_SPI0_MOSI
	#define PIN_SPI_SCK  PIN_SPI0_SCK
#endif

#if defined(ESP8266) || defined(ESP32) || defined(ARDUINO_TEENSY40) || defined(ARDUINO_TEENSY41)
	#define BitOrder int
#endif

static int spiSpeed = 1000000;
static int spiMode = SPI_MODE0;
static BitOrder spiBitOrder = MSBFIRST;

void initSPI() {
	// *** Do not set the pin mode of the SPI MISO and SCL pins! ***
	// Doing that causes turnOffPins() to switch them back into GPIO input
	// pins when the stop button is pressed, which makes SPI stop working.
	#if defined(PICO_ED) || defined(WUKONG2040)
		setPinMode(PIN_SPI_SS, OUTPUT);
		SPI.setRX(PIN_SPI_MISO);
		SPI.setCS(PIN_SPI_SS);
		SPI.setSCK(PIN_SPI_SCK);
		SPI.setTX(PIN_SPI_MOSI);
	#elif defined(DUELink)
		if (DUE_HAS_EDGE_CONNECTOR) {
			SPI.setSCLK(mapDigitalPinNum(13));
			SPI.setMISO(mapDigitalPinNum(14));
			SPI.setMOSI(mapDigitalPinNum(15));
		} else {
			SPI.setSCLK(mapDigitalPinNum(12));
			SPI.setMISO(mapDigitalPinNum(13));
			SPI.setMOSI(mapDigitalPinNum(14));
		}
	#endif
	SPI.begin();
	SPI.beginTransaction(SPISettings(spiSpeed, spiBitOrder, spiMode));
}

OBJ primSPISend(OBJ *args) {
	OBJ arg = args[0];
	if (isInt(arg)) {
		unsigned data = obj2int(arg);
		if (data > 255) return fail(i2cValueOutOfRange);
		initSPI();
		SPI.transfer(data); // send data byte to the slave
		SPI.endTransaction();
	} else if (objType(arg) == ByteArrayType) {
		unsigned char *data = (unsigned char *) &FIELD(arg, 0);
		int byteCount = BYTES(arg);
		initSPI();
		for (int i = 0; i < byteCount; i++) {
			SPI.transfer(data[i]);
		}
		SPI.endTransaction();
	} else {
		return fail(needsIntegerError);
	}
	return falseObj;
}

OBJ primSPIRecv(OBJ *args) {
	initSPI();
	int result = SPI.transfer(0); // send a zero byte while receiving a data byte from slave
	SPI.endTransaction();
	return int2obj(result);
}

OBJ primSPISetup(int argCount, OBJ *args) {
	// Set SPI speed, mode, and "channel" (i.e. chip enable pin).
	// The mode parameter is optional and defaults to Mode 0.
	// The channel parameter is used only on Linux-based systems.
	// Bit order is always MSBFIRST.

	if ((argCount < 1) || !isInt(args[0])) { return falseObj; }
	spiSpeed = obj2int(args[0]);
	int mode = ((argCount > 1) && isInt(args[1])) ? obj2int(args[1]) : 0;
	switch (mode) {
		case 0: spiMode = SPI_MODE0; break;
		case 1: spiMode = SPI_MODE1; break;
		case 2: spiMode = SPI_MODE2; break;
		case 3: spiMode = SPI_MODE3; break;
		default: spiMode = SPI_MODE0;
	}
	spiBitOrder = MSBFIRST;
	if ((argCount > 3) && IS_TYPE(args[3], StringType) && strcmp(obj2str(args[3]), "LSB")) {
		spiBitOrder = LSBFIRST;
	}
	return falseObj;
}

OBJ primSPIExchange(int argCount, OBJ *args) {
	if ((argCount < 1) || (objType(args[0]) != ByteArrayType)) return falseObj;

	unsigned char *data = (unsigned char *) &FIELD(args[0], 0);
	int byteCount = BYTES(args[0]);
	initSPI();
	for (int i = 0; i < byteCount; i++) {
		data[i] = SPI.transfer(data[i]);
	}
	SPI.endTransaction();
	return falseObj;
}

// Accelerometer and Temperature

int accelStarted = false;

#if defined(ARDUINO_BBC_MICROBIT) || defined(ARDUINO_SINOBIT)

typedef enum {
	accel_unknown = -1,
	accel_none = 0,
	accel_MMA8653 = 1,
	accel_LSM303 = 2,
	accel_FXOS8700 = 3,
} AccelerometerType_t;

static AccelerometerType_t accelType = accel_unknown;

#define MMA8653_ID 29
#define LSM303_ID 25
#define FXOS8700_ID 30

static void startAccelerometer() {
	if (0x5A == readI2CReg(MMA8653_ID, 0x0D)) {
		accelType = accel_MMA8653;
		writeI2CReg(MMA8653_ID, 0x2A, 1); // 800 Hz sample rage (max)
	} else if (0x33 == readI2CReg(LSM303_ID, 0x0F)) {
		accelType = accel_LSM303;
		writeI2CReg(LSM303_ID, 0x20, 0x8F); // 1620 Hz sample rate, low power, all axes
		writeI2CReg(LSM303_ID, 0x23, 0); // clear BDU bit in case it was set by Makecode
	} else if (0xC7 == readI2CReg(FXOS8700_ID, 0x0D)) {
		accelType = accel_FXOS8700;
		writeI2CReg(FXOS8700_ID, 0x2A, 0); // turn off chip before configuring
		writeI2CReg(FXOS8700_ID, 0x2A, 3); // 800 Hz sample rate (max), fast read, turn on
	} else {
		accelType = accel_none;
	}
	delay(2);
	accelStarted = true;
}

static int readAcceleration(int registerID) {
	if (!accelStarted) startAccelerometer();
	int sign = -1;
	int val = 0;
	switch (accelType) {
	case accel_MMA8653:
		val = readI2CReg(MMA8653_ID, registerID);
		break;
	case accel_LSM303:
		if (1 == registerID) { val = readI2CReg(LSM303_ID, 0x29); sign = 1; } // x-axis
		if (3 == registerID) val = readI2CReg(LSM303_ID, 0x2B); // y-axis
		if (5 == registerID) val = readI2CReg(LSM303_ID, 0x2D); // z-axis
		break;
	case accel_FXOS8700:
		val = readI2CReg(FXOS8700_ID, registerID);
		break;
	default:
		val = 0;
		break;
	}
	val = (val >= 128) ? (val - 256) : val; // value is a signed byte
	if (val < -127) val = -127; // keep in range -127 to 127
	val = sign * ((val * 200) / 127); // scale to range 0-200 and multiply by sign
	return val;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.

	if (!accelStarted) startAccelerometer();
	switch (accelType) {
	case accel_MMA8653:
		if (range > 2) range = 2;
		writeI2CReg(MMA8653_ID, 0x2A, 0); // turn off
		writeI2CReg(MMA8653_ID, 0x0E, range);
		writeI2CReg(MMA8653_ID, 0x2A, 1); // 800 Hz sample rage (max)
		break;
	case accel_LSM303:
		writeI2CReg(LSM303_ID, 0x23, (range << 4));
		break;
	case accel_FXOS8700:
		if (range > 2) range = 2;
		writeI2CReg(FXOS8700_ID, 0x0E, range);
		break;
	default:
		break;
	}
}

static int readTemperature() {
	volatile int *startReg = (int *) 0x4000C000;
	volatile int *readyReg = (int *) 0x4000C100;
	volatile int *tempReg = (int *) 0x4000C508;

	*startReg = 1;
	while (!(*readyReg)) { /* busy wait */ }
	return (*tempReg / 4) - 6; // callibrated at 26 degrees C using average of 3 micro:bits
}

#elif defined(ARDUINO_BBC_MICROBIT_V2) || defined(CALLIOPE_V3)

typedef enum {
	accel_unknown = -1,
	accel_none = 0,
	accel_MMA8653 = 1,
	accel_LSM303 = 2,
	accel_FXOS8700 = 3,
} AccelerometerType_t;

static AccelerometerType_t accelType = accel_unknown;

#define MMA8653_ID 29
#define LSM303_ID 25
#define FXOS8700_ID 30

static void startAccelerometer() {
	if (0x5A == readInternalI2CReg(MMA8653_ID, 0x0D)) {
		accelType = accel_MMA8653;
		writeInternalI2CReg(MMA8653_ID, 0x2A, 1); // 800 Hz sample rage (max)
	} else if (0x33 == readInternalI2CReg(LSM303_ID, 0x0F)) {
		accelType = accel_LSM303;
		writeInternalI2CReg(LSM303_ID, 0x20, 0x8F); // 1620 Hz sample rate, low power, all axes
		writeInternalI2CReg(LSM303_ID, 0x23, 0); // clear BDU bit in case it was set by Makecode
	} else if (0xC7 == readInternalI2CReg(FXOS8700_ID, 0x0D)) {
		accelType = accel_FXOS8700;
		writeInternalI2CReg(FXOS8700_ID, 0x2A, 0); // turn off chip before configuring
		writeInternalI2CReg(FXOS8700_ID, 0x2A, 3); // 800 Hz sample rate, fast read, turn on
	} else {
		accelType = accel_none;
	}
	delay(2);
	accelStarted = true;
}

static int readAcceleration(int registerID) {
	if (!accelStarted) startAccelerometer();
	int sign = -1;
	int val = 0;
	switch (accelType) {
	case accel_MMA8653:
		val = readInternalI2CReg(MMA8653_ID, registerID);
		break;
	case accel_LSM303:
		if (1 == registerID) { val = readInternalI2CReg(LSM303_ID, 0x29); sign = 1; } // x-axis
		if (3 == registerID) val = readInternalI2CReg(LSM303_ID, 0x2B); // y-axis
		if (5 == registerID) val = readInternalI2CReg(LSM303_ID, 0x2D); // z-axis
		break;
	case accel_FXOS8700:
		val = readInternalI2CReg(FXOS8700_ID, registerID);
		break;
	default:
		val = 0;
		break;
	}
	val = (val >= 128) ? (val - 256) : val; // value is a signed byte
	if (val < -127) val = -127; // keep in range -127 to 127
	val = sign * ((val * 200) / 127); // scale to range 0-200 and multiply by sign

	#if defined(CALLIOPE_V3)
		// flip y and z on Calliope V3
		if ((3 == registerID) || (5 == registerID)) val = -val;
	#endif
	return val;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.

	if (!accelStarted) startAccelerometer();
	switch (accelType) {
	case accel_MMA8653:
		if (range > 2) range = 2;
		writeInternalI2CReg(MMA8653_ID, 0x2A, 0); // turn off
		writeInternalI2CReg(MMA8653_ID, 0x0E, range);
		writeInternalI2CReg(MMA8653_ID, 0x2A, 1); // 800 Hz sample rage (max)
		break;
	case accel_LSM303:
		writeInternalI2CReg(LSM303_ID, 0x23, (range << 4));
		break;
	case accel_FXOS8700:
		if (range > 2) range = 2;
		writeInternalI2CReg(FXOS8700_ID, 0x0E, range);
		break;
	default:
		break;
	}
}

static int readTemperature() {
	volatile int *startReg = (int *) 0x4000C000;
	volatile int *readyReg = (int *) 0x4000C100;
	volatile int *tempReg = (int *) 0x4000C508;

	*startReg = 1;
	while (!(*readyReg)) { /* busy wait */ }
	return (*tempReg / 4) - 6; // callibrated at 26 degrees C using average of 3 micro:bits
}

#elif defined(ARDUINO_CALLIOPE_MINI)

#define BMX055 24

static int readAcceleration(int registerID) {
	if (!accelStarted) {
		// Use accelerometer defaults: unfiltered sampling rate 2k Hz
		readI2CReg(BMX055, 5); // do a read operation to start accelerometer
		delay(2);
		accelStarted = true;
	}
	int val = 0;
	if (1 == registerID) val = readI2CReg(BMX055, 5); // x-axis
	if (3 == registerID) val = readI2CReg(BMX055, 3); // y-axis
	if (5 == registerID) val = readI2CReg(BMX055, 7); // z-axis

	val = (val >= 128) ? (val - 256) : val; // value is a signed byte
	if (val < -127) val = -127; // keep in range -127 to 127
	val = -((val * 200) / 127); // invert sign and scale to range 0-200
	if (5 == registerID) val = -val; // invert z-axis
	return val;
}

static int readTemperature() {
	int fudgeFactor = 2;
	return (readI2CReg(BMX055, 8) / 2) + 23 - fudgeFactor;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
	// See datasheet pg. 57, PMU_RANGE.

	switch (range) {
	case 0:
		writeI2CReg(BMX055, 0x0F, 3);
		break;
	case 1:
		writeI2CReg(BMX055, 0x0F, 5);
		break;
	case 2:
		writeI2CReg(BMX055, 0x0F, 8);
		break;
	case 3:
		writeI2CReg(BMX055, 0x0F, 12);
		break;
	}
}

#elif defined(ARDUINO_SAMD_CIRCUITPLAYGROUND_EXPRESS) || defined(ARDUINO_NRF52840_CIRCUITPLAY) || defined(MAKERPORT_ACCEL)

#define LIS3DH_ID 25

#if defined(MAKERPORT_ACCEL)
	// use Wire on MakerPort_v2/v3
	#define Wire1 Wire
	#undef LIS3DH_ID
	#define LIS3DH_ID 24
#endif

static void setAccelRange(int range); // forward reference

static int readAcceleration(int registerID) {
	if (!accelStarted) {
		Wire1.begin(); // use internal I2C bus
		Wire1.setClock(400000); // i2c fast mode (seems pretty ubiquitous among i2c devices)

		// turn on the accelerometer
		Wire1.beginTransmission(LIS3DH_ID);
		Wire1.write(0x20);
		Wire1.write(0x77); // 400 Hz sampling rate, 10-bit resolution, enable x/y/z
		Wire1.endTransmission();
		delay(2);
		setAccelRange(0); // also disables block data update
		#if defined(MAKERPORT_ACCEL)
			writeI2CReg(LIS3DH_ID, 0x1F, 0xC0); // enable temperature reporting
		#endif
		accelStarted = true;
	}
	Wire1.beginTransmission(LIS3DH_ID);
	Wire1.write((0x28 + registerID) | 0x80); // address + auto-increment flag
	int error = Wire1.endTransmission(false);
	if (error) return 0; // error; return 0

	Wire1.requestFrom(LIS3DH_ID, 2);
	signed char highBits = Wire1.available() ? Wire1.read() : 0;
	signed char lowBits = Wire1.available() ? Wire1.read() : 0;
	int val = (highBits << 2) | ((lowBits >> 6) & 3);
	val = (200 * val) >> 9;
	if (1 == registerID) val = -val; // invert sign for x axis
	return val;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
	// See datasheet pg. 37, CTRL_REG4.

	Wire1.beginTransmission(LIS3DH_ID);
	Wire1.write(0x23);
	Wire1.write(range << 4);
	Wire1.endTransmission();
}

static int readTemperature() {
	// Return the temperature in Celcius

	int adc = 0;

	#if defined(MAKERPORT_ACCEL)
		int degreesC = 0;
		uint8 regValue = readI2CReg(LIS3DH_ID, 0x23);
		writeI2CReg(LIS3DH_ID, 0x23, regValue | 0x80); // enable block data update (needed for temperature)
		uint8 hiByte = readI2CReg(LIS3DH_ID, 0x0D);
		uint8 lowByte = readI2CReg(LIS3DH_ID, 0x0C);
		writeI2CReg(LIS3DH_ID, 0x23, regValue); // disable block data update
		if (hiByte <= 127) { // positive offset
			degreesC = hiByte + ((lowByte >= 128) ? 1 : 0); // round up
		} else { // negative offset
			degreesC = (hiByte - 256) + ((lowByte >= 128) ? -1 : 0); // round down
		}
		return 20 + degreesC; // adjusted temperature
	#else
		setPinMode(A9, INPUT);
		adc = analogRead(A9);
		return ((int) (0.116 * adc)) - 37; // linear approximation
	#endif

	// The following unused code does not seem as accurate as the linear approximation
	// above (based on comparing the thermistor to a household digital thermometer).
	// See https://learn.adafruit.com/thermistor/using-a-thermistor
	// The following constants come from the NCP15XH103F03RC thermister data sheet:
	#define SERIES_RESISTOR 10000
	#define RESISTANCE_AT_25C 10000
	#define B_CONSTANT 3380

	if (adc < 1) adc = 1; // avoid divide by zero (although adc should never be zero)
	float r = ((1023 * SERIES_RESISTOR) / adc) - SERIES_RESISTOR;

	float steinhart = log(r / RESISTANCE_AT_25C) / B_CONSTANT;
	steinhart += 1.0 / (25 + 273.15); // add 1/T0 (T0 is 25C in Kelvin)
	float result = (1.0 / steinhart) - 273.15; // steinhart is 1/T; invert and convert to C

	return (int) round(result);
}

#elif defined(ARDUINO_NRF52840_CLUE) || defined(XRP) || defined(ARDUINO_SEEED_XIAO_NRF52840_SENSE)

#if defined(XRP)
	#define LSM6DS 107
#else
	#define LSM6DS 106
#endif

#if defined(ARDUINO_SEEED_XIAO_NRF52840_SENSE)
	static void setHighDrive(int pin) {
		if ((pin < 0) || (pin >= PINS_COUNT)) return;
		pin = g_ADigitalPinMap[pin];
		NRF_GPIO_Type* port = (NRF_GPIO_Type*) ((pin < 32) ? 0x50000000 : 0x50000300);
		port->PIN_CNF[pin & 0x1F] |= (3 << 8); // high drive 1 and 0
	}
#endif

static void startAccelerometer() {
	#if defined(ARDUINO_SEEED_XIAO_NRF52840_SENSE)
		pinMode(PIN_LSM6DS3TR_C_POWER, OUTPUT);
		setHighDrive(PIN_LSM6DS3TR_C_POWER);
		digitalWrite(PIN_LSM6DS3TR_C_POWER, HIGH);
		delay(10); // leave time for accelerometer power up
		writeInternalI2CReg(LSM6DS, 0x10, 0x80); // enable accelerometer, 1660 Hz sample rate
	#else
		writeI2CReg(LSM6DS, 0x10, 0x80); // enable accelerometer, 1660 Hz sample rate
	#endif
	delay(2);
	accelStarted = true;
}

static int readAcceleration(int registerID) {
	if (!accelStarted) startAccelerometer();
	int val = 0;
	#if defined(ARDUINO_SEEED_XIAO_NRF52840_SENSE)
		if (1 == registerID) val = readInternalI2CReg(LSM6DS, 0x2B); // x-axis
		if (3 == registerID) val = readInternalI2CReg(LSM6DS, 0x29); // y-axis
		if (5 == registerID) val = readInternalI2CReg(LSM6DS, 0x2D); // z-axis
	#else
		if (1 == registerID) val = readI2CReg(LSM6DS, 0x29); // x-axis
		if (3 == registerID) val = readI2CReg(LSM6DS, 0x2B); // y-axis
		if (5 == registerID) val = readI2CReg(LSM6DS, 0x2D); // z-axis
	#endif

	val = (val >= 128) ? (val - 256) : val; // value is a signed byte
	if (val < -127) val = -127; // keep in range -127 to 127
	val = ((val * 200) / 127); // invert sign and scale to range 0-200
	#if defined(XRP)
		if (1 == registerID) val = -val; // invert x-axis
	#elif defined(ARDUINO_NRF52840_CLUE)
		if (5 == registerID) val = -val; // invert z-axis
	#endif
	return val;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
	// See datasheet pg. 47, CTRL1_XL.

	int rangeBits = 0;
	switch (range) {
	case 0: rangeBits = 0; break;
	case 1: rangeBits = 2; break;
	case 2: rangeBits = 3; break;
	case 3: rangeBits = 1; break;
	default: break;
	}
	int sampleRate = 8; // 1660 Hz
	#if defined(ARDUINO_SEEED_XIAO_NRF52840_SENSE)
		writeInternalI2CReg(LSM6DS, 0x10, (sampleRate << 4) | (rangeBits << 2));
	#else
		writeI2CReg(LSM6DS, 0x10, (sampleRate << 4) | (rangeBits << 2));
	#endif
}

static int readTemperature() {
	if (!accelStarted) startAccelerometer();
	#if defined(ARDUINO_SEEED_XIAO_NRF52840_SENSE)
		int temp = (readInternalI2CReg(LSM6DS, 0x21) << 8) | readInternalI2CReg(LSM6DS, 0x20);
		int shift = 8; // LSM6dS3-C has 8 bits of fraction
	#else
		int temp = (readI2CReg(LSM6DS, 0x21) << 8) | readI2CReg(LSM6DS, 0x20);
		int shift = 4;
	#endif
	if (temp >= 32768) temp = temp - 65536; // negative
	return 25 + (temp >> shift);
}

#elif defined(ARDUINO_M5Stack_Core_ESP32) || defined(ARDUINO_M5STACK_FIRE) || \
	defined(ARDUINO_M5Stick_C) || defined(ARDUINO_M5Stick_C2) || \
	defined(M5Atom_Matrix) || defined(ARDUINO_M5STACK_Core2) || defined(M5Atom_S3_TFT)

#if defined(ARDUINO_M5Stack_Core_ESP32) || defined(ARDUINO_M5STACK_FIRE) || defined(M5Atom_Matrix)
	#define Wire1 Wire
#endif

#define MPU6886_ID		0x68
#define MPU6886_SMPLRT_DIV	0x19
#define MPU6886_CONFIG		0x1A
#define MPU6886_ACCEL_CONFIG	0x1C
#define MPU6886_PWR_MGMT_1	0x6B
#define MPU6886_PWR_MGMT_2	0x6C
#define MPU6886_WHO_AM_I	0x75

static int readAccelReg(int regID) {
	Wire1.beginTransmission(MPU6886_ID);
	Wire1.write(regID);
	int error = Wire1.endTransmission();
	if (error) return 0;

	Wire1.requestFrom(MPU6886_ID, 1);
	return Wire1.available() ? Wire1.read() : 0;
}

static void writeAccelReg(int regID, int value) {
	Wire1.beginTransmission(MPU6886_ID);
	Wire1.write(regID);
	Wire1.write(value);
	Wire1.endTransmission();
}

static char is6886 = false;

#if defined(ARDUINO_M5STACK_Core2)

// The Core2 v1.3 (K010-V13) replaced the MPU6886 with a BMI270 at the same I2C address
// (0x68) on the internal bus. Detect it at startup and read it instead of the MPU6886.

#include "bmi270config.h" // 8k proprietary configuration file

#define CORE2_BMI270_CHIP_ID		0x00	// reads 0x24 on a BMI270
#define CORE2_BMI270_DATA			0x0C	// acc x, y, z (6 bytes, little endian)
#define CORE2_BMI270_STATUS			0x21	// bits3:0 message (0x01 = init_ok)
#define CORE2_BMI270_ACC_CONF		0x40
#define CORE2_BMI270_RANGE			0x41
#define CORE2_BMI270_CONFIG_CTRL	0x59
#define CORE2_BMI270_CONFIG_ADDR_0	0x5B
#define CORE2_BMI270_CONFIG_ADDR_1	0x5C
#define CORE2_BMI270_CONFIG_DATA	0x5E
#define CORE2_BMI270_PWR_CONF		0x7C
#define CORE2_BMI270_PWR_CTRL		0x7D
#define CORE2_BMI270_CMD			0x7E

static char isCore2BMI270 = false;

static int core2BMI270Init() {
	// Return true if a BMI270 was found and initialized.
	if (readAccelReg(MPU6886_WHO_AM_I) == 0x19) return false; // it is an MPU6886
	if (readAccelReg(CORE2_BMI270_CHIP_ID) != 0x24) return false; // not a BMI270 either

	writeAccelReg(CORE2_BMI270_CMD, 0xB6); // soft reset
	delay(5);
	writeAccelReg(CORE2_BMI270_PWR_CONF, 0); // disable advanced power save
	delay(1);

	writeAccelReg(CORE2_BMI270_CONFIG_CTRL, 0); // start config load
	for (int offset = 0; offset < (int) sizeof(bmi270_config_file); offset += 32) {
		int byteCount = sizeof(bmi270_config_file) - offset;
		if (byteCount > 32) byteCount = 32;
		int wordAddress = offset / 2;
		writeAccelReg(CORE2_BMI270_CONFIG_ADDR_0, wordAddress & 0x0F);
		writeAccelReg(CORE2_BMI270_CONFIG_ADDR_1, (wordAddress >> 4) & 0xFF);
		Wire1.beginTransmission(MPU6886_ID);
		Wire1.write(CORE2_BMI270_CONFIG_DATA);
		Wire1.write(&bmi270_config_file[offset], byteCount);
		Wire1.endTransmission();
	}
	writeAccelReg(CORE2_BMI270_CONFIG_CTRL, 1); // end config load
	delay(20);
	if ((readAccelReg(CORE2_BMI270_STATUS) & 0x0F) != 1) {
		reportNum("bad status when writing BMI270 config", readAccelReg(CORE2_BMI270_STATUS));
		return false;
	}
	writeAccelReg(CORE2_BMI270_RANGE, 0); // +/- 2G
	writeAccelReg(CORE2_BMI270_ACC_CONF, 0xA8); // normal filtering, 100 Hz
	writeAccelReg(CORE2_BMI270_PWR_CTRL, 0x0E); // acc_en, gyr_en, temp_en
	return true;
}

static int core2BMI270Accel(int registerID) {
	// Same scale as the MPU6886 path: 100 = 1 g.
	uint8_t data[6] = {0, 0, 0, 0, 0, 0};
	Wire1.beginTransmission(MPU6886_ID);
	Wire1.write(CORE2_BMI270_DATA);
	Wire1.endTransmission(false);
	Wire1.requestFrom(MPU6886_ID, 6);
	for (int i = 0; i < 6; i++) data[i] = Wire1.available() ? Wire1.read() : 0;

	int val = 0;
	if (1 == registerID) val = -(int16_t)((data[1] << 8) | data[0]);
	if (3 == registerID) val = (int16_t)((data[3] << 8) | data[2]);
	if (5 == registerID) val = (int16_t)((data[5] << 8) | data[4]);
	return (100 * val) >> 14;
}

#endif

static void startAccelerometer() {
	#if defined(M5Atom_Matrix)
		Wire1.begin(25, 21);
	#elif defined(M5Atom_S3_TFT)
		Wire1.begin(38, 39);
	#elif defined(ARDUINO_M5Stick_C2)
		Wire1.begin(21, 22);
	#else
		Wire1.begin(); // use internal I2C bus with default pins
	#endif

	Wire1.setClock(400000); // i2c fast mode (seems pretty ubiquitous among i2c devices)

	#if defined(ARDUINO_M5STACK_Core2)
		isCore2BMI270 = core2BMI270Init();
		if (isCore2BMI270) {
			accelStarted = true;
			return;
		}
	#endif

	writeAccelReg(MPU6886_PWR_MGMT_1, 0x80); // reset (must be done by itself)
	delay(1); // required to avoid hang

	writeAccelReg(MPU6886_SMPLRT_DIV, 0); // 1000 Hz sample rate
	writeAccelReg(MPU6886_CONFIG, 5); // low-pass filtering: 0-6
	writeAccelReg(MPU6886_PWR_MGMT_1, 1); // use best clock rate (required!)
	writeAccelReg(MPU6886_PWR_MGMT_2, 7); // disable the gyroscope

	is6886 = (25 == readAccelReg(MPU6886_WHO_AM_I));
	delay(3);
	accelStarted = true;
}

static int readAcceleration(int registerID) {
	if (!accelStarted) startAccelerometer();

	#if defined(ARDUINO_M5STACK_Core2)
		if (isCore2BMI270) return core2BMI270Accel(registerID);
	#endif

	int sign = 1;
	int val = 0;
	#if defined(ARDUINO_M5Stick_C) || defined(ARDUINO_M5Stick_C2)
		if (1 == registerID) val = readAccelReg(61);
		if (3 == registerID) val = readAccelReg(59);
	#elif defined(M5Atom_Matrix)
		if (1 == registerID) val = readAccelReg(59);
		if (3 == registerID) val = readAccelReg(61);
		if (5 == registerID) sign = -1;
	#else
		if (1 == registerID) { sign = -1; val = readAccelReg(59); }
		if (3 == registerID) val = readAccelReg(61);
	#endif
	if (5 == registerID) val = readAccelReg(63);

	val = (val >= 128) ? (val - 256) : val; // value is a signed byte
	if (val < -127) val = -127; // keep in range -127 to 127
	val = ((val * 200) / 127); // scale to range 0-200
	return sign * val;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
	// See datasheet pg. 37, ACCELEROMETER CONFIGURATION.

	#if defined(ARDUINO_M5STACK_Core2)
		if (!accelStarted) startAccelerometer();
		if (isCore2BMI270) {
			if ((range >= 0) && (range <= 3)) writeAccelReg(CORE2_BMI270_RANGE, range);
			return;
		}
	#endif
	writeAccelReg(MPU6886_ACCEL_CONFIG, range << 3);
}

static int readTemperature() {
	// Return the temperature in Celcius

	if (!accelStarted) startAccelerometer();

	int temp = 0;
	short int rawTemp = (readAccelReg(65) << 8) | readAccelReg(66);
	if (is6886) {
		temp = (int) ((float) rawTemp / 326.8) + 8;
	} else {
		if ((0 == rawTemp) && (0 == readAccelReg(MPU6886_WHO_AM_I))) return 0; // no accelerometer
		temp = (rawTemp / 40) + 9; // approximate constants, empirically determined
	}
	return temp;
}

#elif defined(ARDUINO_CITILAB_ED1) || defined(ESP32_S3_MATRIX_PORTAL)

typedef enum {
	accel_unknown = -1,
	accel_none = 0,
	accel_LIS3DH = 1,
	accel_MXC6655 = 2,
} AccelerometerType_t;

static AccelerometerType_t accelType = accel_unknown;

#define LIS3DH_ID 25
#define MXC6655_ID 21

static void startAccelerometer() {
	if (0x33 == readI2CReg(LIS3DH_ID, 0x0F)) {
		writeI2CReg(LIS3DH_ID, 0x20, 0x8F); // turn on accelerometer, 1600 Hz update, 8-bit (low power) mode
		writeI2CReg(LIS3DH_ID, 0x1F, 0xC0); // enable temperature reporting
		writeI2CReg(LIS3DH_ID, 0x23, 0); // disable block data update
		accelType = accel_LIS3DH;
	} else if (0x05 == readI2CReg(MXC6655_ID, 0x0F)) {
		accelType = accel_MXC6655;
	}
	delay(2);
	accelStarted = true;
}

static int readAcceleration(int registerID) {
	if (!accelStarted) startAccelerometer();
	int val = 0;
	switch (accelType) {
	case accel_LIS3DH:
		val = readI2CReg(LIS3DH_ID, 0x28 + registerID);
		break;
	case accel_MXC6655:
		val = readI2CReg(MXC6655_ID, 0x02 + registerID);
		break;
	default:
		val = 0;
		break;
	}
	val = (val >= 128) ? (val - 256) : val; // value is a signed byte
	if (val < -127) val = -127; // keep in range -127 to 127
	val = ((val * 200) / 127); // scale to range 0-200
	val = -val; // invert sign for all axes
	#ifdef ARDUINO_CITILAB_ED1
		if ((accelType == accel_MXC6655) && (5 == registerID)) val -= 25; // fix z value from MXC6655
	#endif
	return val;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
	switch (accelType) {
	case accel_LIS3DH:
		// See datasheet pg. 37, CTRL_REG4.
		writeI2CReg(LIS3DH_ID, 0x23, range << 4);
	break;
	case accel_MXC6655:
		if (range > 2) range = 2; // only 2, 4 or 8 supported
		writeI2CReg(MXC6655_ID, 0x0D, range << 5);
		break;
	default:
		break;
	}
}

static int readTemperature() {
	if (!accelStarted) startAccelerometer(); // initialize accelerometer if necessary
	int val = 0;
	int offsetDegreesC, hiByte, lowByte;
	switch (accelType) {
	case accel_LIS3DH:
		writeI2CReg(LIS3DH_ID, 0x23, 0x80); // enable block data update (needed for temperature)
		hiByte = readI2CReg(LIS3DH_ID, 0x0D);
		lowByte = readI2CReg(LIS3DH_ID, 0x0C);
		writeI2CReg(LIS3DH_ID, 0x23, 0); // disable block data update
		if (hiByte <= 127) { // positive offset
			offsetDegreesC = hiByte + ((lowByte >= 128) ? 1 : 0); // round up
		} else { // negative offset
			offsetDegreesC = (hiByte - 256) + ((lowByte >= 128) ? -1 : 0); // round down
		}
		val = 20 + offsetDegreesC;
		break;
	case accel_MXC6655:
		val = readI2CReg(MXC6655_ID, 0x09);
		val =(val >= 128) ? (val - 256) : val; // value is a signed byte
		val = 20 + ((val * 568) / 1000);
		break;
	default:
		break;
	}
	return val;
}

#elif defined(ARDUINO_Mbits) || defined(STEAMaker) || defined(FAB_SPARKLE)

#if defined(ARDUINO_Mbits)
	#define MPU6050 0x69
#elif defined(STEAMaker) || defined(FAB_SPARKLE)
	#define MPU6050 0x68
#endif

#define MPU6050_ACCEL_XOUT_H 59
#define MPU6050_PWR_MGMT_1 107

static uint8 mpuData[6];

static void mpu6050readData() {
	if (!accelStarted) {
		if (!wireStarted) startWire();
		if (!wireStarted) return;
		accelStarted = true;
	}

	writeI2CReg(MPU6050, MPU6050_PWR_MGMT_1, 1); // use x-gyro clock

	// Request accelerometer data
	Wire.beginTransmission(MPU6050);
	Wire.write(MPU6050_ACCEL_XOUT_H);
	Wire.endTransmission();

	// Read data
	int count = sizeof(mpuData);
	Wire.requestFrom(MPU6050, count);

	for (int i = 0; i < count; i++) {
		mpuData[i] = Wire.available() ? Wire.read() : 0;
	}
}

static int readAcceleration(int registerID) {
	mpu6050readData();
	int val = 0;
	#if defined(STEAMaker)
		if (1 == registerID) val = -fix16bitSign((mpuData[2] << 8) | mpuData[3]); // x-axis
		if (3 == registerID) val = fix16bitSign((mpuData[0] << 8) | mpuData[1]); // y-axis
		if (5 == registerID) val = -fix16bitSign((mpuData[4] << 8) | mpuData[5]); // z-axis
	#else
		if (1 == registerID) val = fix16bitSign((mpuData[2] << 8) | mpuData[3]); // x-axis
		if (3 == registerID) val = -fix16bitSign((mpuData[0] << 8) | mpuData[1]); // y-axis
		if (5 == registerID) val = -fix16bitSign((mpuData[4] << 8) | mpuData[5]); // z-axis
	#endif

	return (100 * val) >> 14;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
	// See MPU-9250 Register Map and Descriptions, ACCEL_CONFIG, pg. 14.

	if ((range < 0) || (range > 3)) return; // out of range
	writeI2CReg(MPU6050, 0x1C, (range << 3));
}

#define AHT20_ADDR 0x38

int aht20_initialized = false;

static int aht20_temperature(); // forward reference

static void aht20_init() {
	if (aht20_initialized) return;

	// Send initialization commands
	Wire.beginTransmission(AHT20_ADDR);
	Wire.write(0xBE);
	Wire.write(0x08);
	Wire.write(0x00);
	Wire.endTransmission();

	delay(10); // initialization time
	aht20_initialized = true;

	aht20_temperature(); // get initial reading
}

static int aht20_temperature() {
	if (!wireStarted) startWire();
	if (!wireStarted) return 0;
	aht20_init();

	// get the data from the last reading
	uint8 data[6];
	int readCount = sizeof(data);
	Wire.requestFrom(AHT20_ADDR, readCount);
	for (int i = 0; i < readCount; i++) {
		data[i] = Wire.available() ? Wire.read() : 255; // 255 if no data available
	}

	// send a new read command so data will be ready on the next call
	Wire.beginTransmission(AHT20_ADDR);
	Wire.write(0xAC);
	Wire.write(0x33);
	Wire.write(0x00);
	Wire.endTransmission();
	taskSleep(75);

	int raw = ((data[3] & 15) << 16) | (data[4] << 8) | data[5];
	return ((raw * 200) / 1048576) - 50;
}

#define TMP75_ADDR 0x48
#define TMP75_TEMP_REG 0

static int readTemperature() {
	#if defined(STEAMaker)
		return aht20_temperature();
	#endif

	if (!wireStarted) startWire();
	if (!wireStarted) return 0;

	// read temperature (two bytes)
	Wire.beginTransmission(TMP75_ADDR);
	Wire.write(TMP75_TEMP_REG);
	Wire.endTransmission();
	Wire.requestFrom(TMP75_ADDR, 2);
	uint8_t msb = Wire.available() ? Wire.read() : 0;
	uint8_t lsb = Wire.available() ? Wire.read() : 0;
	int fudgeFactor = 3;
	return (fix16bitSign((msb << 8) | lsb) >> 8) - fudgeFactor; // temperture C
}

#elif defined(ARDUINO_Labplus_mPython)

typedef enum {
	accel_unknown = -1,
	accel_none = 0,
	accel_QMI8658 = 1,
	accel_MSA300 = 2,
} AccelerometerType_t;

static AccelerometerType_t accelType = accel_unknown;

static uint8 accelData[6];
#define MSA300_I2C_ADDR 38
#define QMI8658_ADDR 107
#define QMI8658_CTRL1 2
#define QMI8658_CTRL2 3
#define QMI8658_CTRL3 4
#define QMI8658_CTRL5 6
#define QMI8658_CTRL7 8
#define QMI8658_TEMP 51
#define QMI8658_ACCEL_XOUT 53

static bool mpyReadI2CRegs(uint8_t addr, uint8_t reg, uint8_t *buf, int count) {
	if (!wireStarted) startWire();
	if (!wireStarted) return false;
	Wire.beginTransmission(addr);
	Wire.write(reg);
	if (Wire.endTransmission(false) != 0) {
		// Some ESP32/device combinations do not accept a repeated start; retry with STOP.
		Wire.beginTransmission(addr);
		Wire.write(reg);
		if (Wire.endTransmission() != 0) return false;
	}
	if ((int) Wire.requestFrom(addr, count) != count) return false;
	for (int i = 0; i < count; i++) {
		if (!Wire.available()) return false;
		buf[i] = Wire.read();
	}
	return true;
}

static int mpyReadI2CReg(uint8_t addr, uint8_t reg) {
	uint8_t value = 0;
	return mpyReadI2CRegs(addr, reg, &value, 1) ? value : -1;
}

static void startAccelerometer() {
	if (!wireStarted) startWire();
	if (!wireStarted) return;
	int whoAmI = mpyReadI2CReg(QMI8658_ADDR, 0);
	if (whoAmI != 5) whoAmI = readI2CReg(QMI8658_ADDR, 0); // fall back to STOP/START reads
	if (whoAmI == 5) {
		accelType = accel_QMI8658;
		writeI2CReg(QMI8658_ADDR, 0x60, 0x01); // soft reset
		delay(20);
		writeI2CReg(QMI8658_ADDR, QMI8658_CTRL1, 0x60); // address auto-increment + big-endian data
		writeI2CReg(QMI8658_ADDR, QMI8658_CTRL2, (0 << 4) | 3);	// accel range +/- 2G, ODR = 1000
		writeI2CReg(QMI8658_ADDR, QMI8658_CTRL3, (5 << 4) | 3);	// gyro range = 512 deg/sec, ODR = 1000
		writeI2CReg(QMI8658_ADDR, QMI8658_CTRL5, 0x55); // enable accel and gyro low-pass filters
		writeI2CReg(QMI8658_ADDR, QMI8658_CTRL7, 3);	// enable accel + gyro
		taskSleep(150); // wait for accelerometer to start up
		accelStarted = true;
	} else {
		accelType = accel_MSA300;
		writeI2CReg(MSA300_I2C_ADDR, 0x0F, 0x08);
		writeI2CReg(MSA300_I2C_ADDR, 0x11, 0x00);
		taskSleep(150);
		accelStarted = true;
	}
}

static void accelreadData() {
	if (!accelStarted) {
		startAccelerometer();
	}
	if (accelType == accel_QMI8658) {
		if (!mpyReadI2CRegs(QMI8658_ADDR, 0x35, accelData, sizeof(accelData))) {
			for (int i = 0; i < (int) sizeof(accelData); i++) accelData[i] = 0;
		}
	}
	if (accelType == accel_MSA300) {
		// Request accelerometer data
		Wire.beginTransmission(MSA300_I2C_ADDR);
		Wire.write(0x02);
		Wire.endTransmission();

		// Read data
		int count = sizeof(accelData);
		Wire.requestFrom(MSA300_I2C_ADDR, count);

		for (int i = 0; i < count; i++) {
			if (!Wire.available()) break; // no more data
			accelData[i] = Wire.read();
		}
	}
}

static int readAcceleration(int registerID) {
	accelreadData();

	int val = 0;
	if (1 == registerID) val = -fix16bitSign((accelData[3] << 8) | accelData[2]); // x-axis
	if (3 == registerID) val = fix16bitSign((accelData[1] << 8) | accelData[0]); // y-axis
	if (5 == registerID) val = -fix16bitSign((accelData[5] << 8) | accelData[4]); // z-axis

	return (100 * val) >> 14;
}

static int readTemperature() {
	if (!accelStarted) {
		startAccelerometer();
	}

	if (accelType == accel_QMI8658) {
		// Read temperature: TEMP_L (0x33) is the low byte, TEMP_H (0x34) the high byte.
		uint8_t tempBuf[2];
		if (!mpyReadI2CRegs(QMI8658_ADDR, QMI8658_TEMP, tempBuf, 2)) return 0;
		int lo = tempBuf[0];
		int hi = tempBuf[1];
		int16_t raw = (int16_t) ((hi << 8) | lo);
		// T = TEMP_H + (TEMP_L / 256), rounded to the nearest degree.
		return (raw >= 0) ? ((raw + 128) / 256) : ((raw - 128) / 256);
	} else if (accelType == accel_MSA300) {
		return 0; // MSA300 does not support temperature reading
	}
	return 0;
}

static void setAccelRange(int range) {
	if (!accelStarted) {
		startAccelerometer();
	}
	if (accelType == accel_QMI8658) {
		// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
		// See QMI8658 Register Map and Descriptions, ACCEL_CONFIG, pg. 14.
		if ((range < 0) || (range > 3)) return; // out of range
		writeI2CReg(QMI8658_ADDR, QMI8658_CTRL2, (range << 4) | 3); // set range and ODR
	}
	if (accelType == accel_MSA300) {
		// MSA300 supports only +/- 2g, so no need to set range
		// but we can set the ODR (Output Data Rate)
		if (range < 0 || range > 3) return; // out of range
		uint8_t odr = (range == 0) ? 0x00 : (range == 1) ? 0x01 : (range == 2) ? 0x02 : 0x03;
		writeI2CReg(MSA300_I2C_ADDR, 0x10, odr); // set ODR
	}
}

// Onboard magnetometer (mPython V2.0+): MMC5983MA or, from V2.2, MMC5603NJ.
#define MPY_MAG_ADDR 48
static int mpyMagChip = 0; // 0 = not detected, 1 = MMC5983MA, 2 = MMC5603NJ

static bool mpyWriteMagRegs(uint8_t reg, const uint8_t *data, int count) {
	if (!wireStarted) startWire();
	if (!wireStarted) return false;
	Wire.beginTransmission(MPY_MAG_ADDR);
	Wire.write(reg);
	for (int i = 0; i < count; i++) Wire.write(data[i]);
	return Wire.endTransmission() == 0;
}

static bool mpyReadMagRegs(uint8_t reg, uint8_t *buf, int count) {
	return mpyReadI2CRegs(MPY_MAG_ADDR, reg, buf, count);
}

static bool mpyWaitMagDone(uint8_t statusReg, uint8_t mask, int maxMsec) {
	uint8_t status = 0;
	for (int i = 0; i < maxMsec; i++) {
		if (!mpyReadMagRegs(statusReg, &status, 1)) return false;
		if (status & mask) return true;
		delay(1);
	}
	return false;
}

static int mpyReadMagId(uint8_t reg) {
	int id = mpyReadI2CReg(MPY_MAG_ADDR, reg);
	if (id < 0) id = readI2CReg(MPY_MAG_ADDR, reg); // fall back to STOP/START reads
	return id;
}

static void mpyInitMag() {
	if (mpyMagChip) return;
	int id5603 = mpyReadMagId(0x39);
	if (id5603 != 0x10) id5603 = readI2CReg(MPY_MAG_ADDR, 0x39);
	if (id5603 == 0x10) { // MMC5603NJ product ID
		mpyMagChip = 2;
		writeI2CReg(MPY_MAG_ADDR, 0x1C, 0x80); // soft reset
		delay(100);
		writeI2CReg(MPY_MAG_ADDR, 0x1A, 0xFF);
		writeI2CReg(MPY_MAG_ADDR, 0x1B, 0xA1);
		writeI2CReg(MPY_MAG_ADDR, 0x1C, 0x00);
		writeI2CReg(MPY_MAG_ADDR, 0x1D, 0x90);
		delay(100);
	} else {
		int id5983 = mpyReadMagId(0x2F);
		if (id5983 != 0x30) id5983 = readI2CReg(MPY_MAG_ADDR, 0x2F);
		if (id5983 == 0x30) { // MMC5983MA product ID
			mpyMagChip = 1;
			const uint8_t config[3] = {0x20, 0xBD, 0x00};
			mpyWriteMagRegs(0x09, config, 3);
		}
	}
}

static int mpyMagneticField() {
	mpyInitMag();
	if (mpyMagChip == 1) {
		// MMC5983MA: take SET and RESET measurements to cancel bridge offset.
		uint8_t setBuf[6], resetBuf[6];
		writeI2CReg(MPY_MAG_ADDR, 0x09, 0x08); // SET
		writeI2CReg(MPY_MAG_ADDR, 0x09, 0x01); // trigger measurement
		if (!mpyWaitMagDone(0x08, 0x01, 20) || !mpyReadMagRegs(0x00, setBuf, 6)) return 0;
		writeI2CReg(MPY_MAG_ADDR, 0x09, 0x10); // RESET
		writeI2CReg(MPY_MAG_ADDR, 0x09, 0x01); // trigger measurement
		if (!mpyWaitMagDone(0x08, 0x01, 20) || !mpyReadMagRegs(0x00, resetBuf, 6)) return 0;
		int result = 0;
		for (int i = 0; i < 3; i++) {
			int idx = i * 2;
			int setVal = ((int) setBuf[idx] << 8) | setBuf[idx + 1];
			int resetVal = ((int) resetBuf[idx] << 8) | resetBuf[idx + 1];
			result += abs(setVal - resetVal) / 8; // 0.25 mG per LSB after /2 SET-RESET
		}
		return result;
	}
	if (mpyMagChip == 2) {
		// MMC5603NJ: trigger one measurement and read the 20-bit outputs.
		writeI2CReg(MPY_MAG_ADDR, 0x1B, 0x08); // SET
		writeI2CReg(MPY_MAG_ADDR, 0x1B, 0x01); // trigger measurement
		if (!mpyWaitMagDone(0x18, 0x40, 50)) return 0;
		uint8_t buf[9];
		if (!mpyReadMagRegs(0x00, buf, 9)) return 0;
		int32_t rawX = ((int32_t) buf[0] << 12) | ((int32_t) buf[1] << 4) | (buf[6] >> 4);
		int32_t rawY = ((int32_t) buf[2] << 12) | ((int32_t) buf[3] << 4) | (buf[7] >> 4);
		int32_t rawZ = ((int32_t) buf[4] << 12) | ((int32_t) buf[5] << 4) | (buf[8] >> 4);
		int32_t dx = rawX - 524288;
		int32_t dy = rawY - 524288;
		int32_t dz = rawZ - 524288;
		return (int) ((labs(dx) + labs(dy) + labs(dz)) / 16); // 0.0625 mG per LSB
	}
	return 0;
}

#elif defined(XESGAME)

#define MPU6050 0x68
#define MPU6050_ACCEL_XOUT_H 59
#define MPU6050_PWR_MGMT_1 107

static uint8 mpuData[6];

static void mpu6050readData() {
	if (!accelStarted) {
		if (!wireStarted) startWire();
		if (!wireStarted) return;

		writeI2CReg(MPU6050, MPU6050_PWR_MGMT_1, 1); // use x-gyro clock
		delay(1); // xxx 10 works
		accelStarted = true;
	}

	// Request accelerometer data
	Wire.beginTransmission(MPU6050);
	Wire.write(MPU6050_ACCEL_XOUT_H);
	Wire.endTransmission();

	// Read data
	int count = sizeof(mpuData);
	Wire.requestFrom(MPU6050, count);

	for (int i = 0; i < count; i++) {
		if (!Wire.available()) break; /* no more data */;
		mpuData[i] = Wire.read();
	}
}

static int readAcceleration(int registerID) {
	mpu6050readData();

	int val = 0;
	if (3 == registerID) val = fix16bitSign((mpuData[0] << 8) | mpuData[1]); // y-axis
	if (1 == registerID) val =  -fix16bitSign((mpuData[2] << 8) | mpuData[3]); // x-axis
	if (5 == registerID) val =  -fix16bitSign((mpuData[4] << 8) | mpuData[5]); // z-axis

	return (100 * val) >> 14;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
	// See MPU-9250 Register Map and Descriptions, ACCEL_CONFIG, pg. 14.

	if ((range < 0) || (range > 3)) return; // out of range
	writeI2CReg(MPU6050, 0x1C, (range << 3));
}

static int readTemperature() {
	setPinMode(39, INPUT);
	// 常温下热敏电阻的阻值
	const float nominalResistance = 10000;
	// 常温（25°C）下的温度
	const float nominalTemperature = 25.0;
	// 热敏电阻的B值
	const float bCoefficient = 3950;
	// 串联电阻值
	const float seriesResistor = 10000;
	// ADC最大值
	const int adcMaxValue = 4095;
	// Arduino的参考电压
	const float referenceVoltage = 3.3;
	// 读取热敏电阻的ADC值
	int adcValue = analogRead(39);
	// 计算热敏电阻的电压
	float voltage = (adcValue / (float)adcMaxValue) * referenceVoltage;
	// 计算热敏电阻的阻值
	float resistance = (seriesResistor * (referenceVoltage / voltage - 1.0));
	// 计算温度（使用Steinhart-Hart方程）
	float steinhart;
	steinhart = resistance / nominalResistance;              // (R/Ro)
	steinhart = log(steinhart);                              // ln(R/Ro)
	steinhart /= bCoefficient;                               // 1/B * ln(R/Ro)
	steinhart += 1.0 / (nominalTemperature + 273.15);        // + (1/To)
	steinhart = 1.0 / steinhart;                             // Invert
	steinhart -= 273.15;                                     // convert to Celsius

	return (steinhart);
}
//学而思游戏机


#elif defined(COCOROBO)

#define MPU6050 0x68
#define MPU6050_ACCEL_XOUT_H 59
#define MPU6050_PWR_MGMT_1 107

static uint8 mpuData[6];

static void mpu6050readData() {
	if (!accelStarted) {
		if (!wireStarted) startWire();
		if (!wireStarted) return;

		writeI2CReg(MPU6050, MPU6050_PWR_MGMT_1, 1); // use x-gyro clock
		delay(1); // xxx 10 works
		accelStarted = true;
	}

	// Request accelerometer data
	Wire.beginTransmission(MPU6050);
	Wire.write(MPU6050_ACCEL_XOUT_H);
	Wire.endTransmission();

	// Read data
	int count = sizeof(mpuData);
	Wire.requestFrom(MPU6050, count);

	for (int i = 0; i < count; i++) {
		if (!Wire.available()) break; /* no more data */;
		mpuData[i] = Wire.read();
	}
}

static int readAcceleration(int registerID) {
	mpu6050readData();

	int val = 0;
	if (1 == registerID) val = -fix16bitSign((mpuData[0] << 8) | mpuData[1]); // x-axis
	if (3 == registerID) val =  fix16bitSign((mpuData[2] << 8) | mpuData[3]); // y-axis
	if (5 == registerID) val =  fix16bitSign((mpuData[4] << 8) | mpuData[5]); // z-axis

	return (100 * val) >> 14;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
	// See MPU-9250 Register Map and Descriptions, ACCEL_CONFIG, pg. 14.

	if ((range < 0) || (range > 3)) return; // out of range
	writeI2CReg(MPU6050, 0x1C, (range << 3));
}

#define AHT_ADDR 0x38
#define AHT10_START_MEASURMENT_CMD 0xAC
#define AHT10_DATA_MEASURMENT_CMD  0x33
#define AHT10_DATA_NOP             0x00

static uint8 ahtData[6];

static int readTemperature() {

	Wire1.begin(32, 33);
	Wire1.setClock(400000);
	delay(5);
	Wire1.beginTransmission(AHT_ADDR);
	Wire1.write(AHT10_START_MEASURMENT_CMD);
	Wire1.write(AHT10_DATA_MEASURMENT_CMD);
	Wire1.write(AHT10_DATA_NOP);
	Wire1.endTransmission();

	int count = sizeof(ahtData);
	Wire1.requestFrom(AHT_ADDR, count);
	for (int i = 0; i < count; i++) {
		if (!Wire1.available()) break; /* no more data */;
		ahtData[i] = Wire1.read();
	}

	uint32_t tdata = ahtData[3] & 0x0F;
	tdata <<= 8;
	tdata |= ahtData[4];
	tdata <<= 8;
	tdata |= ahtData[5];
	return (tdata * 191 / 1000000 - 50 );
}

static int readHumidity() {

	Wire1.begin(32, 33);
	Wire1.setClock(400000);
	delay(5);
	Wire1.beginTransmission(AHT_ADDR);
	Wire1.write(AHT10_START_MEASURMENT_CMD);
	Wire1.write(AHT10_DATA_MEASURMENT_CMD);
	Wire1.write(AHT10_DATA_NOP);
	Wire1.endTransmission();

	int count = sizeof(ahtData);
	Wire1.requestFrom(AHT_ADDR, count);
	for (int i = 0; i < count; i++) {
		if (!Wire1.available()) break; /* no more data */;
		ahtData[i] = Wire1.read();
	}

	uint32_t tdata = ahtData[1];
	tdata <<= 8;
	tdata |= ahtData[2];
	tdata <<= 4;
	tdata |= ahtData[3] >> 4;
	return (tdata * 95 / 1000000);
}
static OBJ primHumidity(int argCount, OBJ *args) {
	return int2obj(readHumidity());
}


#elif defined(MINGBAI)
static uint8 accelData[6];

#define QMI8658_I2C_ADDR 106

static void startAccelerometer() {
	writeI2CReg(QMI8658_I2C_ADDR, 0x60, 0x01);
	delayMicroseconds(20);
	writeI2CReg(QMI8658_I2C_ADDR, 0x02, 0x60);
	writeI2CReg(QMI8658_I2C_ADDR, 0x08, 0x03);
	writeI2CReg(QMI8658_I2C_ADDR, 0x03, 0x1c);
	writeI2CReg(QMI8658_I2C_ADDR, 0x04, 0x40);
	writeI2CReg(QMI8658_I2C_ADDR, 0x06, 0x55);
	readI2CReg(QMI8658_I2C_ADDR, 0x00);
	writeI2CReg(QMI8658_I2C_ADDR, 0x03, (readI2CReg(QMI8658_I2C_ADDR, 0x03) & 0x8f));
	delay(100);
	accelStarted = true;
}
static void accelreadData() {
	if (!accelStarted) {
		startAccelerometer();
	}
	// Request accelerometer data
	Wire.beginTransmission(QMI8658_I2C_ADDR);
	Wire.write(0x35);
	Wire.endTransmission();

	// Read data
	int count = sizeof(accelData);
	Wire.requestFrom(QMI8658_I2C_ADDR, count);

	for (int i = 0; i < count; i++) {
		if (!Wire.available()) break; /* no more data */;
		accelData[i] = Wire.read();
	}

}

static int readAcceleration(int registerID) {
	accelreadData();

	int val = 0;
	if (1 == registerID) val = - fix16bitSign((accelData[3] << 8) | accelData[2]);  // x-axis
	if (3 == registerID) val =   fix16bitSign((accelData[1] << 8) | accelData[0]);  // y-axis
	if (5 == registerID) val = - fix16bitSign((accelData[5] << 8) | accelData[4]);  // z-axis

	return (100 * val) >> 14;
}

#define AHT_ADDR 0x38
enum registers
{
    sfe_aht20_reg_reset = 0xBA,
    sfe_aht20_reg_initialize = 0xBE,
    sfe_aht20_reg_measure = 0xAC,
};
static int readTemperature() {
	if (!wireStarted) startWire();
	if (!wireStarted) return 0;

	Wire.requestFrom(AHT_ADDR, (uint8_t)1);
    if (Wire.available()){
		uint8_t statusByte = Wire.read();
		if(!(statusByte & (1 << 3))){
			//initialize
			//Send 0xBE0800
			Wire.beginTransmission(AHT_ADDR);
			Wire.write(sfe_aht20_reg_initialize);
			Wire.write(0x08);
			Wire.write(0x00);
			Wire.endTransmission();
			delay(75);
		}
	}
	//Immediately trigger a measurement. Send 0xAC3300
	Wire.beginTransmission(AHT_ADDR);
    Wire.write(sfe_aht20_reg_measure);
    Wire.write(0x33);
    Wire.write(0x00);
	Wire.endTransmission();
	delay(50);
	if (Wire.requestFrom(AHT_ADDR, 6) > 0)
	{
		Wire.read(); // Read and discard state
		uint32_t incoming = 0;
		incoming |= (uint32_t)Wire.read() << (8 * 2);
		incoming |= (uint32_t)Wire.read() << (8 * 1);
		uint8_t midByte = Wire.read();
		incoming |= midByte;// humidity data not use

		uint32_t tdata = midByte;
		tdata <<= 8;
		tdata |=Wire.read();
		tdata <<= 8;
		tdata |=Wire.read();
		//Need to get rid of data in bits > 20
		tdata = tdata & (~(0xFFF00000));
		return (tdata * 191 / 1000000 - 50 );
	}
	return 0;
}

static void setAccelRange(int range) {
	//not apply this method
	return;
}

#elif defined(DATABOT)

typedef enum {
	accel_unknown = -1,
	accel_none = 0,
	accel_ICM20948 = 1,
	accel_MPU9250 = 2,
} AccelerometerType_t;

static AccelerometerType_t accelType = accel_unknown;

#define ICM20948 0x68
#define MPU9250 0x69

// ICM20948 registers
#define ICM20948_PWR_MGMNT_1 0x06
#define ICM20948_PWR_MGMNT_2 0x07
#define ICM20948_ACCEL_CONFIG 0x14
#define ICM20948_BANK_SEL 0x7F
#define ICM20948_FILTERING 0x11

// MPU9250 registers (decimal, following datasheet)
#define MPU9250_BYPASS_EN 55
#define MPU9250_ACCEL_XOUT_H 59
#define MPU9250_PWR_MGMT_1 107

static uint8 databotData[6];

// forward references
static int databotAK09916MageneticField();
static int databotAK8963MageneticField();

static void setRegisterBank(int regBank) {
	// Set ICM20948 register bank
	switch(regBank) {
	case 0: writeI2CReg(ICM20948, ICM20948_BANK_SEL, 0); break;
	case 1: writeI2CReg(ICM20948, ICM20948_BANK_SEL, 16); break;
	case 2: writeI2CReg(ICM20948, ICM20948_BANK_SEL, 32); break;
	case 3: writeI2CReg(ICM20948, ICM20948_BANK_SEL, 48); break;
	}
}

static void startAccelerometer() {
	if (!wireStarted) startWire();
	if (!wireStarted) return;

	if (readI2CReg(ICM20948, 0) == 234) {
		accelType = accel_ICM20948;
		setRegisterBank(0);
		writeI2CReg(ICM20948, ICM20948_PWR_MGMNT_1, 0x80); // reset
		delay(5); // leave time for reset
		writeI2CReg(ICM20948, ICM20948_PWR_MGMNT_1, 1); // wake up and use auto clock select
		setRegisterBank(2);
		writeI2CReg(ICM20948, ICM20948_ACCEL_CONFIG, ICM20948_FILTERING);
		setRegisterBank(0);
		databotAK09916MageneticField(); // initialize magnetometer
	} else {
		accelType = accel_MPU9250;
		writeI2CReg(MPU9250, MPU9250_PWR_MGMT_1, 128); // reset accelerometer
		writeI2CReg(MPU9250, MPU9250_PWR_MGMT_1, 0);
		writeI2CReg(MPU9250, MPU9250_PWR_MGMT_1, 1);
		writeI2CReg(MPU9250, MPU9250_BYPASS_EN, 2); // allows i2c access to magnetometer
		databotAK8963MageneticField(); // initialize magnetometer
		delay(20); // allow time for accelerometer startup
	}
	accelStarted = true;
}
static void databotReadData(int i2cAddr, int reg) {
	// Request data starting at reg
	Wire.beginTransmission(i2cAddr);
	Wire.write(reg);
	Wire.endTransmission();

	// Read data
	int count = sizeof(databotData);
	Wire.requestFrom(i2cAddr, count);
	for (int i = 0; i < count; i++) {
		databotData[i] = Wire.available() ? Wire.read() : 0;
	}
}

static int databotSigned16IntAt(int i) {
	// Return signed 16-bit value at the given index in databotData.

	int val = (databotData[i] << 8) | databotData[i + 1];
	if (val >= 32768) val -= 65536; // negative 16-bit value
	return val;
}

static int readAcceleration(int registerID) {
	if (!accelStarted) startAccelerometer();
	int val = 0;

	switch (accelType) {
	case accel_ICM20948:
		setRegisterBank(0);
		databotReadData(ICM20948, 0x2D);
		if (1 == registerID) val = databotSigned16IntAt(0); // x-axis
		if (3 == registerID) val = databotSigned16IntAt(2); // y-axis
		if (5 == registerID) val = databotSigned16IntAt(4); // z-axis
		return (100 * val) >> 14;
	case accel_MPU9250:
		databotReadData(MPU9250, MPU9250_ACCEL_XOUT_H);
		if (1 == registerID) val = databotSigned16IntAt(2); // x-axis
		if (3 == registerID) val = databotSigned16IntAt(0); // y-axis
		if (5 == registerID) val = databotSigned16IntAt(4); // z-axis
		return (100 * val) >> 14;
	}
	return 0;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
	// See ICM20948 Register Map and Descriptions, ACCEL_CONFIG, pg. 64.
	// See MPU9250 Register Map and Descriptions, ACCEL_CONFIG, pg. 14.

	if ((range < 0) || (range > 3)) return; // out of range
	switch (accelType) {
	case accel_ICM20948:
		setRegisterBank(2);
		writeI2CReg(ICM20948, ICM20948_ACCEL_CONFIG, ICM20948_FILTERING | (range << 1));
		break;
	case accel_MPU9250:
		writeI2CReg(MPU9250, 0x1C, (range << 3));
		break;
	}
}

static int readTemperature() {
	#define LPS22HD 0x5C
	writeI2CReg(LPS22HD, 0x11, 1);
	delay(1); // wait for data
	int val = readI2CReg(LPS22HD, 0x2B); // low byte
	val |= (readI2CReg(LPS22HD, 0x2C) << 8); // high byte
	if (val >= 32768) val -= 65536;
	int fudgeFactor = 1230; // partially compensate for the heat inside Databot case
	taskSleep(10);
	return (val - fudgeFactor) / 100; // degrees C
}

// AK09916 magnetometer built into ICM20948
#define AK09916_ADDR 0x0C
#define AK09916_SLAVE_ADDR 0x03
#define AK09916_SLAVE_REG 0x04
#define AK09916_SLAVE_CTRL 0x05
#define AK09916_SLAVE_D0 0x06
#define AK09916_MAG_DATA 0x3B

// AK8963 magnetometer built into MPU9250
#define AK8963 0x0C
#define AK8963_X_LOW 0x03
#define AK8963_CONTROL_1 0x0A

static int databotMagStarted = false;

static void writeAK09916Register(int magReg, int value) {
	setRegisterBank(3);
	writeI2CReg(ICM20948, AK09916_SLAVE_ADDR, AK09916_ADDR);
	writeI2CReg(ICM20948, AK09916_SLAVE_REG, magReg);
	writeI2CReg(ICM20948, AK09916_SLAVE_D0, value);
	writeI2CReg(ICM20948, AK09916_SLAVE_CTRL, 0x81);
}

static void startReadingAK09916() {
	setRegisterBank(3);
	writeI2CReg(ICM20948, AK09916_SLAVE_ADDR, 128 | AK09916_ADDR); // read bit + address
	writeI2CReg(ICM20948, AK09916_SLAVE_REG, 17); // 17 is start of mag data in AK09916
	writeI2CReg(ICM20948, AK09916_SLAVE_CTRL, 128 | 8); // must read 8 bytes, including status
	setRegisterBank(0);
}

static int databotAK09916MageneticField() {
	static uint8 magData[6];

	if (!databotMagStarted) {
		setRegisterBank(0);
		writeI2CReg(ICM20948, 3, 32); // set up I2C communications with magnetometer
		setRegisterBank(3);
		writeI2CReg(ICM20948, 1, 7); // set I2C clock rate
		writeAK09916Register(0x32, 1); // reset magnetometer
		delay(10);
		writeAK09916Register(0x31, 8); // sample magnetometer at 100 Hz
		startReadingAK09916();
		delay(20); // allow time to aquire the first sample
		databotMagStarted = true;
	}

	// Request mag data
	setRegisterBank(0);
	Wire.beginTransmission(ICM20948);
	Wire.write(AK09916_MAG_DATA);
	Wire.endTransmission(true);

	// Read mag data
	int count = sizeof(magData);
	Wire.requestFrom(ICM20948, count);
	for (int i = 0; i < count; i++) {
		magData[i] = Wire.available() ? Wire.read() : 0;
	}

	int magX = fix16bitSign((magData[1] << 8) + magData[0]);
	int magY = fix16bitSign((magData[3] << 8) + magData[2]);
	int magZ = fix16bitSign((magData[5] << 8) + magData[4]);

	return sqrt((magX * magX) + (magY * magY) + (magZ * magZ));
}

static int databotAK8963MageneticField() {
	static uint8 magData[7]; // includes ST2 register

	if (!databotMagStarted) {
		delay(1);
		writeI2CReg(AK8963, AK8963_CONTROL_1, 0); // switch to powerdown mode
		delay(1);
		writeI2CReg(AK8963, AK8963_CONTROL_1, 0x16); // 16-bit, 100 Hz, continuous
		delay(10); // wait for first sample (min 8 msecs)
		databotMagStarted = true;
	}

	// Request data starting at reg
	Wire.beginTransmission(AK8963);
	Wire.write(AK8963_X_LOW);
	Wire.endTransmission();

	// Read data
	int count = sizeof(magData);
	Wire.requestFrom(AK8963, count);
	for (int i = 0; i < count; i++) {
		magData[i] = Wire.available() ? Wire.read() : 0;
	}

	int magX = fix16bitSign((magData[1] << 8) + magData[0]);
	int magY = fix16bitSign((magData[3] << 8) + magData[2]);
	int magZ = fix16bitSign((magData[5] << 8) + magData[4]);

	return sqrt((magX * magX) + (magY * magY) + (magZ * magZ));
}

static int databotMageneticField() {
	if (!accelStarted) startAccelerometer(); // detect accelerometer type
	switch (accelType) {
	case accel_ICM20948:
		return databotAK09916MageneticField();
	case accel_MPU9250:
		return databotAK8963MageneticField();
	}
	return 0;
}

#elif defined(FOXBIT)

#if defined(NEZHA_ESP32_DISABLED)
	// The Nezha's QMI8658 is on the internal I2C bus, not the main one, and its
	// address is not fixed. Elecfreaks' own driver probes 0x6A, falls back to
	// 0x6B and then verifies the part ID (boards/Elecfreaks/drivers/Qmi8658.cpp),
	// so this does the same. Foxbit's part is on the main bus at 0x6B.
	#define QMI8658_PART_ID_REG 0
	#define QMI8658_PART_ID 5
	static int qmi8658Addr = 0x6A; // set by startQMI8658(), which probes both addresses
	#define qmi8658WriteReg(reg, val)	writeInternalI2CReg(qmi8658Addr, (reg), (val))
	#define qmi8658ReadReg(reg)			readInternalI2CReg(qmi8658Addr, (reg))
#else
	static const int qmi8658Addr = 107;
	#define qmi8658WriteReg(reg, val)	writeI2CReg(qmi8658Addr, (reg), (val))
	#define qmi8658ReadReg(reg)			readI2CReg(qmi8658Addr, (reg))
#endif

#define QMI8658_CTRL2 3
#define QMI8658_CTRL3 4
#define QMI8658_CTRL7 8
#define QMI8658_TEMP 51
#define QMI8658_ACCEL_XOUT 53

static void startQMI8658() {
	#if defined(NEZHA_ESP32_DISABLED)
		// The internal I2C helpers start their own bus on first use. Find which
		// address the part answers on before configuring it.
		if (readInternalI2CReg(0x6A, QMI8658_PART_ID_REG) == QMI8658_PART_ID) {
			qmi8658Addr = 0x6A;
		} else if (readInternalI2CReg(0x6B, QMI8658_PART_ID_REG) == QMI8658_PART_ID) {
			qmi8658Addr = 0x6B;
		} else {
			return; // no QMI8658 on the internal bus
		}
	#else
		if (!wireStarted) startWire();
		if (!wireStarted) return;
	#endif

	qmi8658WriteReg(QMI8658_CTRL2, (0 << 4) | 3);	// accel range +/- 2G, ODR = 1000
	qmi8658WriteReg(QMI8658_CTRL3, (5 << 4) | 3);	// gyro range = 512 deg/sec, ODR = 1000
	qmi8658WriteReg(QMI8658_CTRL7, 3);	// enable accel + gyro
	taskSleep(150); // wait for accelerometer to start up
	accelStarted = true;
}

static int qmi8658Read16Bit(int reg) {
	if (!accelStarted) startQMI8658();
	if (!accelStarted) return 0;
	int lowByte = qmi8658ReadReg(reg);
	int highByte = qmi8658ReadReg(reg + 1);
	return fix16bitSign((highByte << 8) | lowByte);
}

static int readAcceleration(int registerID) {
	int val = 0;
	#if defined(NEZHA_ESP32_DISABLED)
		if (1 == registerID) val = -qmi8658Read16Bit(QMI8658_ACCEL_XOUT + 2); // x-axis
		if (3 == registerID) val = qmi8658Read16Bit(QMI8658_ACCEL_XOUT); // y-axis
		if (5 == registerID) val = -qmi8658Read16Bit(QMI8658_ACCEL_XOUT + 4); // z-axis
	#else
		if (1 == registerID) val = -qmi8658Read16Bit(QMI8658_ACCEL_XOUT); // x-axis
		if (3 == registerID) val = -qmi8658Read16Bit(QMI8658_ACCEL_XOUT + 2); // y-axis
		if (5 == registerID) val = -qmi8658Read16Bit(QMI8658_ACCEL_XOUT + 4); // z-axis
	#endif
	return (100 * val) >> 14;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.

	if (!accelStarted) startQMI8658();
	if (!accelStarted) return;
	if ((range < 0) || (range > 3)) return; // out of range
	qmi8658WriteReg(QMI8658_CTRL2, (range << 4) | 3);	// ODR = 1000
}

static int readTemperature() {
	if (!accelStarted) startQMI8658();
	if (!accelStarted) return 0;

	int fudgeFactor = -5;
	return (qmi8658Read16Bit(QMI8658_TEMP) >> 8) + fudgeFactor;
}

#elif defined(DUELink)

#if defined(DISABLED_DUELINK_ACCELEROMETER)

// DISABLED! Unfortunately, enabling this code adds ~10k to the compiled code size.
// That is more than the available code space without shrinking the code store by 4k.

#define MC3216_ADDR 0x4C

static void startMC3216() {
	if (!wireStarted) startWire();
	if (!wireStarted) return;

	writeI2CReg(MC3216_ADDR, 0x07, 0);		// stop accelerometer
	writeI2CReg(MC3216_ADDR, 0x08, 9);		// sampling rate: 128 Hz
	writeI2CReg(MC3216_ADDR, 0x20, 3);		// +/-2G range, 10-bit resolution
	writeI2CReg(MC3216_ADDR, 0x07, 1);		// start accelerometer
	taskSleep(150); // wait for accelerometer to start up
	accelStarted = true;
}

static int mc3216Read16Bit(int reg) {
	if (!accelStarted) startMC3216();
	if (!accelStarted) return 0;
	int lowByte = readI2CReg(MC3216_ADDR, reg);
	int highByte = readI2CReg(MC3216_ADDR, reg + 1);
	return fix16bitSign((highByte << 8) | lowByte);
}

static int readAcceleration(int registerID) {
	if (!IS_DUE_STEM) return 0;

	int val = 0;
	if (1 == registerID) val = mc3216Read16Bit(13); // x-axis
	if (3 == registerID) val = -mc3216Read16Bit(15); // y-axis
	if (5 == registerID) val = mc3216Read16Bit(17); // z-axis
	return (100 * val) >> 8;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.

	if (!IS_DUE_STEM) return;

	if (!accelStarted) startMC3216();
	if (!accelStarted) return;
	if ((range < 0) || (range > 3)) return; // out of range
	writeI2CReg(MC3216_ADDR, 0x07, 0);					// stop accelerometer
	writeI2CReg(MC3216_ADDR, 0x20, (range << 4) | 3);	// range + 10-bit resolution
	writeI2CReg(MC3216_ADDR, 0x07, 1);					// start accelerometer
}

#endif // DISABLED_DUELINK_ACCELEROMETER

static int readTemperature() {
	if (IS_DUE_STEM) {
		// Use built-in temperature sensor
		OBJ pinArg = int2obj(9);
		int analogValue = obj2int(primAnalogRead(1, &pinArg));
		int mVx10 = (33000 * analogValue) / 1023;
		return (mVx10 - 4000) / 195;
	}

	// use temperature sensor on the STM32C071 processor chip
	const int slope = 151; // degrees C per ADC increment * 100 (for CincoBit)
	const int zeroPoint = 2200; // for 10 readings

	// collect the sum of 10 ADC readings to average out jitter
	int adcTotal = 0;
	for (int i = 0; i < 10; i++) adcTotal += analogRead(ATEMP);

	return (((adcTotal - zeroPoint) * slope) + 500) / 1000; // temp in degrees C
}

static int readAcceleration(int registerID) { return 0; }
static void setAccelRange(int range) { }

// Support Springbot START
#elif defined(SPRINGBOT)

// Kionix KX022-1022 accelerometer on external I2C bus.
// I2C address: 0x1F
// INT1 connected to IO21 (not used by these primitives; polling is used).

#define KX022_ID		0x1F

// Register map (KX022 family)
#define KX022_WHO_AM_I	0x0F
#define KX022_CNTL1		0x18
#define KX022_CNTL2		0x19
#define KX022_ODCTRL	0x1B

#define KX022_XOUT_H	0x07
#define KX022_YOUT_H	0x09
#define KX022_ZOUT_H	0x0B

#define KX022_INT1_PIN 21

static int kx022Range = 0; // 0..3 => +/-2/4/8/16g

static void kx022Write(int reg, int val) {
	writeI2CReg(KX022_ID, reg, val);
}

static int kx022Read(int reg) {
	return readI2CReg(KX022_ID, reg);
}

static void startAccelerometer() {
	// Put INT1 pin into a safe state (optional; primitives poll for data).
	pinMode(KX022_INT1_PIN, INPUT_PULLUP);

	// Soft reset (CNTL2.SRST = 1). Some variants ignore this; it's safe to try.
	kx022Write(KX022_CNTL2, 0x80);
	delay(2);

	// Standby before configuration (CNTL1.PC1 = 0)
	kx022Write(KX022_CNTL1, 0x00);
	delay(1);

	// Output data rate. Pick a conservative default.
	// Many KX022 parts accept 0x02 as ~50 Hz; if unsupported it will be ignored.
	kx022Write(KX022_ODCTRL, 0x02);
	delay(1);

	// Enable high resolution (CNTL1.RES = 1), default range +/-2g (GSEL = 0), and enable (PC1 = 1).
	// CNTL1 bits (typical KX022): PC1(7), RES(6), DRDYE(5), GSEL1:GSEL0(4:3)
	kx022Range = 0;
	kx022Write(KX022_CNTL1, 0xC0); // 1100 0000
	delay(2);

	accelStarted = true;
}

static int readAcceleration(int registerID) {
	if (!accelStarted) startAccelerometer();

	int reg = 0;
	// X and Y axes are swapped
	if (1 == registerID) reg = KX022_YOUT_H; // x-axis (high byte)
	if (3 == registerID) reg = KX022_XOUT_H; // y-axis (high byte)
	if (5 == registerID) reg = KX022_ZOUT_H; // z-axis (high byte)

	int val = (reg != 0) ? kx022Read(reg) : 0;
	val = (val >= 128) ? (val - 256) : val; // signed byte

	if (val < -127) val = -127;
	if (val > 127) val = 127;

	if ((1 == registerID) || (5 == registerID)) val = -val; // X and Z inverted

	// Scale to MicroBlocks convention: approx. -200..200
	return (val * 200) / 127;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.
	if (range < 0) range = 0;
	if (range > 3) range = 3;
	kx022Range = range;

	// Put in standby, update GSEL bits, then re-enable.
	// Keep RES=1.
	int gselBits = (range & 0x03) << 3; // bits 4:3
	kx022Write(KX022_CNTL1, 0x40 | gselBits); // RES=1, PC1=0
	delay(1);
	kx022Write(KX022_CNTL1, 0xC0 | gselBits); // RES=1, PC1=1
	delay(2);
}

static int readTemperature() {
	// Read temperature (°C) from an Asair AHT20 temperature/humidity sensor on I2C address 0x38.
	// Returns an integer temperature in °C (rounded to nearest).
	// This does a single-shot measurement each time it's called.

	const uint8_t AHT20_ID = 0x38;
	static bool aht20Inited = false;

	auto aht20InitIfNeeded = [&]() -> bool {
		if (!wireStarted) startWire();
		if (!wireStarted) return false;

		if (aht20Inited) return true;

		// Initialization command: 0xBE, 0x08, 0x00
		Wire.beginTransmission(AHT20_ID);
		Wire.write((uint8_t)0xBE);
		Wire.write((uint8_t)0x08);
		Wire.write((uint8_t)0x00);
		int err = Wire.endTransmission();
		if (err) return false;

		delay(10);
		aht20Inited = true;
		return true;
	};

	if (!aht20InitIfNeeded()) return 0;

	// Trigger measurement command: 0xAC, 0x33, 0x00
	Wire.beginTransmission(AHT20_ID);
	Wire.write((uint8_t)0xAC);
	Wire.write((uint8_t)0x33);
	Wire.write((uint8_t)0x00);
	int err = Wire.endTransmission();
	if (err) return 0;

	// Wait for measurement to complete.
	delay(80);

	// Read 6 bytes: status, hum[19:12], hum[11:4], hum[3:0]+temp[19:16], temp[15:8], temp[7:0]
	uint8_t buf[6] = {0,0,0,0,0,0};
	Wire.requestFrom((int)AHT20_ID, 6);
	for (int i = 0; i < 6 && Wire.available(); i++) {
		buf[i] = Wire.read();
	}

	// If busy bit (bit7) is still set, allow a short extra wait and retry once.
	if (buf[0] & 0x80) {
		delay(20);
		Wire.requestFrom((int)AHT20_ID, 6);
		for (int i = 0; i < 6 && Wire.available(); i++) {
			buf[i] = Wire.read();
		}
		if (buf[0] & 0x80) return 0;
	}

	uint32_t rawTemp = ((uint32_t)(buf[3] & 0x0F) << 16) | ((uint32_t)buf[4] << 8) | (uint32_t)buf[5];

	// Temperature formula (datasheet): T = (raw / 2^20) * 200 - 50
	float tC = ((float)rawTemp * 200.0f / 1048576.0f) - 50.0f;

	// Round to nearest int.
	int tInt = (int)((tC >= 0) ? (tC + 0.5f) : (tC - 0.5f));
	return tInt;
}
// Support Springbot END

#elif defined(DATABOT_V3) || defined(M5Stick_S3)

#if defined(M5Stick_S3)
	// BMI270 and M5PM1 share Wire1 (internal I2C bus)
	// These definitions are reverted at the end of the DATABOT_V3/M5Stick_S3 #elif section
	#define Wire Wire1
	#define readI2CReg readInternalI2CReg
	#define writeI2CReg writeInternalI2CReg
#endif

#include "bmi270config.h" // 8k proprietary configuration file

#define BMI270_ADDR				0x68

#define BMI270_DATA				0x0C	// sensor data start: acc xyz (6B) + gyro xyz (6B)
#define BMI270_INTERNAL_STATUS	0x21	// bits3:0 message (0x01 = init_ok)
#define BMI270_RANGE			0x41	// accelerator range
#define BMI270_CONFIG_CTRL		0x59
#define BMI270_CONFIG_ADDR_0	0x5B	// bits3:0 = word-address bits 3:0
#define BMI270_CONFIG_ADDR_1	0x5C	// bits7:0 = word-address bits 11:4
#define BMI270_CONFIG_DATA		0x5E
#define BMI270_PWR_CONF			0x7C	// bit0 adv_power_save
#define BMI270_PWR_CTRL			0x7D	// bit0 aux_en, bit1 gyr_en, bit2 acc_en, bit3 temp_en
#define BMI270_CMD				0x7E

static uint8_t bmi270data[12];

static void bmi270EnableGyroAutoOffsetComp(); // forward reference

static void bmi270Init() {
	if (accelStarted) return;

	writeI2CReg(BMI270_ADDR, BMI270_CMD, 0xB6); // soft reset
	delay(5); // leave time for reset to complete (must be > 2 msecs)
	writeI2CReg(BMI270_ADDR, BMI270_PWR_CONF, 0); // disable advanced power save
	delay(1);

	// load 8k proprietary configuration file
	writeI2CReg(BMI270_ADDR, BMI270_CONFIG_CTRL, 0); // start config load
	for (int offset = 0; offset < sizeof(bmi270_config_file); offset += 32) {
		int byteCount = sizeof(bmi270_config_file) - offset;
		if (byteCount > 32) byteCount = 32; // write at most 32 bytes at a time

		// write the starting word address for this chunk
		int wordAddress = offset / 2;
		writeI2CReg(BMI270_ADDR, BMI270_CONFIG_ADDR_0, wordAddress & 0x0F);
		writeI2CReg(BMI270_ADDR, BMI270_CONFIG_ADDR_1, (wordAddress >> 4) & 0xFF);

		Wire.beginTransmission(BMI270_ADDR);
		Wire.write(BMI270_CONFIG_DATA);
		Wire.write(&bmi270_config_file[offset], byteCount);
		Wire.endTransmission();
	}
	writeI2CReg(BMI270_ADDR, BMI270_CONFIG_CTRL, 1); // end config load
	delay(20);
	int status = readI2CReg(BMI270_ADDR, BMI270_INTERNAL_STATUS) & 0x0F;
	if (status != 1) {
		reportNum("bad status when writing BMI270 config", status);
		return;
	}
	writeI2CReg(BMI270_ADDR, BMI270_RANGE, 0); // set range to +/- 2G
	#if defined(M5Stick_S3)
		writeI2CReg(BMI270_ADDR, 0x40, 0xA8); // normal filtering, 100 Hz accelerometer
		writeI2CReg(BMI270_ADDR, 0x42, 0xA9); // normal filtering, 200 Hz gyroscope
		writeI2CReg(BMI270_ADDR, 0x43, 0); // +/- 2000 degrees/sec
	#endif
	writeI2CReg(BMI270_ADDR, BMI270_PWR_CTRL, 0x0E); // acc_en=1, gyr_en=1, temp_en=1
	bmi270EnableGyroAutoOffsetComp(); // turn on gyro offset self-compensation
	accelStarted = true;
}

static void bmi270ReadData() {
	memset(bmi270data, 0, sizeof(bmi270data)); // clear the buffer
	if (!accelStarted) bmi270Init();
	if (!accelStarted) return;

	Wire.beginTransmission(BMI270_ADDR);
	Wire.write(BMI270_DATA);
	Wire.endTransmission(false);

	Wire.requestFrom(BMI270_ADDR, 12);
	for (int i = 0; i < 12; i++) bmi270data[i] = Wire.available() ? Wire.read() : 0;
}

static int readAcceleration(int registerID) {
	int val = 0;

	bmi270ReadData();
	if (1 == registerID) val = (int16_t)((bmi270data[1] << 8) | bmi270data[0]); // x-axis
	if (3 == registerID) val = -(int16_t)((bmi270data[3] << 8) | bmi270data[2]); // y-axis
	if (5 == registerID) val = (int16_t)((bmi270data[5] << 8) | bmi270data[4]); // z-axis

	return (100 * val) >> 14;
}

static void setAccelRange(int range) {
	// Range is 0, 1, 2, or 3 for +/- 2, 4, 8, or 16 g.

	if (!accelStarted) bmi270Init();
	if (!accelStarted) return;
	if ((range < 0) || (range > 3)) return; // out of range

	writeI2CReg(BMI270_ADDR, BMI270_RANGE, range);
}

static int readTemperature() {
	if (!accelStarted) bmi270Init();
	int16_t rawTemp = (readI2CReg(BMI270_ADDR, 0x23) << 8) | readI2CReg(BMI270_ADDR, 0x22);
	int degreesC = (rawTemp >> 9) + 23;
	#if defined(DATABOT_V3)
		degreesC -= 13; // -13 adjusts for self-heating inside the databot case
	#endif
	return degreesC;
}

// Databot V3 Gyro Setup

#define REG_FEAT_PAGE			0x2F	// bits2:0 page: selects which page FEATURES[0x30..0x3F] maps to
#define FEAT_PAGE_GEN_SET_1		1		// GEN_SET_1 lives on feature page 1
#define FEAT_ADDR_GEN_SET_1		0x34	// word register (LSB @0x34, MSB @0x35)

#define REG_OFFSET_6			0x77	// bit6 gyr_off_en, bit7 gyr_gain_en (NVM backed)
#define OFFSET_6_GYR_OFF_EN		(1 << 6)
#define GEN_SET_1_GYR_SELF_OFF	(1 << 9)

// Feature registers (0x30-0x3F) are a 16-byte window onto 8 banked pages,
// selected by REG_FEAT_PAGE, and must be accessed as 16-bit words (datasheet 4.8.1).
static uint16_t bmi270ReadFeatWord(uint8_t page, uint8_t addr) {
	writeI2CReg(BMI270_ADDR, REG_FEAT_PAGE, page & 0x07);
	Wire.beginTransmission(BMI270_ADDR);
	Wire.write(addr);
	Wire.endTransmission(false);
	Wire.requestFrom(BMI270_ADDR, 2);
	uint8_t lo = Wire.read();
	uint8_t hi = Wire.read();
	return ((uint16_t) hi << 8) | lo;
}

static void bmi270WriteFeatWord(uint8_t page, uint8_t addr, uint16_t val) {
	writeI2CReg(BMI270_ADDR, REG_FEAT_PAGE, page & 0x07);
	Wire.beginTransmission(BMI270_ADDR);
	Wire.write(addr);
	Wire.write((uint8_t) (val & 0xFF));
	Wire.write((uint8_t) (val >> 8));
	Wire.endTransmission();
}

// Enables the gyroscope's automatic In-use Offset Compensation (IOC)
// (datasheet 4.13.2). When enabled, it continuously re-estimates the
// gyro offsets and rewrites OFFSET_3..OFFSET_6 with no host interaction.
// host must not write those registers itself while this is active.
static void bmi270EnableGyroAutoOffsetComp() {
	uint8_t off6 = readI2CReg(BMI270_ADDR, REG_OFFSET_6);
	off6 |= OFFSET_6_GYR_OFF_EN; // apply OFFSET_3..OFFSET_6 to gyro data
	writeI2CReg(BMI270_ADDR, REG_OFFSET_6, off6);

	uint16_t genSet1 = bmi270ReadFeatWord(FEAT_PAGE_GEN_SET_1, FEAT_ADDR_GEN_SET_1);
	genSet1 |= GEN_SET_1_GYR_SELF_OFF; // let the device auto-update the offset, not the host
	bmi270WriteFeatWord(FEAT_PAGE_GEN_SET_1, FEAT_ADDR_GEN_SET_1, genSet1);

	writeI2CReg(BMI270_ADDR, REG_FEAT_PAGE, 0); // restore default feature page
}

static OBJ primGyro(int argCount, OBJ *args) {
	if (argCount < 1) return fail(notEnoughArguments);
	int axis = evalInt(args[0]); // 1 = X, 2 = Y, 3 = Z
	if ((axis < 1) || (axis > 3)) return zeroObj;
	bmi270ReadData();
	int offset = 6 + ((axis - 1) * 2);
	int val = (int16_t) ((bmi270data[offset + 1] << 8) | bmi270data[offset]);
	return int2obj((val * 2000) / 32768); // degrees/sec at the configured +/- 2000 range
}

#if defined(M5Stick_S3)
	// Revert these definitions
	#undef Wire
	#undef readI2CReg
	#undef writeI2CReg
#endif

#elif defined(RP2040_PHILHOWER)

static int readTemperature() { return analogReadTemp(); }
static int readAcceleration(int reg) { return 0; } // RP2040 has no accelerometer
static void setAccelRange(int range) { } // RP2040 has no accelerometer

#elif defined(NEZHA_ESP32)

static int readTemperature() {
	int fudgeFactor = 8; // adjusts for internal heating
	return nezhaMB_TemperatureC() - fudgeFactor;
}

static int readAcceleration(int reg) {
	int val = 0;

	if (1 == reg) val = -nezhaMB_RawAccelerationY(); // x-axis (left-right tilt)
	if (3 == reg) val = nezhaMB_RawAccelerationX();  // y-axis (front-back tilt)
	if (5 == reg) val = -nezhaMB_RawAccelerationZ(); // z-axis
	return (100 * val) >> 14;
}

static void setAccelRange(int range) {
	nezhaMB_SetAccelerometerRange(range);
}

#elif defined(EXTERNAL_ACCELEROMETER)
// Vendor-specific boards implement these functions in a board source file.
extern int readAcceleration(int reg);
extern int readTemperature();
extern void setAccelRange(int range);

#else // stubs for non-micro:bit boards

static int readAcceleration(int reg) { return 0; }
static int readTemperature() { return 0; }
static void setAccelRange(int range) { }

#endif // micro:bit primitve support

#if defined(BM8563_RTC)

#define RTC8563_ADDR 0x51

static uint8_t bcd2ToByte(uint8_t value) {
	return (((value & 0xF0) >> 4) * 10) + (value & 0x0F);
}

static uint8_t byteToBcd2(uint8_t value) {
	return ((value / 10) << 4) | (value % 10);
}

static void startBM8563() {
	#if defined(M5_DIN_METER)
		Wire1.begin(11, 12);
	#else
		Wire1.begin(21, 22);
	#endif
	Wire1.setClock(400000);
}

static OBJ primRTCSetDate(int argCount, OBJ *args) {
	startBM8563();
	Wire1.beginTransmission(RTC8563_ADDR);
	Wire1.write(0x05);
	Wire1.write(byteToBcd2(obj2int(args[2])));
	Wire1.write(byteToBcd2(obj2int(args[3])));
	Wire1.write(byteToBcd2(obj2int(args[1])));
	Wire1.write(byteToBcd2(obj2int(args[0]) % 100));
	Wire1.endTransmission();
	return falseObj;
}

static OBJ primRTCSetTime(int argCount, OBJ *args) {
	startBM8563();
	Wire1.beginTransmission(RTC8563_ADDR);
	Wire1.write(0x02);
	Wire1.write(byteToBcd2(obj2int(args[2])));
	Wire1.write(byteToBcd2(obj2int(args[1])));
	Wire1.write(byteToBcd2(obj2int(args[0])));
	Wire1.endTransmission();
	return falseObj;
}

static OBJ primRTCReadDate(int argCount, OBJ *args) {
	OBJ result = newObj(ListType, 5, zeroObj);
	if (!result) return falseObj;
	uint8_t buf[4] = {0};
	startBM8563();
	Wire1.beginTransmission(RTC8563_ADDR);
	Wire1.write(0x05);
	Wire1.endTransmission();
	Wire1.requestFrom(RTC8563_ADDR, 4);
	for (int i = 0; i < 4; i++) buf[i] = Wire1.available() ? Wire1.read() : 0;
	FIELD(result, 0) = int2obj(4);
	FIELD(result, 1) = int2obj(2000 + bcd2ToByte(buf[3]));
	FIELD(result, 2) = int2obj(bcd2ToByte(buf[2] & 0x1F));
	FIELD(result, 3) = int2obj(bcd2ToByte(buf[0] & 0x3F));
	FIELD(result, 4) = int2obj(bcd2ToByte(buf[1] & 0x07));
	return result;
}

static OBJ primRTCReadTime(int argCount, OBJ *args) {
	OBJ result = newObj(ListType, 4, zeroObj);
	if (!result) return falseObj;
	uint8_t buf[3] = {0};
	startBM8563();
	Wire1.beginTransmission(RTC8563_ADDR);
	Wire1.write(0x02);
	Wire1.endTransmission();
	Wire1.requestFrom(RTC8563_ADDR, 3);
	for (int i = 0; i < 3; i++) buf[i] = Wire1.available() ? Wire1.read() : 0;
	FIELD(result, 0) = int2obj(3);
	FIELD(result, 1) = int2obj(bcd2ToByte(buf[2] & 0x3F));
	FIELD(result, 2) = int2obj(bcd2ToByte(buf[1] & 0x7F));
	FIELD(result, 3) = int2obj(bcd2ToByte(buf[0] & 0x7F));
	return result;
}

#endif // BM8563_RTC

static void i2cReadBytes(int deviceID, int reg, int *buf, int bufSize) {
	#if defined(ARDUINO_SAMD_CIRCUITPLAYGROUND_EXPRESS) || \
		defined(ARDUINO_NRF52840_CIRCUITPLAY) || \
		defined(ARDUINO_M5Stack_Core_ESP32) || defined(ARDUINO_M5STACK_FIRE) || \
		defined(ARDUINO_M5STACK_Core2) || \
		defined(ARDUINO_M5Stick_C) || defined(ARDUINO_M5Stick_C2) || \
		defined(M5Atom_Matrix) || defined(M5Atom_S3_TFT)

		// Use Wire1, the internal i2c bus
		Wire1.beginTransmission(deviceID);
		Wire1.write(reg);
		int error = Wire1.endTransmission((bool) false);
		if (error) {
			reportNum("i2c read error", error);
			taskSleep(5);
			return;
		}
		Wire1.requestFrom(deviceID, bufSize);
		for (int i = 0; i < bufSize; i++) {
			buf[i] = Wire1.available() ? Wire1.read() : 0;
		}
	#else
		// Use Wire, the primary/external i2c bus
		Wire.beginTransmission(deviceID);
		Wire.write(reg);
		int error = Wire.endTransmission((bool) false);
		if (error) {
			reportNum("i2c read error", error);
			taskSleep(5);
			return;
		}

		#if defined(NRF51)
			noInterrupts();
			Wire.requestFrom(deviceID, bufSize);
			interrupts();
		#else
			Wire.requestFrom(deviceID, bufSize);
		#endif

		for (int i = 0; i < bufSize; i++) {
			buf[i] = Wire.available() ? Wire.read() : 0;
		}
	#endif
}

OBJ primAcceleration(int argCount, OBJ *args) {
	// Return the magnitude of the acceleration vector, regardless of device orientation.

	int deviceID = -1, reg;

	if (!accelStarted) readAcceleration(1); // initialize the accelerometer

	#if defined(ARDUINO_BBC_MICROBIT) || defined(ARDUINO_SINOBIT) || \
		defined(ARDUINO_BBC_MICROBIT_V2) || defined(CALLIOPE_V3)
		if (accel_unknown == accelType) startAccelerometer();
		switch (accelType) {
		case accel_MMA8653:
			deviceID = MMA8653_ID;
			reg = 1;
			break;
		case accel_LSM303:
			deviceID = LSM303_ID;
			reg = 0x29 | 0x80; // address + auto-increment flag
			break;
		case accel_FXOS8700:
			deviceID = FXOS8700_ID;
			reg = 1;
			break;
		default:
			break;
		}
		deviceID = -1; // xxx disable this optimization on micro:bit for now
	#elif defined(ARDUINO_CALLIOPE_MINI)
		deviceID = BMX055;
		reg = 3;
	#elif defined(ARDUINO_CITILAB_ED1)
		if (accelType == accel_LIS3DH) {
			deviceID = LIS3DH_ID;
			reg = 0x29 | 0x80; // address + auto-increment flag
		} else if (accelType == accel_MXC6655) {
			deviceID = MXC6655_ID;
			reg = 0x03;
		}
	#elif defined(ARDUINO_SAMD_CIRCUITPLAYGROUND_EXPRESS) || defined(ARDUINO_NRF52840_CIRCUITPLAY)
		deviceID = LIS3DH_ID;
		reg = 0x29 | 0x80; // address + auto-increment flag
	#elif defined(ARDUINO_M5Stack_Core_ESP32) || defined(ARDUINO_M5STACK_FIRE) || \
		defined(ARDUINO_M5STACK_Core2) || defined(ARDUINO_M5Stick_C) || \
		defined(ARDUINO_M5Stick_C2) || defined(M5Atom_Matrix) || defined(M5Atom_S3_TFT)
		deviceID = MPU6886_ID;
		reg = 0x3B;
		#if defined(ARDUINO_M5STACK_Core2)
			if (isCore2BMI270) deviceID = -1; // BMI270 (Core2 v1.3): no MPU6886 bulk read
		#endif
	#endif

	int x, y, z;
	if (deviceID < 0) { // read x, y, and z as independent calls
		x = readAcceleration(1);
		y = readAcceleration(3);
		z = readAcceleration(5);
	} else { // use bulk read using the primary i2c bus (Wire)
		const int bufSize = 5;
		int buf[bufSize] = {0, 0, 0, 0, 0};
		i2cReadBytes(deviceID, reg, buf, bufSize);
		// convert to signed values in range -128 to 127
		x = buf[0] > 127 ? buf[0] - 256 : buf[0];
		y = buf[2] > 127 ? buf[2] - 256 : buf[2];
		z = buf[4] > 127 ? buf[4] - 256 : buf[4];
		x = ((x * 200) >> 7);
		y = ((y * 200) >> 7);
		z = ((z * 200) >> 7);
	}
	#ifdef ARDUINO_CITILAB_ED1
		if (accelType == accel_MXC6655) z = -z - 25; // fix z value from MXC6655
	#endif
	int accel = (int) sqrt((x * x) + (y * y) + (z * z));
	return int2obj(accel);
}

OBJ primSetAccelerometerRange(int argCount, OBJ *args) {
	// Argument is 1, 2, 4, or 8 (#g's to read 100) for full scale of +/- 2, 4, 8, or 16g.
	// The argument give the number of G's that output as 100.

	if (argCount < 1) return fail(notEnoughArguments);
	if (!isInt(args[0])) return fail(needsIntegerError);
	int arg = obj2int(args[0]);

	// Map argument to a range setting 0-3
	int rangeSetting = 0;
	if (arg <= 1) { // default
		rangeSetting = 0;
	} else if (arg <= 2) {
		rangeSetting = 1;
	} else if (arg <= 4) {
		rangeSetting = 2;
	} else {
		rangeSetting = 3;
	}
	setAccelRange(rangeSetting);
	taskSleep(2);
	return falseObj;
}

OBJ primMBTemp(int argCount, OBJ *args) { return int2obj(readTemperature()); }
OBJ primMBTiltX(int argCount, OBJ *args) { return int2obj(readAcceleration(1)); }
OBJ primMBTiltY(int argCount, OBJ *args) { return int2obj(readAcceleration(3)); }
OBJ primMBTiltZ(int argCount, OBJ *args) { return int2obj(readAcceleration(5)); }

// Dabatbot v3 Support

#if defined(DATABOT_V3)

typedef enum {
	OP_DCDC1 = 0,
	OP_LDO4,	// 1
	OP_LDO2,	// 2
	OP_LDO3,	// 3
	OP_DCDC2,	// 4
} PMU_OUTPUT;

#define PMU_ADDR 0x34

static int readPMUReg(int reg) {
	Wire1.beginTransmission(PMU_ADDR);
	Wire1.write(reg);
	int error = Wire1.endTransmission();
	if (error) return 0; // error; return 0
	Wire1.requestFrom(PMU_ADDR, 1);
	return Wire1.available() ? Wire1.read() : 0;
}

static int readPMU12BitReg(int reg) {
	Wire1.beginTransmission(PMU_ADDR);
	Wire1.write(reg);
	int error = Wire1.endTransmission();
	if (error) return 0; // error; return 0
	Wire1.requestFrom(PMU_ADDR, 2);
	int result = Wire1.read() << 4; // high 8 bits
	result += Wire1.read(); // low 4 bits
	return result;
}

static void writePMUReg(int reg, int value) {
	Wire1.beginTransmission(PMU_ADDR);
	Wire1.write(reg);
	Wire1.write(value);
	Wire1.endTransmission();
}

static int withinRange(int n, int low, int high) {
	if (n < low) n = low;
	if (n > high) n = high;
	return n;
}

static void pmuEnableOutput(int which, int enableFlag) {
	uint8_t buff = readPMUReg(0x12);
	buff = enableFlag ? (buff | (1 << which)) : (buff & ~(1 << which));
	writePMUReg(0x12, buff);
}

static void pmuSetVoltage(int which, int millivolts) {
	uint8_t buff = 0;
	switch (which) {
	case OP_DCDC1:
		millivolts = (withinRange(millivolts, 700, 3500) - 700) / 25;
		buff = readPMUReg(0x26);
		buff = (buff & 0B10000000) | (millivolts & 0B01111111);
		writePMUReg(0x26, buff);
		break;
	case OP_DCDC2:
		millivolts = (withinRange(millivolts, 700, 2275) - 700) / 25;
		buff = readPMUReg(0x23);
		buff = (buff & 0B11000000) | (millivolts & 0B00111111);
		writePMUReg(0x23, buff);
		break;
	case OP_LDO2:
		millivolts = (withinRange(millivolts, 1800, 3300) - 1800) / 100;
		buff = readPMUReg(0x28);
		buff = (buff & 0B00001111) | (millivolts << 4);
		writePMUReg(0x28, buff);
		break;
	case OP_LDO3:
		millivolts = (withinRange(millivolts, 1800, 3300) - 1800) / 100;
		buff = readPMUReg(0x28);
		buff = (buff & 0B11110000) | (millivolts);
		writePMUReg(0x28, buff);
		break;
	case OP_LDO4:
		millivolts = (withinRange(millivolts, 700, 3500) - 700) / 25;
		buff = readPMUReg(0x27);
		buff = (buff & 0B10000000) | (millivolts & 0B01111111);
		writePMUReg(0x27, buff);
		break;
	}
}

static int databotInitialized = false;

void databotV3Init() {
	if (databotInitialized) return;
	databotInitialized = true;

	Wire1.begin(48, 47);

	pmuEnableOutput(OP_LDO2, true);
	pmuEnableOutput(OP_LDO3, true);
	pmuEnableOutput(OP_LDO4, true);
	pmuEnableOutput(OP_DCDC1, true);
	pmuEnableOutput(OP_DCDC2, false);

	pmuSetVoltage(OP_DCDC1, 3300);
	pmuSetVoltage(OP_LDO2, 3300);
	pmuSetVoltage(OP_LDO3, 2800);
	pmuSetVoltage(OP_LDO4, 1800);
}

static int pmuShortPressed() {
	return (readPMUReg(0x46) & 2) ? true : false;
}

static void pmuPowerDown() {
	// set high bit of register 0x32 to turn off all PMU outputs
	writePMUReg(0x32, (readPMUReg(0x32) | 128));
}

void databotV3PowerdownCheck() {
	databotV3Init(); // ensure initialized
	if (pmuShortPressed()) pmuPowerDown();
}

static OBJ primBatteryMillivolts(int argCount, OBJ *args) {
	int voltage = (readPMU12BitReg(0x78) * 11) / 10;
	return int2obj(voltage);
}

#endif // end dabatbot v3 support

// Magnetometer

#ifdef ARDUINO_ARCH_ESP32
	#include "driver/adc.h"
#endif

// accelerometer addresses for ID testing:
#define BMX055 24
#define LSM303 25

// magnetometer addresses:
#define MAG_3110 14
#define MAG_BMX055 16
#define MAG_LIS3MDL 28
#define MAG_LSM303 30

int8_t magnetometerAddr = -1;
int8_t magnetometerDataReg = -1;
int8_t magnetometerBigEndian = true;

void readMagMicrobitV1CalliopeClue(uint8 *sixByteBuffer) {
	if (!wireStarted) startWire();

	if (magnetometerAddr < 0) { // detect and initialize magnetometer
		if (0xC4 == readI2CReg(MAG_3110, 0x07)) {
			magnetometerAddr = MAG_3110;
			magnetometerDataReg = 1;
			magnetometerBigEndian = true;
			writeI2CReg(MAG_3110, 16, 1); // 80 samples/sec
			writeI2CReg(MAG_3110, 17, 128); // enable automatic magnetic sensor resets
		} else if (0x33 == readI2CReg(LSM303, 0x0F)) {
			magnetometerAddr = MAG_LSM303; // different from accelerometer address
			magnetometerDataReg = 104;
			magnetometerBigEndian = false;
			writeI2CReg(MAG_LSM303, 0x60, 12); // 50 samples/sec
			writeI2CReg(MAG_LSM303, 0x61, 2); // offset cancellation
		} else if (0xFA == readI2CReg(BMX055, 0)) {
			magnetometerAddr = MAG_BMX055; // different from accelerometer address
			magnetometerDataReg = 0x42;
			magnetometerBigEndian = false;
			writeI2CReg(MAG_BMX055, 0x4B, 1); // power on
			delay(4); // give BMX055 time to start up
			writeI2CReg(MAG_BMX055, 0x4C, 56); // 30 samples/sec
			writeI2CReg(MAG_BMX055, 0x51, 15); // x/y repetitions
			writeI2CReg(MAG_BMX055, 0x52, 27); // z repetitions
		} else if (0x3D == readI2CReg(MAG_LIS3MDL, 0x0F)) {
			magnetometerAddr = MAG_LIS3MDL;
			magnetometerDataReg = 0x28;
			magnetometerBigEndian = false;
			writeI2CReg(MAG_LIS3MDL, 0x20, 0x02);	// low performance x & y; fast mode
			writeI2CReg(MAG_LIS3MDL, 0x22, 0);		// power on, continuous sampling
			writeI2CReg(MAG_LIS3MDL, 0x23, 0);		// low performance z
			writeI2CReg(MAG_LIS3MDL, 0x24, 0x40);	// block update mode
		}
	}
	if (magnetometerAddr < 0) return;

	Wire.beginTransmission(magnetometerAddr);
	Wire.write(magnetometerDataReg);
	Wire.endTransmission();

	Wire.requestFrom(magnetometerAddr, 6);
	for (int i = 0; i < 6; i++) {
		sixByteBuffer[i] = Wire.available() ? Wire.read() : 0;
	}
}

#if defined(ARDUINO_BBC_MICROBIT_V2) || defined(CALLIOPE_V3)

void readMagMicrobitV2(uint8 *sixByteBuffer) {
	if (!internalWireStarted) startInternalWire();

	if (magnetometerAddr < 0) { // detect and initialize magnetometer
		if (0x33 == readInternalI2CReg(LSM303, 0x0F)) {
			magnetometerAddr = MAG_LSM303; // different from accelerometer address
			magnetometerDataReg = 104;
			magnetometerBigEndian = false;
			writeInternalI2CReg(MAG_LSM303, 0x60, 12); // 50 samples/sec
			writeInternalI2CReg(MAG_LSM303, 0x61, 2); // offset cancellation
		}
	}
	if (magnetometerAddr < 0) return;

	Wire1.beginTransmission(magnetometerAddr);
	Wire1.write(magnetometerDataReg);
	Wire1.endTransmission();
	Wire1.requestFrom(magnetometerAddr, 6);
	for (int i = 0; i < 6; i++) {
		sixByteBuffer[i] = Wire1.available() ? Wire1.read() : 0;
	}
}

#endif

OBJ primMagneticField(int argCount, OBJ *args) {
	// Return the magnitude of the magnetic field vector, regardless of orientation.

	uint8 buf[6] = {0, 0, 0, 0, 0, 0};

	#if defined(DATABOT)
		return int2obj(databotMageneticField());
	#elif defined(ARDUINO_Labplus_mPython)
		return int2obj(mpyMagneticField());
	#elif defined(ARDUINO_BBC_MICROBIT) || defined(ARDUINO_CALLIOPE_MINI) || \
			defined(ARDUINO_NRF52840_CLUE) || defined(ARDUINO_SINOBIT)
		readMagMicrobitV1CalliopeClue(buf);
		taskSleep(-1); // let the VM handle messages once this task yields, not mid-primitive
	#elif defined(ARDUINO_BBC_MICROBIT_V2) || defined(CALLIOPE_V3)
		readMagMicrobitV2(buf);
		taskSleep(-1);
	#else
		return zeroObj;
	#endif

	// read signed 16-bit values
	int x, y, z;
	if (magnetometerBigEndian) {
		x = (int16_t) ((buf[0] << 8) | buf[1]);
		y = (int16_t) ((buf[2] << 8) | buf[3]);
		z = (int16_t) ((buf[4] << 8) | buf[5]);
	} else {
		x = (int16_t) ((buf[1] << 8) | buf[0]);
		y = (int16_t) ((buf[3] << 8) | buf[2]);
		z = (int16_t) ((buf[5] << 8) | buf[4]);
	}

	if (MAG_BMX055 == magnetometerAddr) {
		// remove unused low-order bits
		z >>= 1;
		x >>= 3;
		y >>= 3;
	}

	// return the sum of the field strengths
	int result = abs(x) + abs(y) + abs(z);
	return int2obj(result);
}

// Capacitive Touch Primitives for ESP32

#if defined(ARDUINO_ARCH_ESP32) && !defined(ESP32_C3)

#ifdef ARDUINO_CITILAB_ED1

extern int buttonReadings[6];

static OBJ primTouchRead(int argCount, OBJ *args) {
	int pin = obj2int(args[0]);
	switch (pin) {
		case 2: return int2obj(buttonReadings[0]);
		case 4: return int2obj(buttonReadings[1]);
		case 13: return int2obj(buttonReadings[2]);
		case 14: return int2obj(buttonReadings[3]);
		case 15: return int2obj(buttonReadings[4]);
		case 27: return int2obj(buttonReadings[5]);
		default: return int2obj(touchRead(pin));
	}
}

#else

static OBJ primTouchRead(int argCount, OBJ *args) {
	if (argCount < 1) return fail(notEnoughArguments);

	int gpioPin = mapDigitalPinNum(obj2int(args[0]));
	if (gpioPin < 0) return int2obj(999); // reserved or out-of-range pin number

	#if defined(ESP32_S2) || defined(ESP32_S3)
		if ((1 <= gpioPin) && (gpioPin <= 14)) {
			return int2obj(touchRead(gpioPin));
		}
	#elif defined(ESP32_ORIGINAL)
		uint8 esp32TouchPins[10] = {0, 2, 4, 12, 13, 14, 15, 27, 32, 33};
		for (int i = 0; i < sizeof(esp32TouchPins); i++) {
			if (gpioPin == esp32TouchPins[i]) {
				return int2obj(touchRead(gpioPin));
			}
		}
	#endif

	return int2obj(999); // gpioPin is not an ESP32 touch pin on this chip
}

#endif

#else // stubs for non-ESP32 boards

static OBJ primTouchRead(int argCount, OBJ *args) { return zeroObj; }

#endif // Capacitive Touch Primitives

// DHT Humidity/Temperature Sensor

static uint8_t dhtData[5];

#if !defined(ARDUINO_ARCH_RP2040)
	// this macro does nothing on non-RP2040 boards
	#define __not_in_flash_func(f) (f)
#endif

static int __not_in_flash_func(readDHTData)(int pin) {
	// Read DHT data into dhtData. Return true if successful, false if timeout.

	// read the start pulse
	setPinMode(pin, INPUT_PULLUP);
	int startT = micros();
	while (!digitalRead(pin)) { // wait for pin to go high
		if ((micros() - startT) > 500) return false; // failed; no start pulse
	}
	while (digitalRead(pin)) { // wait for pin to go low
		if ((micros() - startT) > 500) return false; // failed; no start pulse
	}

	for (int i = 0; i < 5; i++) {
		int byte = 0;
		for (int shift = 7; shift >= 0; shift--) {
			int pulseWidth = pulseIn(pin, HIGH, 1000);
			if (!pulseWidth) return false; // timeout
			if (pulseWidth > 40) byte |= (1 << shift);
		}
		dhtData[i] = byte;
	}
	setPinMode(pin, INPUT);
	return true;
}

static OBJ primReadDHT(int argCount, OBJ *args) {
	// Read DHT data into dhtData. Assume the 18 msec LOW start pulse has been sent.
	// Return a five-byte ByteArray if successful, false on failure (e.g. no or partial data).

	if (!isInt(args[0])) return fail(needsIntegerError);
	int pin = mapDigitalPinNum(obj2int(args[0]));
	if ((pin < 0) || (pin > pinCount())) return falseObj;
	if (!readDHTData(pin)) return falseObj;

	OBJ result = newObj(ListType, 6, zeroObj); // list size + five items, all zeros
	if (falseObj != result) {
		FIELD(result, 0) = int2obj(5); // list size
		for (int i = 0; i < 5; i++) {
			FIELD(result, i + 1) = int2obj(dhtData[i]);
		}
	}
	return result;
}

// Microphone Support

#if defined(ARDUINO_NRF52840_CIRCUITPLAY) || defined(ARDUINO_NRF52840_CLUE) || defined(ARDUINO_SEEED_XIAO_NRF52840_SENSE)

#define USE_DIGITAL_MICROPHONE 1

static NRF_PDM_Type *nrf_pdm = NRF_PDM;
static int mic_initialized = false;

static int16_t mic_sample;

static void initPDM() {
	if (mic_initialized) return;
	mic_initialized = true;

	#if defined(PIN_PDM_PWR)
		pinMode(PIN_PDM_PWR, OUTPUT);
		digitalWrite(PIN_PDM_PWR, HIGH);
	#endif

	pinMode(PIN_PDM_CLK, OUTPUT);
	digitalWrite(PIN_PDM_CLK, LOW);
	pinMode(PIN_PDM_DIN, INPUT);

	nrf_pdm->PSEL.CLK = g_ADigitalPinMap[PIN_PDM_CLK];
	nrf_pdm->PSEL.DIN = g_ADigitalPinMap[PIN_PDM_DIN];

	// Use the fastest possible sampling rate since we block waiting for the next sample
	// Sampling rate = 1.333 MHz / 64 = 20828 samples/sec (~48 usec/sample)
	nrf_pdm->PDMCLKCTRL = 0x0A800000; // (32 MHz / 24) = 1.333 MHz
	nrf_pdm->RATIO = PDM_RATIO_RATIO_Ratio64;

	nrf_pdm->GAINL = PDM_GAINL_GAINL_DefaultGain;
	nrf_pdm->GAINR = PDM_GAINR_GAINR_DefaultGain;
	nrf_pdm->MODE = PDM_MODE_OPERATION_Mono;

	nrf_pdm->SAMPLE.PTR = (uintptr_t) &mic_sample;
	nrf_pdm->SAMPLE.MAXCNT = 1;

	nrf_pdm->ENABLE = 1;
	nrf_pdm->TASKS_START = 1;
}

static int readDigitalMicrophone() {
	if (!mic_initialized) initPDM();
	nrf_pdm->EVENTS_END = 0;
	while (!nrf_pdm->EVENTS_END) /* wait for next sample */;
	return ((int) mic_sample) >> 3; // scale result
}

#elif defined(ARDUINO_SAMD_CIRCUITPLAYGROUND_EXPRESS)

#define USE_DIGITAL_MICROPHONE 1

// Note: Portions of the following code are from the pdm_analogout.cpp example
// adapted from the AdaFruit ZeroPDM library.

#include "Adafruit_ZeroPDM.h"

#define SAMPLERATE_HZ 22000
#define DECIMATION	64

static Adafruit_ZeroPDM pdm = Adafruit_ZeroPDM(34, 35);

// a windowed sinc filter for 44 khz, 64 samples
static uint16_t sincfilter[DECIMATION] = {0, 2, 9, 21, 39, 63, 94, 132, 179, 236, 302, 379, 467, 565, 674, 792, 920, 1055, 1196, 1341, 1487, 1633, 1776, 1913, 2042, 2159, 2263, 2352, 2422, 2474, 2506, 2516, 2506, 2474, 2422, 2352, 2263, 2159, 2042, 1913, 1776, 1633, 1487, 1341, 1196, 1055, 920, 792, 674, 565, 467, 379, 302, 236, 179, 132, 94, 63, 39, 21, 9, 2, 0, 0};

// a manual loop-unroller!
#define ADAPDM_REPEAT_LOOP_16(X) X X X X X X X X X X X X X X X X

static int mic_initialized = false;

static void initSAMDPDM() {
	pdm.begin();
	if (!pdm.configure(SAMPLERATE_HZ * DECIMATION / 16, true)) {
		outputString("Failed to configure SAMD PDM");
	}
	mic_initialized = true;
}

static int readDigitalMicrophone() {
	if (!mic_initialized) initSAMDPDM();

	uint16_t runningsum = 0;
	uint16_t *sinc_ptr = sincfilter;
	uint16_t sample;

	for (int i = 0; i < (DECIMATION / 16); i++) {
		sample = pdm.read() & 0xFFFF; // read a sample; use the low 16 bits

		ADAPDM_REPEAT_LOOP_16({ // manually unroll loop: for (int8_t b=0; b<16; b++)
			// start at the LSB which is the 'first' bit to come down the line, chronologically
			// (Note we had to set I2S_SERCTRL_BITREV to get this to work, but saves us time!)
			if (sample & 0x1) {
				runningsum += *sinc_ptr; // do the convolution
			}
			sinc_ptr++;
			sample >>= 1;
		})
	}

	int result = (((int) runningsum) >> 5) - 1027; // signed sample, scaled to 11-bits
	// limit to signed 10-bit value range
	if (result < -512) result = -512;
	if (result > 511) result = 511;
	return result;
}

#elif defined(DATABOT) || defined(DATABOT_V3) || \
	defined(ARDUINO_M5STACK_Core2) || defined(ARDUINO_XIAO_ESP32S3) || \
	defined(ARDUINO_M5Stick_C) || defined(ARDUINO_M5Stick_C2) || \
	defined(M5_CARDPUTER) || defined(FUTURE_LITE)

#define USE_DIGITAL_MICROPHONE 1

#include <driver/i2s.h>

// I2S port and pins

// This I2S_PORT is also used by the Arduino I2S library
// However, only I2S_NUM_0 supports I2S_MODE_PDM so we have to use it.

#define I2S_PORT I2S_NUM_0

#if defined(DATABOT)
	#define I2S_WS 19
	#define I2S_SD 18
	#define I2S_SCK 5
	#define I2S_MODE (I2S_MODE_MASTER | I2S_MODE_RX)
#elif defined(DATABOT_V3)
	#define I2S_SD 4
	#define I2S_SCK 2
	#define I2S_MODE (I2S_MODE_MASTER | I2S_MODE_RX | I2S_MODE_PDM)
#elif defined(ARDUINO_M5STACK_Core2)
	#define I2S_WS 0
	#define I2S_SD 34
	#define I2S_SCK 12
	#define I2S_MODE (I2S_MODE_MASTER | I2S_MODE_RX | I2S_MODE_PDM)
#elif defined(ARDUINO_XIAO_ESP32S3)
	#define I2S_WS 42
	#define I2S_SD 41
	#define I2S_SCK -1
	#define I2S_MODE (I2S_MODE_MASTER | I2S_MODE_RX | I2S_MODE_PDM)
#elif defined(ARDUINO_M5Stick_C) || defined(ARDUINO_M5Stick_C2)
	#define I2S_WS 0
	#define I2S_SD 34
	#define I2S_SCK -1
	#define I2S_MODE (I2S_MODE_MASTER | I2S_MODE_RX | I2S_MODE_PDM)
#elif defined(M5_CARDPUTER)
	#define I2S_WS 43
	#define I2S_SD 46
	#define I2S_SCK -1
	#define I2S_MODE (I2S_MODE_MASTER | I2S_MODE_RX | I2S_MODE_PDM)
#elif defined(FUTURE_LITE)
	#define I2S_WS 39
	#define I2S_SD 41
	#define I2S_SCK -1
	#define I2S_MODE (I2S_MODE_MASTER | I2S_MODE_RX | I2S_MODE_PDM)
#endif

// Microphone input buffer (minimum sample count is 8)
// Use smallest possible buffer to minimize latency
#define MIC_BUF_LEN 8
static int16_t micBuffer[MIC_BUF_LEN];
static int micNextSample = MIC_BUF_LEN;

static int microphoneInitialized = false;

void initI2SMicrophone() {
	if (microphoneInitialized) return;

	// configure I2S driver
	const i2s_config_t i2s_config = {
		.mode = i2s_mode_t(I2S_MODE),
		.sample_rate = 22050,
		.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT,
		.channel_format = I2S_CHANNEL_FMT_ONLY_RIGHT,
		.communication_format = I2S_COMM_FORMAT_STAND_I2S,
		.intr_alloc_flags = 0,
		.dma_buf_count = 2, // 2 is the minumum
		.dma_buf_len = MIC_BUF_LEN, // 8 is the minimum
		.use_apll = false
	};
	i2s_driver_install(I2S_PORT, &i2s_config, 0, NULL);

	// configure microphone pins
	#if defined(DATABOT_V3)
		i2s_pin_config_t pin_config = {
			.bck_io_num = -1,
			.ws_io_num = I2S_SCK,
			.data_out_num = -1,
			.data_in_num = I2S_SD
		};
	#elif defined(ARDUINO_M5Stick_C) || defined(ARDUINO_M5Stick_C2) || \
		defined(M5_CARDPUTER) || defined(FUTURE_LITE)
		const i2s_pin_config_t pin_config = {
			.bck_io_num = I2S_PIN_NO_CHANGE,
			.ws_io_num = I2S_WS,
			.data_out_num = I2S_PIN_NO_CHANGE,
			.data_in_num = I2S_SD
		};
	#else
		const i2s_pin_config_t pin_config = {
			.bck_io_num = I2S_SCK,
			.ws_io_num = I2S_WS,
			.data_out_num = -1,
			.data_in_num = I2S_SD
		};
	#endif
	i2s_set_pin(I2S_PORT, &pin_config);

	// start I2S driver
	i2s_start(I2S_PORT);
	microphoneInitialized = true;
}

static int readDigitalMicrophone() {
	if (!microphoneInitialized) initI2SMicrophone();
	if (micNextSample >= MIC_BUF_LEN) {
		// read another buffer of samples
		size_t bytesIn = 0;
		i2s_read(I2S_PORT, &micBuffer, sizeof(micBuffer), &bytesIn, 1);
		micNextSample = 0;
	}
	return micBuffer[micNextSample++];
}

#elif defined(NEZHA_ESP32)

#define USE_DIGITAL_MICROPHONE 1

int mostRecentMicSample = 0;

static int readDigitalMicrophone() {
	int16_t sample;
	// read the most recent sound sample
	while (true) {
		int sampleCount = nezhaMB_ReadMicrophone(&sample, 1);
		if (sampleCount) {
			mostRecentMicSample = sample;
		} else {
			break;
		}
	}
	// scale down the range by a few bits but retain good sensitivity
	int result = mostRecentMicSample >> 3;
	// limit result to signed 10-bit value range to match 10-bit analog microphone
	if (result < -512) result = -512;
	if (result > 511) result = 511;
	return result;
}

#elif defined(ARDUINO_BBC_MICROBIT_V2) || defined(CALLIOPE_V3)

int readAnalogMicrophone() {
	const int micPin = SAADC_CH_PSELP_PSELP_AnalogInput3;
	const int gain = SAADC_CH_CONFIG_GAIN_Gain4;
	volatile int16_t value = 0;

	NRF_SAADC->RESOLUTION = SAADC_RESOLUTION_VAL_10bit;
	NRF_SAADC->ENABLE = 1;

	for (int i = 0; i < 8; i++) {
		NRF_SAADC->CH[i].PSELN = SAADC_CH_PSELP_PSELP_NC;
		NRF_SAADC->CH[i].PSELP = SAADC_CH_PSELP_PSELP_NC;
	}
	NRF_SAADC->CH[0].CONFIG = ((SAADC_CH_CONFIG_RESP_Bypass		<< SAADC_CH_CONFIG_RESP_Pos)	& SAADC_CH_CONFIG_RESP_Msk)
							| ((SAADC_CH_CONFIG_RESP_Bypass		<< SAADC_CH_CONFIG_RESN_Pos)	& SAADC_CH_CONFIG_RESN_Msk)
							| ((gain							<< SAADC_CH_CONFIG_GAIN_Pos)	& SAADC_CH_CONFIG_GAIN_Msk)
							| ((SAADC_CH_CONFIG_REFSEL_Internal << SAADC_CH_CONFIG_REFSEL_Pos)	& SAADC_CH_CONFIG_REFSEL_Msk)
							| ((SAADC_CH_CONFIG_TACQ_3us		<< SAADC_CH_CONFIG_TACQ_Pos)	& SAADC_CH_CONFIG_TACQ_Msk)
							| ((SAADC_CH_CONFIG_MODE_SE			<< SAADC_CH_CONFIG_MODE_Pos)	& SAADC_CH_CONFIG_MODE_Msk);

	NRF_SAADC->CH[0].PSELN = micPin;
	NRF_SAADC->CH[0].PSELP = micPin;

	NRF_SAADC->RESULT.PTR = (uint32_t) &value;
	NRF_SAADC->RESULT.MAXCNT = 1; // read a single sample

	NRF_SAADC->TASKS_START = 1;
	while (!NRF_SAADC->EVENTS_STARTED);
	NRF_SAADC->EVENTS_STARTED = 0;

	NRF_SAADC->TASKS_SAMPLE = 1;
	while (!NRF_SAADC->EVENTS_END);
	NRF_SAADC->EVENTS_END = 0;

	NRF_SAADC->TASKS_STOP = 1;
	while (!NRF_SAADC->EVENTS_STOPPED);
	NRF_SAADC->EVENTS_STOPPED = 0;

	NRF_SAADC->ENABLE = 0;

	#if defined(ARDUINO_BBC_MICROBIT_V2)
		#define ZERO_OFFSET 556
	#elif defined(CALLIOPE_V3)
		#define ZERO_OFFSET 548
	#endif
	int result = value;
	result = (result <= 0) ? 0 : result - ZERO_OFFSET; // if microphone is on, adjust so silence is zero
	return result << 1; // double result to give a range similar to other boards
}

#elif defined(ARDUINO_CALLIOPE_MINI)

int readAnalogMicrophone() {
	const int adcReference = ADC_CONFIG_REFSEL_SupplyOneThirdPrescaling;
	const int adcPrescaling = ADC_CONFIG_INPSEL_AnalogInputOneThirdPrescaling;
	const int adcResolution = ADC_CONFIG_RES_10bit;
	const int adcPin = ADC_CONFIG_PSEL_AnalogInput4;

	NRF_ADC->ENABLE = 1;

	NRF_ADC->CONFIG =
		(adcPin << ADC_CONFIG_PSEL_Pos) |
		(adcReference << ADC_CONFIG_REFSEL_Pos) |
		(adcPrescaling << ADC_CONFIG_INPSEL_Pos) |
		(adcResolution << ADC_CONFIG_RES_Pos);

	NRF_ADC->TASKS_START = 1;
	while(!NRF_ADC->EVENTS_END);
	NRF_ADC->EVENTS_END = 0;

	int value = NRF_ADC->RESULT;

	NRF_ADC->TASKS_STOP = 1;
	NRF_ADC->ENABLE = 0;

	return value -= 517; // adjust so silence is zero
}

#else

int readAnalogMicrophone() {
	// If there's no built-in microphone, read the first analog pin on ED1, else return 0.

	#if defined(ARDUINO_CITILAB_ED1)
		int pin = 36; // Pin A0 on ED1
		return (analogRead(pin) >> 2);
	#elif defined(ARDUINO_Labplus_mPython)
		int pin = 36; // onboard microphone (labeled P10 on the edge connector)
		return (analogRead(pin) >> 2);
	#elif defined(ARDUINO_Mbits) || defined(STEAMaker)
		int pin = 35;
		return (analogRead(pin) >> 2);
	#endif
	return 0;
}

#endif // Microphone Support

static OBJ primMicrophone(int argCount, OBJ *args) {
	// Read a sound sample from the microphone. Return 0 if board has no built-in microphone.

	int result = 0;

	#if defined(USE_DIGITAL_MICROPHONE)
		result = readDigitalMicrophone();
	#else
		result = readAnalogMicrophone();
	#endif

	return int2obj(result);
}

// Signal Capture

#define MAX_PULSE_TIMES 128
int16_t pulseTimes[MAX_PULSE_TIMES];

int pulsePin = -1;
int pulseIndex = 0;
uint32 lastEdgeTime = 0;

#ifdef ESP8266
	#define IS_INTERRUPT IRAM_ATTR
#else
	#define IS_INTERRUPT
#endif

IS_INTERRUPT void pinChangeInterrupt() {
	if (pulseIndex < MAX_PULSE_TIMES) {
		uint32 now = microsecs();
		int usecs = now - lastEdgeTime;
		if (digitalRead(pulsePin) == HIGH) usecs = -usecs; // this is the end of a low pulse
		pulseTimes[pulseIndex++] = usecs;
		lastEdgeTime = now;
	}
}

OBJ captureStartPrim(int argCount, OBJ *args) {
	if (pulsePin >= 0) detachInterrupt(pulsePin); // stop pin change interrupts, if any
	pulsePin = -1;

	int pin = mapDigitalPinNum(obj2int(args[0]));
	if (pin < 0) return falseObj; // invalid pin number

	pulsePin = pin;
	setPinMode(pulsePin, INPUT);
	attachInterrupt(pulsePin, pinChangeInterrupt, CHANGE);
	pulseIndex = 0;
	lastEdgeTime = microsecs();
	return trueObj;
}

OBJ primCaptureCount(int argCount, OBJ *args) {
	return int2obj(pulseIndex);
}

OBJ primCaptureEnd(int argCount, OBJ *args) {
	if (pulsePin >= 0) detachInterrupt(pulsePin); // stop pin change interrupts, if any
	setPinMode(pulsePin, INPUT);
	pulsePin = -1;

	int count = pulseIndex;
	pulseIndex = 0; // clear capture

	OBJ result = newObj(ListType, count + 1, falseObj);
	if (!result) return falseObj; // allocation failed

	FIELD(result, 0) = int2obj(count);
	for (int i = 0; i < count; i++) {
		FIELD(result, i + 1) = int2obj(pulseTimes[i]);
	}
	return result;
}

static PrimEntry entries[] = {
	{"acceleration", primAcceleration},
	{"temperature", primMBTemp},
	{"tiltX", primMBTiltX},
	{"tiltY", primMBTiltY},
	{"tiltZ", primMBTiltZ},
	{"setAccelerometerRange", primSetAccelerometerRange},
	{"magneticField", primMagneticField},
	{"touchRead", primTouchRead},
	{"i2cExists", primI2cExists},
	{"i2cRead", primI2cRead},
	{"i2cWrite", primI2cWrite},
	{"i2cSetClockSpeed", primI2cSetClockSpeed},
	{"i2cSetPins", primI2cSetPins},
	{"internalI2cGet", primInternalI2cGet},
	{"internalI2cSet", primInternalI2cSet},
	{"spiExchange", primSPIExchange},
	{"spiSetup", primSPISetup},
	{"readDHT", primReadDHT},
	{"microphone", primMicrophone},

	#if defined(COCOROBO)
	{"Humidity", primHumidity},
	#endif

	#if defined(BM8563_RTC)
	{"setDate", primRTCSetDate},
	{"setTime", primRTCSetTime},
	{"readDate", primRTCReadDate},
	{"readTime", primRTCReadTime},
	#endif

	{"captureStart", captureStartPrim},
	{"captureCount", primCaptureCount},
	{"captureEnd", primCaptureEnd},

	#if defined(COCUBE) // implemented in cocubePrims.cpp
	{"position_x", primCoCubePositionX},
	{"position_y", primCoCubePositionY},
	{"position_yaw", primCoCubePositionYaw},
	{"cube_index", primCoCubeIndex},
	{"cube_status", primCoCubeStatus},
	{"speed_left", primCoCubeSpeedLeft},
	{"speed_right", primCoCubeSpeedRight},
	#endif

	#if defined(DATABOT_V3)
	{"batteryMillivolts", primBatteryMillivolts},
	#endif

	#if defined(M5Stick_S3)
	{"gyro", primGyro},
	#endif
};

void addSensorPrims() {
	addPrimitiveSet(SensorPrims, "sensors", sizeof(entries) / sizeof(PrimEntry), entries);
}
