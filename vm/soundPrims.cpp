/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Copyright 2026 John Maloney, Bernat Romagosa, and Jens Mönig

// soundPrims.c - Sound and signal processing primitives: FFT, pitch detection, and tone levels
// Sam McHardy, October 2026
// Josep Ferràndiz, October 2026 (add I2S output to the built-in DAC and to PWM on ESP32)
//
// Samples are a list of integers (-32768..32767) or a ByteArray of signed 16-bit
// little-endian values. All arithmetic is integer, so results are the same on every board.
// Amplitudes are in sample units: a sine of amplitude A reads A in the fft bin it is
// centred in, and in goertzel at its own frequency.

#include <Arduino.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mem.h"
#include "interp.h"

#define I2S_BUFFER_SIZE 512 // in samples; min = 8; max = 1023 (ESP32 DMA descriptor limit)

static int i2sSampleRate = 0;

// Audio streaming support (I2S input/output and GPIO output)
#if defined(ESP32)

#define HAS_I2S 1

#if defined(NEZHA_ESP32)

#include <NezhaMicroBlocks.h> // nezha_microblocks library (lib_deps)

static int i2sRunning = true; // always running on Nezha
static int i2sInputPin = -1;
static int i2sOutputPin = -1;
static int i2sBitClockPin = -1;
static int i2sWordClockPin = -1;

static void stopI2S() {} // noop on Nezha

static void startI2S(
	int sampleRate, int isPDM, int bitClockPin, int wordClockPin,
	int inputPin, int outputPin) {} // noop on Nezha

static int i2sReadBytes(uint8_t *buffer, int maxBytes) {
	// Read I2S input data into the given buffer and return the number of bytes read.

	// Note: It might be more efficient to read multiple samples with each call of
	// nezhaMB_ReadMicrophone(). This initial imlementation reads one sample at a time.

	int maxSamples = maxBytes / 4;
	if (maxSamples > 128) maxSamples = 128; // intermittent glitches when reading > 128 samples
	int samplesRead = 0;
	int16_t *out = (int16_t *) buffer;
	while (samplesRead < maxSamples) {
		int16_t sample;
		if (nezhaMB_ReadMicrophone(&sample, 1)) {
			// read a 16-bit mono sample and write a stereo sample to result buffer (4 bytes)
			*out++ = sample;
			*out++ = sample;
			samplesRead++;
		} else {
			break;
		}
	}
	return 4 * samplesRead;
}

static int i2sWriteBytes(const uint8_t *buffer, int byteCount) {
	// Write the given buffer to the I2S output device and return the number of bytes written.

	return nezhaMB_WriteSpeaker((uint8_t *) buffer, byteCount);
}

#else // non-Nezha ESP32

#define HAS_SECONDARY_I2S (defined(ESP32_ORIGINAL) || defined(ESP32_S3))
#define HAS_DAC (defined(ESP32_ORIGINAL) || defined(ESP32_S2))

#include <driver/i2s.h>
#if HAS_DAC
	#include <driver/dac_common.h>
	#include <hal/dac_types.h>
#endif

// NOTE: I2S_NUM_0 is used by the microphone primitive in sensorPrims.cpp.
// However, only I2S_NUM_0 supports I2S_MODE_PDM so we have to use it for input here.
// TODO: Make the microphone code use this I2S code to avoid an I2S device conflict.

static int i2sRunning = false;
static int secondaryI2SRunning = false;

static int i2sInputPin = -1;
static int i2sOutputPin = -1;
static int i2sBitClockPin = -1;
static int i2sWordClockPin = -1;

static void stopI2S() {
	if (i2sRunning) {
		i2s_stop(I2S_NUM_0);
		i2s_driver_uninstall(I2S_NUM_0);
		i2sRunning = false;
	}
	#if HAS_SECONDARY_I2S
		if (secondaryI2SRunning) {
			i2s_stop(I2S_NUM_1);
			i2s_driver_uninstall(I2S_NUM_1);
			secondaryI2SRunning = false;
		}
	#endif
	i2sSampleRate = 0;
	i2sInputPin = -1;
	i2sOutputPin = -1;
	i2sBitClockPin = -1;
	i2sWordClockPin = -1;
}

#if HAS_SECONDARY_I2S

	static void startSecondaryI2SForOutput(
		int sampleRate, int bitClockPin, int wordClockPin,int outputPin) {
		// Start secondary I2S device for output only on ESP32 or ESP32-S3.

		int mode = I2S_MODE_MASTER | I2S_MODE_TX;

		// configure I2S driver
		const i2s_config_t i2s_config = {
			.mode = i2s_mode_t(mode),
			.sample_rate = (uint32_t) sampleRate,
			.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT,
			.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT, // I2S device always captures stereo
			.communication_format = I2S_COMM_FORMAT_STAND_I2S,
			.intr_alloc_flags = 0,
			.dma_buf_count = 3, // minimum is 3
			.dma_buf_len = I2S_BUFFER_SIZE,
			.use_apll = false,
			.tx_desc_auto_clear = true,
		};
		i2s_driver_install(I2S_NUM_1, &i2s_config, 0, NULL);
		i2s_pin_config_t pin_config = {
			.bck_io_num = bitClockPin,
			.ws_io_num = wordClockPin,
			.data_out_num = outputPin
		};
		i2s_set_pin(I2S_NUM_1, &pin_config);

		// start secondary I2S driver
		i2s_start(I2S_NUM_1);
		secondaryI2SRunning = true;
	}

#endif // HAS_SECONDARY_I2S

