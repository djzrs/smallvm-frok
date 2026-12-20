/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include <Arduino.h>
#include <Wire.h>

#include "interp.h"

// Grapebit uses a DA213 accelerometer at I2C address 0x27.
#define DA213_ADDR 39

extern int accelStarted;

static void startDA213() {
	writeI2CReg(DA213_ADDR, 0x7F, 0x83);
	writeI2CReg(DA213_ADDR, 0x7F, 0x69);
	writeI2CReg(DA213_ADDR, 0x7F, 0xBD);
	writeI2CReg(DA213_ADDR, 0x8E, 0x00);
	accelStarted = true;
}

int readAcceleration(int registerID) {
	if (!accelStarted) startDA213();

	Wire.beginTransmission(DA213_ADDR);
	Wire.write(0x02);
	if (Wire.endTransmission(false) != 0) return 0;
	Wire.requestFrom(DA213_ADDR, 6);
	uint8_t data[6] = {0};
	for (int i = 0; i < 6; i++) {
		if (!Wire.available()) break;
		data[i] = Wire.read();
	}

	int16_t x = (int16_t)((data[1] << 8) | data[0]);
	int16_t y = (int16_t)((data[3] << 8) | data[2]);
	int16_t z = (int16_t)((data[5] << 8) | data[4]);
	if (registerID == 1) return x / 16;
	if (registerID == 3) return -y / 16;
	if (registerID == 5) return z / 16;
	return 0;
}

void setAccelRange(int range) {
	(void) range; // DA213 range is fixed by the board setup.
}

int readTemperature() {
	return 0;
}
