/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Copyright 2026 John Maloney, Bernat Romagosa, and Jens Mönig

// boardDefs.h - Board settings, one entry per board
//
// Each entry is macros only, so any VM file can include this, C files included.
// It is reached through boardHooks.h. The pin tables are initialisers, used by the
// BOARD_DEFS_ENTRY branch at the top of the pin chain in ioPrims.cpp.

#ifndef BOARD_DEFS_H
#define BOARD_DEFS_H

#if defined(WUKONG_ESP32)
	// Wukong ESP32-S3, without PSRAM, TFT, I2S audio, or onboard UART.
	// J1..J4: 4/5, 6/7, 15/16, 17/18; external I2C: SDA41/SCL40.
	// Reserved onboard ADC: microphone 1, buttons 2, battery 8.
	// Reserved motor pins: 14/21, 48/47, 10/11, 13/12.
	// Internal I2C: SDA39/SCL38; USB CDC: D-19/D+20.
	// RGB: 0; buzzer: 3; battery LEDs: 46/45/35/36; servos: 37/42/44/43.
	#define BOARD_DEFS_ENTRY 1
	#define BOARD_TYPE "Wukong for ESP32"
	#define BOARD_BLE_NAME "Wukong ESP32"
	// Add HAS_BOARD_HOOKS when Elecfreaks' library is in lib_deps. The library supplies the hooks;
	// until then the board runs with the default (empty) hooks from boardHooks.c.
	#define DIGITAL_PINS 49
	#define ANALOG_PINS 20
	#define TOTAL_PINS 49
	#define PIN_LED -1
	#define DEFAULT_TONE_PIN 3
	#define DEFAULT_NEOPIXEL_PIN 0
	#define PIN_WIRE_SDA 41
	#define PIN_WIRE_SCL 40
	// Buttons A and B share pin 2 through a resistor divider. The pin's level in millivolts
	// with neither, A, B, or both pressed (Elecfreaks' design values for board V1.0.1):
	#define ANALOG_BUTTONS_PIN 2
	#define ANALOG_BUTTONS_MV_NONE 3300
	#define ANALOG_BUTTONS_MV_A 1650
	#define ANALOG_BUTTONS_MV_B 1055
	#define ANALOG_BUTTONS_MV_AB 799
	#define NO_BLE_ID_DISPLAY 1
	#define ANALOG_PIN_TABLE {}
	#define RESERVED_PIN_TABLE { \
		0, 1, 1, 0, 0, 0, 0, 0, 1, 1, \
		1, 1, 1, 1, 1, 0, 0, 0, 0, 1, \
		1, 1, 1, 1, 1, 1, 1, 1, 1, 1, \
		1, 1, 1, 1, 1, 0, 0, 0, 1, 1, \
		1, 1, 0, 0, 0, 0, 0, 1, 1 \
	}
#endif

#endif // BOARD_DEFS_H