static void startI2S(
	int sampleRate, int isPDM, int bitClockPin, int wordClockPin,
	int inputPin, int outputPin) {

	if (sampleRate < 10000) sampleRate = 10000; // minimum sample rates on ESP32 is 10000!

	int useSecondaryI2S = false;
	int secondaryOutputPin = -1;
	int secondaryBitClockPin = -1;
	int secondaryWordClockPin = -1;

/*
Always stop i2s and restart, possibly in full duplex mode or using secondary I2S
Cases:
	neither input nor output was open yet (i2sRunning == false)
	reopening the current direction (other direction pin == -1)
	opening the other direction with the same clock pins; use full duplex
	opening the other direction with different clock pins; use secondary I2S if available or fail
*/

	if (i2sRunning) {
		// I2S is already running. Figure out if we are starting simultaneous input
		// and output and, if so, how support that -- if that is even possible --
		// with the available I2S devices.

		if (((inputPin < 0) && (i2sInputPin < 0)) ||
			((outputPin < 0) && (i2sOutputPin < 0))) {
				// single direction; just restart on I2S_NUM_0 below
		} else if ((bitClockPin == i2sBitClockPin) && (wordClockPin == i2sWordClockPin)) {
			// full duplex case: same clock pins so use I2S_NUM_0 for both input and output
			// retain the input/output pin for the existing direction unless overriden
			if ((inputPin < 0) && (i2sInputPin >= 0)) inputPin = i2sInputPin;
			if ((outputPin < 0) && (i2sOutputPin >= 0)) outputPin = i2sOutputPin;
		} else {
			// different bit clock or word clock pins and both input and output needed
			// requires a secondary I2S (available only ESP32 or ESP32-S3)
			#if HAS_SECONDARY_I2S
				useSecondaryI2S = true;
			#else
				// This chip does not have a secondary I2S device. Do nothing.
				outputString("Bit clock and word clock pins must be the same for simultaeous I2S input and output.");
				return;
			#endif

			// retain the input/output pin for the existing direction unless overriden
			if ((i2sOutputPin >= 0) && (outputPin < 0)) {
				// adding input; use existing clock pins for secondary I2S output
				secondaryOutputPin = i2sOutputPin;
				secondaryBitClockPin = i2sBitClockPin;
				secondaryWordClockPin = i2sWordClockPin;
			}
			if ((i2sInputPin >= 0) && (inputPin < 0)) {
				// adding output; use new clock pins for secondary I2S output
				// and current clock pins for primary I2S
				secondaryOutputPin = outputPin;
				secondaryBitClockPin = bitClockPin;
				secondaryWordClockPin = wordClockPin;
				inputPin = i2sInputPin; // keep existing input pin
				outputPin = -1; // no output on primary I2S
				bitClockPin = i2sBitClockPin;
				wordClockPin = i2sWordClockPin;
			}
		}
	}

	if (i2sRunning) stopI2S(); // if running, stop the I2S driver

	int mode = I2S_MODE_MASTER;
	if (inputPin >= 0) mode |= I2S_MODE_RX;
	if (outputPin >= 0) mode |= I2S_MODE_TX;
	if (isPDM) mode |= I2S_MODE_PDM;

	// configure I2S driver
	const i2s_config_t i2s_config = {
		.mode = i2s_mode_t(mode),
		.sample_rate = (uint32_t) sampleRate,
		.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT,
		.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT, // I2S device always captures stereo
		.communication_format = I2S_COMM_FORMAT_STAND_I2S,
		.intr_alloc_flags = 0,
		.dma_buf_count = 3, // minimum is 3
		.dma_buf_len = I2S_BUFFER_SIZE,
		.use_apll = false,
		.tx_desc_auto_clear = true,
	};
	i2s_driver_install(I2S_NUM_0, &i2s_config, 0, NULL);
	i2s_pin_config_t pin_config = {
		.bck_io_num = bitClockPin,
		.ws_io_num = wordClockPin,
		.data_out_num = useSecondaryI2S ? -1 : outputPin,
		.data_in_num = inputPin
	};
	i2s_set_pin(I2S_NUM_0, &pin_config);

	// start I2S driver
	i2s_start(I2S_NUM_0);

	#if HAS_SECONDARY_I2S
		if (useSecondaryI2S) {
			startSecondaryI2SForOutput(sampleRate, secondaryBitClockPin, secondaryWordClockPin, secondaryOutputPin);
		}
	#endif

	i2sSampleRate = sampleRate;

	i2sInputPin = inputPin;
	i2sOutputPin = outputPin;
	i2sBitClockPin = bitClockPin;
	i2sWordClockPin = wordClockPin;

	i2sRunning = true;
}

static int i2sReadBytes(uint8_t *buffer, int maxBytes) {
	// Read I2S input data into the given buffer and return the number of bytes read.

	if (!i2sRunning) return 0;
	size_t bytesRead = 0;
	esp_err_t err = i2s_read(I2S_NUM_0, buffer, maxBytes, &bytesRead, 0);
	return (int) bytesRead;
}

static int i2sWriteBytes(const uint8_t *buffer, int byteCount) {
	// Write the given buffer to the I2S output device and return the number of bytes written.

	if (!i2sRunning) return 0;
	size_t bytesWritten = 0;

	#if HAS_SECONDARY_I2S
		if (secondaryI2SRunning) {
			i2s_write(I2S_NUM_1, buffer, byteCount, &bytesWritten, 0);
			return bytesWritten;
		}
	#endif

	esp_err_t err = i2s_write(I2S_NUM_0, buffer, byteCount, &bytesWritten, 0);
	return bytesWritten;
}

#endif // Non-Nezha ESP32 I2S support

// ---------------------------------------------------------------------------------------
// GPIO audio output (DAC or PWM)
//
// A hardware timer interrupt at the sampling rate outputs 16-bit samples to a GPIO pin.
// If the pin is a DAC pin, it uses the hardware DAC. Otherwise, it uses fast PWM (78125 Hz)
// to simulate a DAC. The speaker or a simple low-pass filter turns the PWM signal into audio.
// ---------------------------------------------------------------------------------------

#define AUDIO_BUF_SIZE 1024 // samples; must be a power of 2
#define AUDIO_BUF_MASK (AUDIO_BUF_SIZE - 1)
#define AUDIO_BITS 10 // ESP32 PWM has 10-bit resolution
#define AUDIO_MID (1 << (AUDIO_BITS - 1)) // mid-scale PWM value (silence): 512 at 10 bits
#define AUDIO_MAX_RATE 24000 // higher sample rates are reduced by dropping frames

#if defined(ESP32_C3) || defined(ESP32_C6)
	#define AUDIO_TIMER 1 // these chips have only two hardware timers
#else
	#define AUDIO_TIMER 2 // the DAC code in ioPrims.cpp uses timer 1
#endif

static hw_timer_t *pwmTimer = NULL;
static portMUX_TYPE pwmMux = portMUX_INITIALIZER_UNLOCKED;

static uint16_t pwmBuf[AUDIO_BUF_SIZE];
static volatile int pwmReadPtr = 0;
static volatile int pwmWritePtr = 0;
static volatile uint16_t lastPlayedSample = AUDIO_MID; // last sample sent to the PWM channel

static int pwmRunning = false;
static int pwmPin = -1;
static int pwmDACChannel = -1;
static int pwmLEDCChannel = -1;

static int pwmDecimate = 1; // keep every Nth frame (for sample rates above AUDIO_MAX_RATE)
static int pwmSkip = 0; // frames still to drop before the next one is kept

