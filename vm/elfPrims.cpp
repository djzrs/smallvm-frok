/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Copyright 2026 John Maloney, Bernat Romagosa, and Jens Mönig

// elfPrims.cpp - Primitives to support the Elecfreaks Nezha ESP32 and Wukong ESP32 boards.
// John Maloney, September 2026

#include <Arduino.h>
#include <stdio.h>
#include <stdlib.h>

#include "mem.h"
#include "interp.h"

#if defined(NEZHA_ESP32)
	#include <NezhaMicroBlocks.h> // nezha_microblocks library (lib_deps)
#endif

// How the Elecfreaks library connects to MicroBlocks
//
// Board support for the Nezha ESP32 and Wukong ESP32 external libraries, similar to the
// arrangement for the CoCubeSensor (see vm/cocubePrims.cpp). This file is the only place
// MicroBlocks calls the libraries directly.
//
// The libraries implement and register their own primitives when boardAddPrims() is called.
//
// Code running in library tasks (i.e. not running on the VM's thread) should interact with
// the VM by queuing requests with calls to the vmCallOnVMThread() function in boardHooks.c.

// Elecfreaks Primitives

// These two primitive sets are registered empty, then replaced by the library's tables in boardAddPrims().

static PrimEntry noPrimEntries[] = { };

void addElecfreaksPrims() {
	addPrimitiveSet(EFPrims, "elfreaks", 0, noPrimEntries);
}

void addElecfreaksSensorPrims() {
	addPrimitiveSet(EFDevSensorPrims, "elfreaks_dev_sensor", 0, noPrimEntries);
}

#if defined(NEZHA_ESP32)

// Nezha ESP32 board hooks (see boardHooks.h). All run on the VM thread.

void nezhaTFTClose();
void nezhaTFTInit();

void boardInit() {
	nezhaTFTClose();
	nezhaMB_BoardInit(); // start the board before the VM initializes
	tftInit(); // the display canvas exists only once the board has started
}

void boardAddPrims() {
	nezhaMB_RegisterPrims(); // the library's elfreaks and elfreaks_dev_sensor sets
}

void boardPoll() {
	nezhaMB_UserProgramsPoll(); // the library's saved program operations run on this thread
}

void boardStopAll() {
	nezhaMB_StopAll(); // stop the robot and all motors
}

int boardStartAtBoot() {
	// The library's Program page decides what runs: it starts the default saved program, or
	// shows the program list when there isn't one. Starting the code store here would pre-empt it.
	return false;
}

#endif