static void stopI2S(); // forward reference

static void IRAM_ATTR onPWMAudioTimer() {
	uint16_t sample = lastPlayedSample; // if the buffer is empty, hold the last value

	portENTER_CRITICAL_ISR(&pwmMux);
	if (pwmReadPtr != pwmWritePtr) {
		sample = pwmBuf[pwmReadPtr];
		pwmReadPtr = (pwmReadPtr + 1) & AUDIO_BUF_MASK;
		lastPlayedSample = sample;
	}
	portEXIT_CRITICAL_ISR(&pwmMux);

	#if HAS_DAC
		// write to the DAC if there is one on the output pin
		if (pwmDACChannel >= 0) {
			dac_output_voltage((dac_channel_t) pwmDACChannel, (uint8_t) (sample >> (AUDIO_BITS - 8)));
			return;
		}
	#endif

	// use PWM if chip has no DAC support or the output pin is not a DAC pin
	if (pwmLEDCChannel >= 0) ledcWrite(pwmLEDCChannel, sample >> 1);
}

static inline int pwmQueueFree() {
	return (pwmReadPtr - pwmWritePtr - 1) & AUDIO_BUF_MASK;
}

static void pwmPush(int16_t sample) {
	// Add convert the 16-bit signed sample to an unsigned 10-bit sample (0 to 1023)
	// and add it to the ring buffer. The caller must ensure that there is room.

	sample = AUDIO_MID + (sample >> 6); // convert 16-bit signed to 10-bit unsigned

	portENTER_CRITICAL(&pwmMux);
	pwmBuf[pwmWritePtr] = sample;
	pwmWritePtr = (pwmWritePtr + 1) & AUDIO_BUF_MASK;
	portEXIT_CRITICAL(&pwmMux);
}

static void stopPWMAudio() {
	if (!pwmRunning) return;

	timerStop(pwmTimer);

	// Do not leave pwmPin floating after playback.
	if (pwmPin >= 0) {
		if (pwmDACChannel >= 0) {
			#if HAS_DAC
				// ramp from last sample down to zero to avoid click (17 msecs)
				for (int s = (lastPlayedSample >> 2); s > 0; s -= 15) {
					dac_output_voltage((dac_channel_t) pwmDACChannel, s);
					delay(1);
				}
			#endif
		} else {
			// ramp from last sample down to zero to avoid click (17 msecs)
			for (int s = (lastPlayedSample >> 1); s > 0; s -= 30) {
				ledcWrite(pwmLEDCChannel, s);
				delay(1);
			}
			// Release PWM and make GPIO pin be input again.
			pinDetach(pwmPin);
 			setPinMode(pwmPin, INPUT);
		}
	}

	pwmRunning = false;
	pwmPin = -1;
	pwmDACChannel = -1;
	pwmLEDCChannel = -1;
}

static int startPWMAudio(int sampleRate, int pin) {
	// Start GPIO audio output on the given pin. Return true if started.

	stopPWMAudio();
	if (i2sRunning) stopI2S();

	// reduce high sample rates by dropping frames (no filtering)
	pwmDecimate = 1;
	while ((sampleRate / pwmDecimate) > AUDIO_MAX_RATE) pwmDecimate++;
	int rate = sampleRate / pwmDecimate;
	if (rate < 1000) rate = 1000;
	pwmSkip = 0;

	setPinMode(pin, OUTPUT);
 	gpio_reset_pin((gpio_num_t) pin); // release any DAC/analog function of the pin

	pwmDACChannel = -1; // -1 means no DAC

	#if HAS_DAC
		#if defined(ESP32_ORIGINAL)
			if ((25 == pin) || (26 == pin)) pwmDACChannel = pin - 25;
		#elif defined(ESP32_S2)
			if ((17 == pin) || (18 == pin)) pwmDACChannel = pin - 17;
		#endif

		if (pwmDACChannel >= 0) {
			// use the hardware DAC
			dac_cw_generator_disable();
			dac_output_enable((dac_channel_t) pwmDACChannel);
		}
	#endif

	if (pwmDACChannel < 0) {
		// use PWM
		if (pwmPin >= 0) pinDetach(pwmPin); // detach old pwmPin, if any
		if (!ledcChannelForPin(pin)) analogAttach(pin); // allocate an LEDC channel
		pwmLEDCChannel = ledcChannelForPin(pin);
		if (pwmLEDCChannel) {
			pwmPin = pin;
		} else {
			// No free LEDC channel
			stopPWMAudio();
			return false;
		}
	}

	// initialize sample queue
	pwmReadPtr = 0;
	pwmWritePtr = 0;
	lastPlayedSample = AUDIO_MID;

	// ramp up to AUDIO_MID to avoid click
	for (int s = 0; s < AUDIO_MID; s++) pwmPush((s - AUDIO_MID) << 6);

	if (!pwmTimer) {
		pwmTimer = timerBegin(AUDIO_TIMER, 2, true); // 80 MHz / 2 = 40 MHz
		if (pwmTimer) timerAttachInterrupt(pwmTimer, &onPWMAudioTimer, true);
	}
	if (!pwmTimer) {
		stopPWMAudio();
		return false;
	}
	timerAlarmWrite(pwmTimer, 40000000 / rate, true);
	timerAlarmEnable(pwmTimer);
	timerStart(pwmTimer);

	pwmPin = pin;
	pwmRunning = true;
	return true;
}

#elif defined(ARDUINO_ARCH_RP2040)

#include <I2S.h>

#define HAS_I2S 1

I2S i2s(INPUT_PULLUP); // bidirectional capable mode
static int i2sRunning = false;

static void stopI2S() {
	if (i2sRunning) {
		i2s.end();
		i2sRunning = false;
	}
}

static void startI2S(
	int sampleRate, int isPDM, int bitClockPin, int wordClockPin,
	int inputPin, int outputPin) {

	// sanity checks
	if ((inputPin < 0) && (outputPin < 0)) return;
	if (wordClockPin != (bitClockPin + 1)) {
		outputString("word clock pin is always bitClockPin + 1 on Pico/Pico2");
	}

	if (sampleRate < 8000) sampleRate = 8000;
	i2s.setFrequency(sampleRate);
	i2s.setBitsPerSample(16);
	i2s.setBuffers(3, I2S_BUFFER_SIZE);
	i2s.setBCLK(bitClockPin); // note: word clock pin is always bitClockPin + 1
	if (inputPin < 0) {
		i2s.setDATA(outputPin);
	} else if (outputPin < 0) {
		i2s.setDATA(inputPin);
	} else {
		i2s.setDIN(inputPin);
		i2s.setDOUT(outputPin);
	}
	i2s.begin();
}

static int i2sReadBytes(uint8_t *buffer, int maxBytes) {
	// Read I2S input data into the given buffer and return the number of bytes read.

	if (!i2sRunning) return 0;
	return i2s.read(buffer, maxBytes);
}

static int i2sWriteBytes(const uint8_t *buffer, int byteCount) {
	// Write the given buffer to the I2S output device and return the number of bytes written.

	if (!i2sRunning) return 0;
	return i2s.write(buffer, byteCount);
}

// TODO: PWM Output not yet supported on RP2040
// These are stubs:

static int pwmRunning = false;
static int pwmQueueFree() { return 0; }
static void pwmPush(int16_t sample) { }
static int startPWMAudio(int sampleRate, int pin) { return false; }
static void stopPWMAudio() { }

#endif

#if defined(HAS_I2S)

static OBJ primI2SBeginInput(int argCount, OBJ *args) {
	// Start I2S input with the given sample rate and pins.
	// args[0]: sample rate
	// args[1]: input pin (DATA / SD)
	// args[2]  true if device uses PDM (pulse density modulation
	// args[3]: bit clock (BCK / SCK / CLK)
	// args[4]: left/right word clock (LRCK / WS) (not used by PDM microphones)
	// Note: PDM decoding is available on ESP32 only

	if (argCount < 5) return fail(notEnoughArguments);
	if (!(isInt(args[0]) && isInt(args[1]) && isInt(args[3]) && isInt(args[4]))) {
		return fail(needsIntegerError);
	}
	int sampleRate = obj2int(args[0]);
	int inputPin = mapDigitalPinNum(obj2int(args[1]));
	int isPDM = (args[2] == trueObj);
	int clockPin = mapDigitalPinNum(obj2int(args[3]));
	if ((inputPin < 0) || (clockPin < 0)) return fail(badPinError);
	int wordClockPin = mapDigitalPinNum(obj2int(args[4]));
	if ((wordClockPin < 0) && !isPDM) return fail(badPinError);
	if (inputOnlyPin(clockPin) || inputOnlyPin(wordClockPin)) {
		outputString("Pin is input only");
		return fail(badPinError);
	}

	// TO DO!
	startI2S(sampleRate, isPDM, clockPin, wordClockPin, inputPin, -1);
	return falseObj;
}

static OBJ primI2SBeginOutput(int argCount, OBJ *args) {
	// Start I2S output with the given sample rate and pins.
	// args[0]: sample rate
	// args[1]: output pin (DATA / SD)
	// args[2]: bit clock (BCK / SCK / CLK)
	// args[3]: left/right word clock (LRCK / WS)

	if (argCount < 4) return fail(notEnoughArguments);
	if (!(isInt(args[0]) && isInt(args[1]) && isInt(args[2]) && isInt(args[3]))) {
		return fail(needsIntegerError);
	}
	int sampleRate = obj2int(args[0]);
	int outputPin = mapDigitalPinNum(obj2int(args[1]));
	int clockPin = mapDigitalPinNum(obj2int(args[2]));
	int wordClockPin = mapDigitalPinNum(obj2int(args[3]));
	if ((outputPin < 0) || (clockPin < 0) || (wordClockPin < 0)) return fail(badPinError);
	if (inputOnlyPin(outputPin) || inputOnlyPin(clockPin) || inputOnlyPin(wordClockPin)) {
		outputString("Pin is input only");
		return fail(badPinError);
	}

	startI2S(sampleRate, false, clockPin, wordClockPin, -1, outputPin);
	return falseObj;
}

static OBJ primI2SEnd(int argCount, OBJ *args) {
	stopI2S();
	return falseObj;
}

static OBJ primI2SReadSamples(int argCount, OBJ *args) {
	// Read samples into the given list and set the list size to the number of samples read.
	// The result is always a monophonic list of 16-bit integers.
	// The optional second argument allows the caller to select the stereo channel
	// to read: 1 - left, 2 - right, 0 (the default) - both channels mixed.
	// The optional third argument allows the caller to limit the number of samples to read.
	// args[0] - list in which samples will be stored
	// args[1] (optional) - which channel to return 0 (default) - both (mixed), 1 - left, 2 - right
	// args[2] (optional) - maximum samples to read (default is the capacity of the list)

	if (argCount < 1) return fail(notEnoughArguments);
	if (!IS_TYPE(args[0], ListType)) return fail(needsListError);
	OBJ list = args[0];
	int listCapacity = objWords(list) - 1; // maximum capacity of list
	FIELD(list, 0) = zeroObj; // clear the list

	int whichChannel = ((argCount > 1) && isInt(args[1])) ? obj2int(args[1]) : 0;
	if (whichChannel > 2) whichChannel = 2; // whichChannel is 0 (mix), 1 (left), or 2 (right)

	int samplesToRead = ((argCount > 2) && isInt(args[2])) ? obj2int(args[2]) : listCapacity;
	if (samplesToRead <= 0) return falseObj;
	if (samplesToRead > listCapacity) samplesToRead = listCapacity;

	uint8_t buf[1024];
	size_t maxBytes = 4 * samplesToRead;
	if (maxBytes > sizeof(buf)) maxBytes = sizeof(buf);

	size_t bytesRead = i2sReadBytes(buf, maxBytes);
	int count = bytesRead / 4;
	for (int i = 0; i < count; i++) {
		int16_t *sample = (int16_t *) &buf[4 * i];
		int out;
		if (1 == whichChannel) out = sample[0];
		else if (2 == whichChannel) out = sample[1];
		else out = (sample[0] + sample[1]) / 2; // mix left and right channels
		FIELD(list, i + 1) = int2obj(out);
	}
	FIELD(list, 0) = int2obj(count);
	return falseObj;
}

#define I2S_OUT_BUF_SAMPLES 128 // number of samples in temporary output buffer


static OBJ primWriteSamples(int argCount, OBJ *args) {
	// Write samples from the given list to the I2S output device and return the
	// number of samples written.
	// args[0] - list of samples to write
	// args[1] - optional index (1-based) of the first sample to write

	if (argCount < 1) return fail(notEnoughArguments);
	if (!IS_TYPE(args[0], ListType)) return fail(needsListError);
	OBJ list = args[0];
	int listSize = obj2int(FIELD(list, 0)); // number of samples in the list

	int startIndex = ((argCount > 1) && isInt(args[1])) ? obj2int(args[1]) : 1;
	if (startIndex < 1) startIndex = 1;
	if (startIndex > listSize) return zeroObj;

	int sampleCount = (listSize - startIndex) + 1; // samples list after startIndex
	if (sampleCount < 0) return zeroObj;

	if (i2sRunning) {
		int16_t buf[2 * I2S_OUT_BUF_SAMPLES]; // buf is stereo; two 16-bit integers per sample
		if (sampleCount > I2S_OUT_BUF_SAMPLES) sampleCount = I2S_OUT_BUF_SAMPLES;

		for (int i = 0; i < sampleCount; i++) {
			int sample = obj2int(FIELD(list, i + startIndex));
			if (sample > 32767) sample = 32767;
			if (sample < -32768) sample = -32768;
			buf[2 * i] = sample; // left
			buf[(2 * i) + 1] = sample; // right
		}
		int written = i2sWriteBytes((const uint8_t *) buf, 4 * sampleCount);
		return int2obj(written / 4); // return the number of samples written (4 bytes per sample)
	} else if (pwmRunning) {
		int freeCount = pwmQueueFree();
		if (sampleCount > freeCount) sampleCount = freeCount;
		if (sampleCount < 0) return zeroObj;

		for (int i = 0; i < sampleCount; i++) {
			int sample = obj2int(FIELD(list, i + startIndex));
			if (sample > 32767) sample = 32767;
			if (sample < -32768) sample = -32768;
			pwmPush(sample);
		}
		return int2obj(sampleCount); // return the number of samples written
	}
	return zeroObj; // no audio output is running
}

static OBJ primGPIOOutputBegin(int argCount, OBJ *args) {
	// Start audio output through a GPIO pin (via DAC, if possible, or PWM)
	// args[0]: sample rate
	// args[1]: audio output pin

	if (argCount < 2) return fail(notEnoughArguments);
	if (!isInt(args[0]) || !isInt(args[1])) fail(needsIntegerError);
	int sampleRate = obj2int(args[0]);
	int gpioPin = mapDigitalPinNum(obj2int(args[1]));
	if (gpioPin < 0) return fail(badPinError);
	if (inputOnlyPin(gpioPin)) {
		outputString("Pin is input only");
		return fail(badPinError);
	}
	startPWMAudio(sampleRate, gpioPin);
	return falseObj;
}

static OBJ primGPIOOutputEnd(int argCount, OBJ *args) {
	stopPWMAudio();
	return falseObj;
}

// *** Experimental! I2S DAC primitives are not yet working and may be removed ***
//
// The I2S DAC primitives attempt to simulate a DAC that can be updated at irregular
// intervals, like a hardware DAC, but output samples via I2S.

#define I2S_DAC_BUF_SIZE 64
static int16_t i2sDACBuffer[I2S_DAC_BUF_SIZE];
static int i2sDACCount = 0; // number of samples in i2sDACBuffer
static int32_t i2sLastMicros = 0; // last time primI2SDACWrite() was called

// xxx stats for debugging
static int notTime = 0;
static int singles = 0;
static int catchups = 0;
static int fullWrites = 0;
static int partialWrites = 0;
static int failedWrites = 0;

static OBJ primI2SDACWrite(int argCount, OBJ *args) {
	if (argCount < 1) return fail(notEnoughArguments);
	if (!isInt(args[0])) return fail(needsIntegerError);
	if (i2sSampleRate <= 0) return falseObj; // i2sBegin() has not been called
	int i2sDACValue = obj2int(args[0]);

	// make i2sMicrosPerSample slightly less than 1/sample rate so it will
	// tend to get ahead and fill the i2s output buffers
	int i2sMicrosPerSample = (1000000 / i2sSampleRate) - 10;
	if (i2sMicrosPerSample < 1) i2sMicrosPerSample = 1; // sample rates above 90 kHz

	int32_t now = microsecs();
	int32_t delta = now - i2sLastMicros;
	if (delta < 0) delta = now; // xxx TODO improve clock wrap behavior
	if (delta < i2sMicrosPerSample) return falseObj; // not time for next sample yet

	int count = delta / i2sMicrosPerSample;
	int32_t extraMicros = delta - (count * i2sMicrosPerSample); // remainder

	// add a stereo sample to the buffer
	if (i2sDACCount < I2S_DAC_BUF_SIZE) i2sDACBuffer[i2sDACCount++] = i2sDACValue;
	if (i2sDACCount < I2S_DAC_BUF_SIZE) i2sDACBuffer[i2sDACCount++] = i2sDACValue;

	if (i2sDACCount == I2S_DAC_BUF_SIZE) {
		// buffer is full; attempt to write it
		// Assume: i2s buffer size is an even multiple of the DAC buffer size
		// so that either the entire DAC buffer will be written or none of it.

		int bytesWritten = i2sWriteBytes((const uint8_t *) i2sDACBuffer, 2 * I2S_DAC_BUF_SIZE);
		if (bytesWritten > 0) i2sDACCount = 0;
	}

	i2sLastMicros = now - extraMicros; // subtracting extraMicros accepts next sample sooner
	return trueObj;
}

static OBJ primI2SDACDebug(int argCount, OBJ *args) {
	// xxx temporary; output stats for debugging

	reportNum("notTime", notTime);
	reportNum("singles", singles);
	reportNum("catchups", catchups);
	reportNum("failedWrites", failedWrites);
	reportNum("partialWrites", partialWrites);
	reportNum("fullWrites", fullWrites);

	notTime = 0;
	singles = 0;
	catchups = 0;
	failedWrites = 0;
	partialWrites = 0;
	fullWrites = 0;
	return falseObj;
}

#else

static OBJ primI2SBeginInput(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }
static OBJ primI2SBeginOutput(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }
static OBJ primI2SEnd(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }

static OBJ primGPIOOutputBegin(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }
static OBJ primGPIOOutputEnd(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }

static OBJ primI2SReadSamples(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }
static OBJ primWriteSamples(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }

static OBJ primI2SDACWrite(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }
static OBJ primI2SDACDebug(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }

#endif

// DSP Primitives

#if defined(NRF51) // not enough RAM

static OBJ primFFT(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }
static OBJ primPitch(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }
static OBJ primGoertzel(int argCount, OBJ *args) { return fail(primitiveNotImplemented); }

#else

#define MIN_SAMPLES 64
#define MAX_SAMPLES 1024
#define MAX_PITCH_SAMPLES 512 // pitch work grows with both window and lag range

// Quarter wave of sin(2 * pi * i / 1024) in Q15
static const int16 sineTable[257] = {
	0, 201, 402, 603, 804, 1005, 1206, 1407, 1608, 1809, 2009, 2210, 2410, 2611, 2811, 3012,
	3212, 3412, 3612, 3811, 4011, 4210, 4410, 4609, 4808, 5007, 5205, 5404, 5602, 5800, 5998, 6195,
	6393, 6590, 6786, 6983, 7179, 7375, 7571, 7767, 7962, 8157, 8351, 8545, 8739, 8933, 9126, 9319,
	9512, 9704, 9896, 10087, 10278, 10469, 10659, 10849, 11039, 11228, 11417, 11605, 11793, 11980, 12167, 12353,
	12539, 12725, 12910, 13094, 13279, 13462, 13645, 13828, 14010, 14191, 14372, 14553, 14732, 14912, 15090, 15269,
	15446, 15623, 15800, 15976, 16151, 16325, 16499, 16673, 16846, 17018, 17189, 17360, 17530, 17700, 17869, 18037,
	18204, 18371, 18537, 18703, 18868, 19032, 19195, 19357, 19519, 19680, 19841, 20000, 20159, 20317, 20475, 20631,
	20787, 20942, 21096, 21250, 21403, 21554, 21705, 21856, 22005, 22154, 22301, 22448, 22594, 22739, 22884, 23027,
	23170, 23311, 23452, 23592, 23731, 23870, 24007, 24143, 24279, 24413, 24547, 24680, 24811, 24942, 25072, 25201,
	25329, 25456, 25582, 25708, 25832, 25955, 26077, 26198, 26319, 26438, 26556, 26674, 26790, 26905, 27019, 27133,
	27245, 27356, 27466, 27575, 27683, 27790, 27896, 28001, 28105, 28208, 28310, 28411, 28510, 28609, 28706, 28803,
	28898, 28992, 29085, 29177, 29268, 29358, 29447, 29534, 29621, 29706, 29791, 29874, 29956, 30037, 30117, 30195,
	30273, 30349, 30424, 30498, 30571, 30643, 30714, 30783, 30852, 30919, 30985, 31050, 31113, 31176, 31237, 31297,
	31356, 31414, 31470, 31526, 31580, 31633, 31685, 31736, 31785, 31833, 31880, 31926, 31971, 32014, 32057, 32098,
	32137, 32176, 32213, 32250, 32285, 32318, 32351, 32382, 32412, 32441, 32469, 32495, 32521, 32545, 32567, 32589,
	32609, 32628, 32646, 32663, 32678, 32692, 32705, 32717, 32728, 32737, 32745, 32752, 32757, 32761, 32765, 32766,
	32767
};

static int sinQ15(int i) {
	// Sine of i / 1024ths of a circle in Q15.
	i &= 1023;
	if (i < 256) return sineTable[i];
	if (i < 512) return sineTable[512 - i];
	if (i < 768) return -sineTable[i - 512];
	return -sineTable[1024 - i];
}

static int cosQ15(int i) { return sinQ15(i + 256); }

static int phaseIndex(uint32 phase) { return (phase + (1 << 21)) >> 22; } // round to 1/1024ths

static int cosInterpolated(uint32 phase) {
	// Cosine of phase (2^32 is a full circle) in Q15, interpolated between table entries.
	int i = phase >> 22;
	int frac = (phase >> 6) & 0xFFFF;
	int a = cosQ15(i);
	return a + (((cosQ15(i + 1) - a) * frac) >> 16);
}

static uint32 isqrt64(uint64 n) {
	uint64 result = 0;
	uint64 bit = 1ULL << 62;
	while (bit > n) bit >>= 2;
	while (bit) {
		if (n >= (result + bit)) {
			n -= result + bit;
			result = (result >> 1) + bit;
		} else {
			result >>= 1;
		}
		bit >>= 2;
	}
	return (uint32) result;
}

static int atan2Degrees(int y, int x) {
	// Angle of (x, y) in degrees, -180..180.
	if ((0 == x) && (0 == y)) return 0;
	int ax = abs(x);
	int ay = abs(y);
	int z = (ax >= ay) ? ((ay << 15) / ax) : ((ax << 15) / ay); // Q15, 0..1
	// atan(z) ~= z * pi/4 + z * (1 - z) * (0.2447 + 0.0663 * z), in hundredths of a degree
	int deg100 = ((4500 * z) >> 15) + (((z * (32768 - z)) >> 15) * (1402 + ((380 * z) >> 15)) >> 15);
	if (ay > ax) deg100 = 9000 - deg100;
	if (x < 0) deg100 = 18000 - deg100;
	if (y < 0) deg100 = -deg100;
	return (deg100 >= 0) ? ((deg100 + 50) / 100) : -((50 - deg100) / 100);
}

// Samples

static int sampleCount(OBJ samples) {
	// Return the number of samples in a list or ByteArray, or -1 if it is neither.
	if (IS_TYPE(samples, ListType)) return obj2int(FIELD(samples, 0));
	if (IS_TYPE(samples, ByteArrayType)) return BYTES(samples) / 2;
	return -1;
}

static int loadSamples(OBJ samples, int16 *dst, int n) {
	// Copy n samples into dst, clipped to 16 bits. Return false if a list item is not an integer.
	if (IS_TYPE(samples, ByteArrayType)) {
		uint8 *bytes = (uint8 *) &FIELD(samples, 0);
		for (int i = 0; i < n; i++) dst[i] = (int16) (bytes[2 * i] | (bytes[(2 * i) + 1] << 8));
		return true;
	}
	for (int i = 0; i < n; i++) {
		OBJ item = FIELD(samples, i + 1);
		if (!isInt(item)) return false;
		int v = obj2int(item);
		if (v > 32767) v = 32767;
		if (v < -32768) v = -32768;
		dst[i] = v;
	}
	return true;
}

static int scaleAndWindow(int16 *x, int n) {
	// Scale samples so the largest is 8192..16384, then apply a Hann window.
	// Return the scale shift, so the scaled samples are x * 2^shift.

	int max = 0;
	for (int i = 0; i < n; i++) {
		int v = abs(x[i]);
		if (v > max) max = v;
	}
	int shift = 0;
	if (max > 16383) {
		shift = -1;
	} else if (max > 0) {
		while ((max << (shift + 1)) < 16384) shift++;
	}
	uint32 step = 0xFFFFFFFF / n; // one cycle of the window over n samples
	for (int i = 0; i < n; i++) {
		int v = (shift < 0) ? (x[i] >> 1) : (x[i] << shift);
		int w = (32768 - cosInterpolated(i * step)) >> 1; // 0.5 - 0.5 * cos, in Q15
		x[i] = (v * w) >> 15;
	}
	return shift;
}

static int amplitude(uint32 magnitudeQ8, int scaleShift, int n) {
	// Convert the magnitude of a windowed DFT term (with 8 fraction bits) of n samples
	// scaled by 2^scaleShift to an amplitude. The Hann window halves the gain: A = 4|X|/n.
	uint64 num = (uint64) magnitudeQ8 << 2;
	uint64 den = (uint64) n << 8;
	if (scaleShift >= 0) den <<= scaleShift; else num <<= -scaleShift;
	return (int) ((num + (den / 2)) / den);
}

static int16 *scratch(int byteCount) {
	// Allocate a scratch buffer from the object heap. Returns NULL if memory is short.
	// The heap may be compacted, so callers must re-read args[] after this.
	OBJ buf = newObj(ByteArrayType, (byteCount + 3) / 4, falseObj);
	return buf ? (int16 *) &FIELD(buf, 0) : NULL;
}

static int isListOfSize(OBJ obj, int minCount) {
	return IS_TYPE(obj, ListType) && (obj2int(FIELD(obj, 0)) >= minCount);
}

// FFT

static void fft(int16 *re, int16 *im, int n, int *exponent) {
	// In-place radix-2 FFT in Q15. Each stage halves its inputs when they are large enough
	// to overflow, and adds the halvings to exponent, so the result is X * 2^-exponent.

	for (int i = 1, j = 0; i < n; i++) { // bit-reversal permutation
		int bit = n >> 1;
		while (j & bit) { j ^= bit; bit >>= 1; }
		j |= bit;
		if (i < j) {
			int16 t = re[i]; re[i] = re[j]; re[j] = t;
			t = im[i]; im[i] = im[j]; im[j] = t;
		}
	}

	int max = 0;
	for (int i = 0; i < n; i++) {
		if (abs(re[i]) > max) max = abs(re[i]);
	}
	for (int len = 2; len <= n; len <<= 1) {
		captureIncomingBytes();
		// a butterfly can grow a component by 1 + sqrt(2), so keep inputs under 13000
		int shift = (max < 13000) ? 0 : ((max < 26000) ? 1 : 2);
		int round = shift ? (1 << (shift - 1)) : 0;
		*exponent += shift;
		max = 0;
		int half = len >> 1;
		int step = MAX_SAMPLES / len;
		for (int k = 0; k < half; k++) {
			int wr = cosQ15(k * step);
			int wi = -sinQ15(k * step);
			for (int i = k; i < n; i += len) {
				int j = i + half;
				int ar = (re[i] + round) >> shift;
				int ai = (im[i] + round) >> shift;
				int br = (re[j] + round) >> shift;
				int bi = (im[j] + round) >> shift;
				int tr = ((br * wr) - (bi * wi) + 16384) >> 15;
				int ti = ((br * wi) + (bi * wr) + 16384) >> 15;
				re[i] = ar + tr; im[i] = ai + ti;
				re[j] = ar - tr; im[j] = ai - ti;
				int m = abs(ar) + abs(tr);
				if (abs(ai) + abs(ti) > m) m = abs(ai) + abs(ti);
				if (m > max) max = m;
			}
		}
	}
}

static OBJ primFFT(int argCount, OBJ *args) {
	// Fill magnitudes (and optionally phases, in degrees) with the spectrum of samples.
	// Bins above n/2 mirror the lower half, as for any real input.

	if (argCount < 2) return fail(notEnoughArguments);
	int n = sampleCount(args[0]);
	if (n < 0) return fail(needsListError);
	if ((n < MIN_SAMPLES) || (n > MAX_SAMPLES) || (n & (n - 1))) return fail(arraySizeError);
	if (!isListOfSize(args[1], n)) return fail(needsListError);
	int hasPhases = (argCount > 2) && (args[2] != falseObj);
	if (hasPhases && !isListOfSize(args[2], n)) return fail(needsListError);

	int16 *re = scratch(4 * n);
	if (!re) return fail(insufficientMemoryError);
	int16 *im = re + n;
	if (!loadSamples(args[0], re, n)) return fail(needsListOfIntegers);
	memset(im, 0, 2 * n);

	int exponent = -scaleAndWindow(re, n);
	fft(re, im, n, &exponent);

	OBJ magnitudes = args[1];
	OBJ phases = hasPhases ? args[2] : falseObj;
	int half = n / 2;
	for (int i = 0; i <= half; i++) {
		uint32 m2 = (uint32) (re[i] * re[i]) + (uint32) (im[i] * im[i]);
		uint32 magQ8 = isqrt64((uint64) m2 << 16);
		if ((0 == i) || (half == i)) magQ8 >>= 1; // DC and n/2 have no mirror image
		int mag = amplitude(magQ8, -exponent, n);
		int mirror = (0 < i) && (i < half);
		FIELD(magnitudes, i + 1) = int2obj(mag);
		if (mirror) FIELD(magnitudes, n - i + 1) = int2obj(mag);
		if (hasPhases) {
			int deg = atan2Degrees(im[i], re[i]);
			FIELD(phases, i + 1) = int2obj(deg);
			if (mirror) FIELD(phases, n - i + 1) = int2obj(-deg);
		}
	}
	return falseObj;
}

// Pitch

static uint64 difference(int16 *x, int tau, int windowSize) {
	// Sum of squared differences between x and x shifted by tau.
	uint64 sum = 0;
	for (int j = 0; j < windowSize; j++) {
		uint32 diff = (uint32) (x[j] - x[j + tau]); // squares fit in uint32
		sum += diff * diff;
	}
	return sum;
}

static int yinPitch(int16 *x, uint32 *d, int n, int sampleRate, int minHz, int maxHz) {
	// Return the pitch of x in hundredths of Hz, or 0 if there is no clear pitch.
	// YIN: cumulative mean normalized difference function, threshold 0.12, and parabolic
	// interpolation of the raw difference function. d holds the normalized difference in
	// Q15 and needs maxLag + 1 entries.

	// search one lag beyond each end, so a narrow range still has lags to compare
	int maxLag = (sampleRate / minHz) + 1;
	int minLag = (sampleRate / maxHz) - 1;
	if (maxLag > (n / 2)) maxLag = n / 2;
	if (minLag < 2) minLag = 2;
	if (minLag >= maxLag) return 0;
	int windowSize = n - maxLag;

	uint64 runningSum = 0;
	d[0] = 32768;
	for (int tau = 1; tau <= maxLag; tau++) {
		if (0 == (tau & 15)) captureIncomingBytes();
		uint64 sum = difference(x, tau, windowSize);
		runningSum += sum;
		if (0 == runningSum) {
			d[tau] = 32768;
		} else {
			// d[tau] = sum * tau / runningSum, with both terms cut to 32 bits
			int shift = 0;
			while ((runningSum >> shift) > 0xFFFFFFFF) shift++;
			uint64 num = (sum >> shift) * tau;
			d[tau] = (uint32) ((num << 15) / (runningSum >> shift));
		}
	}

	const uint32 threshold = 3932; // 0.12 in Q15
	int best = -1;
	for (int tau = minLag; tau <= maxLag; tau++) {
		if (d[tau] < threshold) {
			while ((tau < maxLag) && (d[tau + 1] < d[tau])) tau++;
			best = tau;
			break;
		}
	}
	if (best < 0) { // no dip under the threshold; take the deepest one
		best = minLag;
		for (int tau = minLag; tau <= maxLag; tau++) {
			if (d[tau] < d[best]) best = tau;
		}
	}
	if (d[best] > 22938) return 0; // clarity (1 - d) under 0.3

	long long tauQ16 = (long long) best << 16;
	if ((best > minLag) && (best < maxLag)) {
		long long s0 = difference(x, best - 1, windowSize);
		long long s1 = difference(x, best, windowSize);
		long long s2 = difference(x, best + 1, windowSize);
		long long denom = 2 * ((2 * s1) - s2 - s0);
		if (denom < 0) tauQ16 += ((s0 - s2) << 16) / -denom;
	}
	if (tauQ16 <= 0) return 0;
	uint64 hz100 = ((((uint64) sampleRate * 100) << 16) + (tauQ16 / 2)) / tauQ16;
	return (hz100 > 0x3FFFFFFF) ? 0x3FFFFFFF : (int) hz100; // largest VM integer
}

static OBJ primPitch(int argCount, OBJ *args) {
	// Return the pitch of samples in hundredths of Hz, or 0 if there is no clear pitch.
	// Optional args set the lowest and highest pitch to look for (default 60 to 1100 Hz).

	if (argCount < 2) return fail(notEnoughArguments);
	int n = sampleCount(args[0]);
	if (n < 0) return fail(needsListError);
	if ((n < MIN_SAMPLES) || (n > MAX_PITCH_SAMPLES)) return fail(arraySizeError);
	for (int i = 1; (i < argCount) && (i < 4); i++) {
		if (!isInt(args[i])) return fail(needsIntegerError);
	}
	int sampleRate = obj2int(args[1]);
	int minHz = (argCount > 2) ? obj2int(args[2]) : 60;
	int maxHz = (argCount > 3) ? obj2int(args[3]) : 1100;
	if ((sampleRate < 1) || (minHz < 1) || (maxHz < 1)) return int2obj(0);

	int evenN = (n + 1) & ~1; // keep d word aligned
	int16 *x = scratch((2 * evenN) + (4 * ((n / 2) + 1)));
	if (!x) return fail(insufficientMemoryError);
	uint32 *d = (uint32 *) (x + evenN);
	if (!loadSamples(args[0], x, n)) return fail(needsListOfIntegers);

	return int2obj(yinPitch(x, d, n, sampleRate, minHz, maxHz));
}

// Goertzel

static int toneLevel(int16 *x, int n, int scaleShift, int freq, int sampleRate) {
	// Return the amplitude of freq in the windowed, scaled samples x.
	// This evaluates the single DFT term that the Goertzel algorithm computes.

	uint32 step = (uint32) (((long long) freq << 32) / sampleRate);
	uint32 phase = 0;
	long long sumRe = 0, sumIm = 0;
	for (int i = 0; i < n; i++) {
		int k = phaseIndex(phase);
		sumRe += x[i] * cosQ15(k);
		sumIm -= x[i] * sinQ15(k);
		phase += step;
	}
	long long re = sumRe >> 11; // keep 4 fraction bits; the square still fits 64 bits
	long long im = sumIm >> 11;
	uint32 magQ8 = isqrt64((uint64) ((re * re) + (im * im))) << 4;
	return amplitude(magQ8, scaleShift, n);
}

static OBJ primGoertzel(int argCount, OBJ *args) {
	// Fill results with the amplitude of each frequency (in Hz) in freqs.

	if (argCount < 4) return fail(notEnoughArguments);
	int n = sampleCount(args[0]);
	if (n < 0) return fail(needsListError);
	if ((n < MIN_SAMPLES) || (n > MAX_SAMPLES)) return fail(arraySizeError);
	if (!isInt(args[1])) return fail(needsIntegerError);
	if (!IS_TYPE(args[2], ListType)) return fail(needsListError);
	int freqCount = obj2int(FIELD(args[2], 0));
	if (!isListOfSize(args[3], freqCount)) return fail(needsListError);
	for (int i = 1; i <= freqCount; i++) {
		if (!isInt(FIELD(args[2], i))) return fail(needsListOfIntegers);
	}

	int16 *x = scratch(2 * n);
	if (!x) return fail(insufficientMemoryError);
	if (!loadSamples(args[0], x, n)) return fail(needsListOfIntegers);
	int scaleShift = scaleAndWindow(x, n);

	int sampleRate = obj2int(args[1]);
	for (int i = 1; i <= freqCount; i++) {
		captureIncomingBytes();
		int freq = obj2int(FIELD(args[2], i));
		int level = (sampleRate > 0) ? toneLevel(x, n, scaleShift, freq, sampleRate) : 0;
		FIELD(args[3], i) = int2obj(level);
	}
	return falseObj;
}

#endif // ! defined(NRF51)

// Primitives

static PrimEntry entries[] = {
	{"i2sBeginInput", primI2SBeginInput},
	{"i2sBeginOutput", primI2SBeginOutput},
	{"i2sEnd", primI2SEnd},

	{"gpioOutputBegin", primGPIOOutputBegin},
	{"gpioOutputEnd", primGPIOOutputEnd},

	{"i2sReadSamples", primI2SReadSamples},
	{"writeSamples", primWriteSamples},

	// experimental!
	{"i2sDACWrite", primI2SDACWrite},
	{"i2sDACDebug", primI2SDACDebug},

	{"fft", primFFT},
	{"pitch", primPitch},
	{"goertzel", primGoertzel},
};

void addSoundPrims() {
	addPrimitiveSet(SoundPrims, "sound", sizeof(entries) / sizeof(PrimEntry), entries);
}
