/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Copyright 2026 John Maloney, Bernat Romagosa, and Jens Mönig

// jacdacPrims.cpp - Jacdac single-wire bus physical layer (experimental)
// Sam McHardy, November 2026

// Jacdac frames on one pulled-up wire at 1 Mbaud: start pulse, gap, bytes, end pulse.
// One UART sends and receives on the same pin and sees each pulse as a break. Packets,
// announces and services are left to a MicroBlocks library, except that streamed readings the
// library asks for are kept in a table. Each board family below has its own copy of the frame
// queue and primitives.

#include <Arduino.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mem.h"
#include "interp.h"

#if defined(ESP32_ORIGINAL) || (defined(ESP32_S3) && !defined(NEZHA_ESP32))
	#define HAS_JACDAC 1
#endif

#if HAS_JACDAC || defined(JACDAC_USES_UARTE1)
	// the reading table, shared by both board families, is at the end of this file
	static void takeReadingFrames();
	static OBJ primWatch(int argCount, OBJ *args);
	static OBJ primUnwatch(int argCount, OBJ *args);
	static OBJ primReading(int argCount, OBJ *args);
#endif

#if HAS_JACDAC

#include "driver/periph_ctrl.h"
#include "driver/uart.h"
#include "driver/rtc_io.h"
#include "esp_intr_alloc.h"
#include "esp_rom_gpio.h"
#include "esp_timer.h"
#include "hal/cpu_hal.h"
#include "hal/gpio_ll.h"
#include "hal/uart_ll.h"
#include "soc/gpio_pins.h"
#include "soc/gpio_sig_map.h"
#include "soc/uart_periph.h"
#if defined(ESP32_ORIGINAL)
	#include "driver/dac_common.h"
#endif

// UART1 is free on these boards: UART0 is the IDE link and the serial primitives use UART2.
#define JD_UART 1

#define JD_MAX_FRAME 252 // 12-byte header plus up to 240 bytes of packets
#define JD_MIN_FRAME 16 // header plus one packet header
#define JD_RING_BYTES 2048 // received frames, each a length byte and its bytes; a power of 2
#define JD_MAX_DEVICES 64 // devices whose frames are counted one by one

#define JD_START_PULSE_USECS 13
#define JD_START_GAP_USECS 60
#define JD_END_PULSE_BITS 13 // end pulse length in bit times (1 usec each at 1 Mbaud)
#define JD_RX_TIMEOUT_BITS 120 // closes a frame that has no end pulse; above the 80 usec byte gap
#define JD_RX_FULL_THRESHOLD 64 // leaves 64 bytes (640 usec) of FIFO for interrupt latency
#define JD_TX_EMPTY_THRESHOLD 32
#define JD_FRAME_GAP_USECS 100 // minimum idle line before sending
#define JD_SEND_WAIT_USECS 5000 // longest wait for an idle line, or for a send to finish
#define JD_STALE_RX_USECS 3000 // longer than any frame; a receive this old has lost its end

#define RX_INTERRUPTS (UART_RXFIFO_FULL_INT_ENA | UART_RXFIFO_TOUT_INT_ENA | UART_BRK_DET_INT_ENA | UART_RXFIFO_OVF_INT_ENA)

enum { JD_OFF, JD_IDLE, JD_RX, JD_TX };

typedef struct {
	uint32_t startPulses;
	uint32_t framesReceived; // good frames queued for [jacdac:receive]
	uint32_t crcErrors;
	uint32_t overruns; // good frames dropped with the queue full, plus UART FIFO overflows
	uint32_t framesSent;
	uint32_t sendAborts; // sends that found no idle line, or did not finish
	uint32_t badFrames; // no bytes, too short, or size past the bytes received
	uint32_t ringFull; // good frames dropped because the receive ring was full
	uint32_t fifoOverflows; // frames lost to a UART receive FIFO overflow
	uint32_t ringHighWater; // most frames waiting in the ring at once
	uint32_t loopbackGood; // loopback mode: sends whose bytes were heard back intact
	uint32_t loopbackBad; // loopback mode: sends heard back wrong (see lastBadFrame)
	uint32_t untrackedFrames; // good frames from devices past the device table
	uint32_t readingFrames; // frames [jacdac:receive] stored in the reading table
} JacdacStats;

// Good frames per device id, split into reports (the id is the sender) and commands (the
// id is the recipient). Filled by the interrupt handler; read by [jacdac:deviceCounts].
typedef struct {
	uint8_t id[8];
	uint32_t reports;
	uint32_t commands;
} JacdacDeviceCount;

static JacdacDeviceCount deviceCounts[JD_MAX_DEVICES];
static volatile int deviceCountUsed = 0;

static JacdacStats stats;

// The interrupt handler receives into rxFrame, then copies a good frame into the ring as a
// length byte followed by the frame. A length of zero means "continue at the ring's start".
// rxHead and rxTail count bytes and only increase; position = count & (JD_RING_BYTES - 1).
static uint8_t rxFrame[JD_MAX_FRAME];
static uint8_t rxRing[JD_RING_BYTES];
static volatile uint32_t rxHead = 0; // advanced by the interrupt handler
static volatile uint32_t rxTail = 0; // advanced by [jacdac:receive]
static volatile uint32_t framesQueued = 0;
static volatile uint32_t framesTaken = 0;

static int loopbackMode = false; // keep the receiver on the pin while sending, and check
static uint8_t loopbackBuf[128]; // what it heard against what was sent

static uint8_t lastBadFrame[JD_MAX_FRAME];
static int lastBadFrameLen = 0;

static uint8_t txFrame[JD_MAX_FRAME];
static const uint8_t *txNext;
static volatile int txLeft;

static volatile int lineState = JD_OFF;
static int rxCount;
static int rxOverflowed;
static int64_t rxLastActivity;

static int jdPin = -1;
static uint32_t cyclesPerUsec = 240;
static uart_dev_t *jdUART = UART_LL_GET_HW(JD_UART);
static intr_handle_t jdInterrupt = NULL;
static portMUX_TYPE jdMux = portMUX_INITIALIZER_UNLOCKED;

#define RX_SIGNAL (uart_periph_signal[JD_UART].pins[SOC_UART_RX_PIN_IDX].signal)
#define TX_SIGNAL (uart_periph_signal[JD_UART].pins[SOC_UART_TX_PIN_IDX].signal)

static uint16_t IRAM_ATTR jdCRC16(const uint8_t *p, int count) {
	// CRC-16/CCITT with initial value 0xFFFF, as Jacdac computes it over bytes 2 to the end.

	uint16_t crc = 0xFFFF;
	while (count-- > 0) {
		uint8_t x = (crc >> 8) ^ *p++;
		x ^= x >> 4;
		crc = (crc << 8) ^ (x << 12) ^ (x << 5) ^ x;
	}
	return crc;
}

static inline void IRAM_ATTR waitCycles(uint32_t startCycles, uint32_t usecs) {
	uint32_t count = usecs * cyclesPerUsec;
	while ((cpu_hal_get_cycle_count() - startCycles) < count) /* wait */;
}

// Pin modes

static void IRAM_ATTR pinToReceive() {
	// Release the line to the pull-up and route it to the UART receiver.

	gpio_ll_output_disable(&GPIO, (gpio_num_t) jdPin); // also routes GPIO out, not UART TX
	gpio_ll_input_enable(&GPIO, (gpio_num_t) jdPin);
	gpio_ll_pullup_en(&GPIO, (gpio_num_t) jdPin);
	esp_rom_gpio_connect_in_signal(jdPin, RX_SIGNAL, false);
}

// Receive (interrupt handler)

static void IRAM_ATTR saveBadFrame(uint8_t *frame) {
	lastBadFrameLen = rxCount;
	memcpy(lastBadFrame, frame, rxCount);
}

static void IRAM_ATTR countDevice(uint8_t *frame) {
	int i;
	for (i = 0; i < deviceCountUsed; i++) {
		if (0 == memcmp(deviceCounts[i].id, &frame[4], 8)) break;
	}
	if (i == deviceCountUsed) {
		if (i >= JD_MAX_DEVICES) {
			stats.untrackedFrames++;
			return;
		}
		memcpy(deviceCounts[i].id, &frame[4], 8);
		deviceCounts[i].reports = deviceCounts[i].commands = 0;
		deviceCountUsed = i + 1;
	}
	if (frame[3] & 1) {
		deviceCounts[i].commands++;
	} else {
		deviceCounts[i].reports++;
	}
}

static int IRAM_ATTR queueFrame(uint8_t *frame, int frameLen) {
	// Copy a frame into the ring. Return false if there is no room.

	uint32_t pos = rxHead & (JD_RING_BYTES - 1);
	uint32_t skip = ((pos + 1 + frameLen) > JD_RING_BYTES) ? (JD_RING_BYTES - pos) : 0;
	if ((rxHead - rxTail) + skip + 1 + frameLen > JD_RING_BYTES) return false;
	if (skip) {
		rxRing[pos] = 0; // wrap marker
		pos = 0;
	}
	rxRing[pos] = frameLen;
	memcpy(&rxRing[pos + 1], frame, frameLen);
	rxHead += skip + 1 + frameLen;
	framesQueued++;
	uint32_t waiting = framesQueued - framesTaken;
	if (waiting > stats.ringHighWater) stats.ringHighWater = waiting;
	return true;
}

static void IRAM_ATTR closeFrame() {
	uint8_t *frame = rxFrame;
	int frameLen = frame[2] + 12;

	if (rxOverflowed) {
		saveBadFrame(frame); // already counted as an overrun
	} else if ((rxCount < JD_MIN_FRAME) || (frameLen > rxCount) || (frameLen > JD_MAX_FRAME)) {
		stats.badFrames++;
		saveBadFrame(frame);
	} else if (jdCRC16(&frame[2], frameLen - 2) != (frame[0] | (frame[1] << 8))) {
		stats.crcErrors++;
		saveBadFrame(frame);
	} else {
		countDevice(frame);
		if (queueFrame(frame, frameLen)) {
			stats.framesReceived++;
		} else {
			stats.overruns++;
			stats.ringFull++;
		}
	}
	lineState = JD_IDLE;
	rxCount = 0;
	uart_ll_disable_intr_mask(jdUART, UART_LL_INTR_MASK);
	uart_ll_ena_intr_mask(jdUART, UART_BRK_DET_INT_ENA);
}

static void IRAM_ATTR startFrame(int64_t now) {
	// Called at a start pulse. Dropping the FIFO also drops the NUL byte of the break.

	stats.startPulses++;
	uart_ll_rxfifo_rst(jdUART);
	rxCount = 0;
	rxOverflowed = false;
	rxLastActivity = now;
	lineState = JD_RX;
	uart_ll_clr_intsts_mask(jdUART, RX_INTERRUPTS);
	uart_ll_ena_intr_mask(jdUART, RX_INTERRUPTS);
}

static int IRAM_ATTR readFIFO() {
	// Move received bytes into rxFrame. Bytes past the maximum frame are dropped;
	// the end pulse adds one NUL there. Return the number of bytes read.

	int available = uart_ll_get_rxfifo_len(jdUART);
	if (available <= 0) return 0;
	int n = available;
	if (n > (JD_MAX_FRAME - rxCount)) n = JD_MAX_FRAME - rxCount;
	if (n > 0) {
		uart_ll_read_rxfifo(jdUART, &rxFrame[rxCount], n);
		rxCount += n;
	}
	if (n < available) uart_ll_rxfifo_rst(jdUART);
	return n;
}

// Send (interrupt handler)

static void IRAM_ATTR fillTxFIFO() {
	int n = uart_ll_get_txfifo_len(jdUART); // free space
	if (n > txLeft) n = txLeft;
	uart_ll_write_txfifo(jdUART, txNext, n);
	txNext += n;
	txLeft -= n;
	if (0 == txLeft) {
		// the UART sends the break (end pulse) once the FIFO is empty
		uart_ll_disable_intr_mask(jdUART, UART_TXFIFO_EMPTY_INT_ENA);
		uart_ll_tx_break(jdUART, JD_END_PULSE_BITS);
		uart_ll_clr_intsts_mask(jdUART, UART_TX_BRK_DONE_INT_ENA);
		uart_ll_ena_intr_mask(jdUART, UART_TX_BRK_DONE_INT_ENA);
	} else {
		uart_ll_ena_intr_mask(jdUART, UART_TXFIFO_EMPTY_INT_ENA);
	}
}

static void IRAM_ATTR checkLoopback() {
	// Loopback mode: the receiver stayed on the pin during the send, so its FIFO holds the
	// start pulse's NUL, the frame and the end pulse's NUL. Look for the sent bytes in it.

	int n = uart_ll_get_rxfifo_len(jdUART);
	if (n > (int) sizeof(loopbackBuf)) n = sizeof(loopbackBuf);
	if (n > 0) uart_ll_read_rxfifo(jdUART, loopbackBuf, n);
	int sent = txNext - txFrame;
	for (int i = 0; (i + sent) <= n; i++) {
		if (0 == memcmp(&loopbackBuf[i], txFrame, sent)) {
			stats.loopbackGood++;
			return;
		}
	}
	stats.loopbackBad++;
	lastBadFrameLen = n;
	memcpy(lastBadFrame, loopbackBuf, n);
}

static void IRAM_ATTR finishSend() {
	uart_ll_tx_break(jdUART, 0);
	if (loopbackMode) checkLoopback();
	pinToReceive();
	uart_ll_rxfifo_rst(jdUART);
	uart_ll_disable_intr_mask(jdUART, UART_LL_INTR_MASK);
	uart_ll_clr_intsts_mask(jdUART, UART_LL_INTR_MASK);
	uart_ll_ena_intr_mask(jdUART, UART_BRK_DET_INT_ENA);
	lineState = JD_IDLE;
}

static void IRAM_ATTR jacdacInterrupt(void *arg) {
	uint32_t status = uart_ll_get_intsts_mask(jdUART);
	uart_ll_clr_intsts_mask(jdUART, status);

	portENTER_CRITICAL_ISR(&jdMux);
	if (JD_TX == lineState) {
		if ((status & UART_TXFIFO_EMPTY_INT_ENA) && (txLeft > 0)) fillTxFIFO();
		if (status & UART_TX_BRK_DONE_INT_ENA) {
			finishSend();
			stats.framesSent++;
		}
	} else if (JD_RX == lineState) {
		if (status & UART_RXFIFO_OVF_INT_ENA) {
			if (!rxOverflowed) {
				stats.overruns++;
				stats.fifoOverflows++;
			}
			rxOverflowed = true;
		}
		int gotBytes = readFIFO();
		int64_t now = esp_timer_get_time();
		if (status & UART_BRK_DET_INT_ENA) {
			if (rxCount <= 1) {
				// No frame bytes since the last break (at most its NUL), so that break was an end
				// pulse taken for a start. Treat this one as a start to get back in step.
				stats.badFrames++;
				startFrame(now);
			} else if (!gotBytes && ((now - rxLastActivity) > (2 * JD_FRAME_GAP_USECS))) {
				// too long after the last byte to be its end pulse: the next frame's start pulse
				closeFrame();
				startFrame(now);
			} else {
				closeFrame(); // end pulse
			}
		} else if (status & UART_RXFIFO_TOUT_INT_ENA) {
			if (rxCount > 0) closeFrame(); // no end pulse
		}
		if (gotBytes) rxLastActivity = now;
	} else if ((JD_IDLE == lineState) && (status & UART_BRK_DET_INT_ENA)) {
		startFrame(esp_timer_get_time());
	}
	portEXIT_CRITICAL_ISR(&jdMux);
}

// Start and stop

static void jacdacStop() {
	if (JD_OFF == lineState) return;
	portENTER_CRITICAL(&jdMux);
	uart_ll_disable_intr_mask(jdUART, UART_LL_INTR_MASK);
	uart_ll_tx_break(jdUART, 0);
	lineState = JD_OFF;
	portEXIT_CRITICAL(&jdMux);
	if (jdInterrupt) esp_intr_free(jdInterrupt);
	jdInterrupt = NULL;
	esp_rom_gpio_connect_in_signal(GPIO_MATRIX_CONST_ONE_INPUT, RX_SIGNAL, false);
	gpio_ll_output_disable(&GPIO, (gpio_num_t) jdPin);
	gpio_ll_set_level(&GPIO, (gpio_num_t) jdPin, 0); // a later pinMode(OUTPUT) must not drive high first
	gpio_ll_od_disable(&GPIO, (gpio_num_t) jdPin);
	periph_module_disable(uart_periph_signal[JD_UART].module);
	jdPin = -1;
}

static int jacdacStart(int pin, int options) {
	// Options (bits): 1 = loopback check of every send, 2 = drive the line push-pull when
	// sending instead of open drain.

	jacdacStop();
	if (!GPIO_IS_VALID_OUTPUT_GPIO(pin)) return false;

	setPinMode(pin, INPUT); // the pin-reset on stop leaves INPUT pins alone
	#if defined(ESP32_ORIGINAL)
		if ((25 == pin) || (26 == pin)) dac_output_disable((dac_channel_t) (pin - 25));
	#endif
	if (rtc_gpio_is_valid_gpio((gpio_num_t) pin)) rtc_gpio_deinit((gpio_num_t) pin);
	gpio_pullup_en((gpio_num_t) pin); // on classic ESP32 an RTC pad's pull-up is in the RTC registers
	if (!(options & 2)) {
		gpio_ll_od_enable(&GPIO, (gpio_num_t) pin); // never drive high: another device may be pulling low
	}
	loopbackMode = (options & 1) != 0;
	gpio_ll_iomux_func_sel(GPIO_PIN_MUX_REG[pin], PIN_FUNC_GPIO);

	periph_module_enable(uart_periph_signal[JD_UART].module);
	uart_config_t config;
	memset(&config, 0, sizeof(config));
	config.baud_rate = 1000000;
	config.data_bits = UART_DATA_8_BITS;
	config.parity = UART_PARITY_DISABLE;
	config.stop_bits = UART_STOP_BITS_1;
	config.flow_ctrl = UART_HW_FLOWCTRL_DISABLE;
	config.source_clk = UART_SCLK_APB;
	if (ESP_OK != uart_param_config((uart_port_t) JD_UART, &config)) return false;
	uart_ll_set_tx_idle_num(jdUART, 0);
	uart_ll_set_rx_tout(jdUART, JD_RX_TIMEOUT_BITS);
	uart_ll_set_rxfifo_full_thr(jdUART, JD_RX_FULL_THRESHOLD);
	uart_ll_set_txfifo_empty_thr(jdUART, JD_TX_EMPTY_THRESHOLD);
	uart_ll_disable_intr_mask(jdUART, UART_LL_INTR_MASK);
	uart_ll_clr_intsts_mask(jdUART, UART_LL_INTR_MASK);

	cyclesPerUsec = getCpuFrequencyMhz();
	memset(&stats, 0, sizeof(stats));
	rxHead = rxTail = 0;
	framesQueued = framesTaken = 0;
	deviceCountUsed = 0;
	lastBadFrameLen = 0;
	jdPin = pin;
	gpio_ll_set_level(&GPIO, (gpio_num_t) pin, 1);
	pinToReceive();
	uart_ll_rxfifo_rst(jdUART);
	uart_ll_txfifo_rst(jdUART);

	if (ESP_OK != esp_intr_alloc(uart_periph_signal[JD_UART].irq, 0, jacdacInterrupt, NULL, &jdInterrupt)) {
		jdInterrupt = NULL;
		periph_module_disable(uart_periph_signal[JD_UART].module);
		jdPin = -1;
		return false;
	}
	lineState = JD_IDLE;
	uart_ll_clr_intsts_mask(jdUART, UART_LL_INTR_MASK); // drop anything latched while routing the pin
	uart_ll_ena_intr_mask(jdUART, UART_BRK_DET_INT_ENA);
	return true;
}

// Send

static int lineIsHigh() { return gpio_ll_get_level(&GPIO, (gpio_num_t) jdPin); }

static int startSend(int byteCount) {
	// Send the start pulse and the gap, then start the UART on the frame bytes.
	// Return false if the line went busy. Runs with interrupts off for about 75 usecs.

	portENTER_CRITICAL(&jdMux);
	if ((JD_IDLE != lineState) || !lineIsHigh() ||
		(uart_ll_get_intraw_mask(jdUART) & UART_BRK_DET_INT_ENA)) {
			portEXIT_CRITICAL(&jdMux);
			return false;
	}
	lineState = JD_TX;
	uart_ll_disable_intr_mask(jdUART, UART_LL_INTR_MASK);
	if (!loopbackMode) {
		esp_rom_gpio_connect_in_signal(GPIO_MATRIX_CONST_ONE_INPUT, RX_SIGNAL, false); // don't hear ourselves
	}
	uart_ll_rxfifo_rst(jdUART);

	gpio_ll_set_level(&GPIO, (gpio_num_t) jdPin, 0);
	gpio_ll_output_enable(&GPIO, (gpio_num_t) jdPin);
	uint32_t t = cpu_hal_get_cycle_count();
	waitCycles(t, JD_START_PULSE_USECS);
	gpio_ll_set_level(&GPIO, (gpio_num_t) jdPin, 1);
	t = cpu_hal_get_cycle_count();

	esp_rom_gpio_connect_out_signal(jdPin, TX_SIGNAL, false, false); // open drain: a TX high releases the line
	uart_ll_txfifo_rst(jdUART);
	uart_ll_clr_intsts_mask(jdUART, UART_LL_INTR_MASK);
	txNext = txFrame;
	txLeft = byteCount;
	waitCycles(t, JD_START_GAP_USECS);
	fillTxFIFO(); // the first byte starts as soon as it is in the FIFO
	portEXIT_CRITICAL(&jdMux);
	return true;
}

static int jacdacSend(uint8_t *bytes, int byteCount) {
	// Send one frame, filling in its size and CRC. Wait for the line to be idle for the frame
	// gap plus a random backoff, then for the send to finish. Return true if it was sent.

	memcpy(txFrame, bytes, byteCount); // the byte array may move during a GC
	txFrame[2] = byteCount - 12;
	uint16_t crc = jdCRC16(&txFrame[2], byteCount - 2);
	txFrame[0] = crc & 0xFF;
	txFrame[1] = crc >> 8;

	int64_t deadline = esp_timer_get_time() + JD_SEND_WAIT_USECS;
	int64_t quietSince = esp_timer_get_time();
	int quietNeeded = JD_FRAME_GAP_USECS + (esp_random() % JD_FRAME_GAP_USECS);
	int started = false;
	while (!started) {
		int64_t now = esp_timer_get_time();
		if (now > deadline) {
			stats.sendAborts++;
			return false;
		}
		if ((JD_RX == lineState) && ((now - rxLastActivity) > JD_STALE_RX_USECS)) {
			portENTER_CRITICAL(&jdMux);
			if (JD_RX == lineState) closeFrame(); // its end pulse never came
			portEXIT_CRITICAL(&jdMux);
		}
		if ((JD_IDLE != lineState) || !lineIsHigh()) {
			quietSince = now;
		} else if ((now - quietSince) >= quietNeeded) {
			started = startSend(byteCount);
			if (!started) quietSince = esp_timer_get_time();
		}
	}

	deadline = esp_timer_get_time() + JD_SEND_WAIT_USECS;
	while (JD_TX == lineState) {
		if (esp_timer_get_time() > deadline) {
			portENTER_CRITICAL(&jdMux);
			if (JD_TX == lineState) finishSend();
			portEXIT_CRITICAL(&jdMux);
			stats.sendAborts++;
			return false;
		}
	}
	return true;
}

// Primitives

static OBJ primStart(int argCount, OBJ *args) {
	if ((argCount < 1) || !isInt(args[0])) return fail(needsIntegerError);
	int pin = mapDigitalPinNum(obj2int(args[0]));
	if (pin < 0) return falseObj;
	int options = ((argCount > 1) && isInt(args[1])) ? obj2int(args[1]) : 0;
	return jacdacStart(pin, options) ? trueObj : falseObj;
}

static OBJ primStop(int argCount, OBJ *args) {
	jacdacStop();
	return falseObj;
}

static OBJ bytesToByteArray(uint8_t *bytes, int byteCount) {
	OBJ result = newObj(ByteArrayType, (byteCount + 3) / 4, falseObj);
	if (!result) return fail(insufficientMemoryError);
	memcpy((uint8_t *) &FIELD(result, 0), bytes, byteCount);
	setByteCountAdjust(result, byteCount);
	return result;
}

static OBJ primReceive(int argCount, OBJ *args) {
	// Return the next good frame as a byte array, or false if there is none.

	takeReadingFrames(); // frames holding only watched readings go into the reading table
	if (rxTail == rxHead) return falseObj;
	uint32_t pos = rxTail & (JD_RING_BYTES - 1);
	uint32_t skip = 0;
	if (0 == rxRing[pos]) { // wrap marker
		skip = JD_RING_BYTES - pos;
		pos = 0;
	}
	int frameLen = rxRing[pos];
	OBJ result = bytesToByteArray(&rxRing[pos + 1], frameLen);
	if (IS_TYPE(result, ByteArrayType)) {
		rxTail += skip + 1 + frameLen;
		framesTaken++;
	}
	return result;
}

static OBJ primLastBadFrame(int argCount, OBJ *args) {
	// Return the bytes of the most recent frame that failed its CRC or length check.

	if (lastBadFrameLen <= 0) return falseObj;
	portENTER_CRITICAL(&jdMux);
	uint8_t copy[JD_MAX_FRAME];
	int byteCount = lastBadFrameLen;
	memcpy(copy, lastBadFrame, byteCount);
	portEXIT_CRITICAL(&jdMux);
	return bytesToByteArray(copy, byteCount);
}

static OBJ primSend(int argCount, OBJ *args) {
	if ((argCount < 1) || !IS_TYPE(args[0], ByteArrayType)) return fail(needsByteArray);
	int byteCount = BYTES(args[0]);
	if ((byteCount < JD_MIN_FRAME) || (byteCount > JD_MAX_FRAME)) return fail(indexOutOfRangeError);
	if (JD_OFF == lineState) return falseObj;
	return jacdacSend((uint8_t *) &FIELD(args[0], 0), byteCount) ? trueObj : falseObj;
}

static OBJ primStats(int argCount, OBJ *args) {
	// Return the counters as a list, in the order of the JacdacStats fields.

	JacdacStats s;
	portENTER_CRITICAL(&jdMux);
	s = stats;
	portEXIT_CRITICAL(&jdMux);

	uint32_t *counters = (uint32_t *) &s;
	int count = sizeof(s) / sizeof(uint32_t);
	OBJ result = newObj(ListType, count + 1, zeroObj);
	if (!result) return fail(insufficientMemoryError);
	FIELD(result, 0) = int2obj(count);
	for (int i = 0; i < count; i++) {
		FIELD(result, i + 1) = int2obj(counters[i] & 0x3FFFFFFF);
	}
	return result;
}

static OBJ primDeviceCounts(int argCount, OBJ *args) {
	// Return a byte array of up to six 16-byte entries from the device table, starting at
	// entry 'first' (1-based): device id (8 bytes as on the wire), reports (u32), commands
	// (u32), little endian. Return false past the end.

	int first = ((argCount > 0) && isInt(args[0])) ? obj2int(args[0]) : 1;
	if ((first < 1) || (first > deviceCountUsed)) return falseObj;
	uint8_t copy[6 * sizeof(JacdacDeviceCount)];
	int count = deviceCountUsed - (first - 1);
	if (count > 6) count = 6;
	portENTER_CRITICAL(&jdMux);
	memcpy(copy, &deviceCounts[first - 1], count * sizeof(JacdacDeviceCount));
	portEXIT_CRITICAL(&jdMux);
	return bytesToByteArray(copy, count * sizeof(JacdacDeviceCount));
}

static OBJ primDebugRegs(int argCount, OBJ *args) {
	// For debugging: UART and pin routing registers as a list of integers (low 30 bits).

	#if CONFIG_IDF_TARGET_ESP32
		uint32_t clockAndMem[] = { jdUART->clk_div.val, jdUART->mem_rx_status.val };
	#else
		uint32_t clockAndMem[] = { jdUART->clkdiv.val, 0 };
	#endif
	uint32_t regs[] = {
		clockAndMem[0], jdUART->conf0.val, jdUART->conf1.val, jdUART->status.val,
		clockAndMem[1], jdUART->int_ena.val, jdUART->int_raw.val,
		GPIO.func_in_sel_cfg[RX_SIGNAL].val, (uint32_t) (jdPin >= 0 ? READ_PERI_REG(GPIO_PIN_MUX_REG[jdPin]) : 0),
		(uint32_t) lineState, (uint32_t) rxCount, (uint32_t) getApbFrequency(),
	};
	int count = sizeof(regs) / sizeof(uint32_t);
	OBJ result = newObj(ListType, count + 1, zeroObj);
	if (!result) return fail(insufficientMemoryError);
	FIELD(result, 0) = int2obj(count);
	for (int i = 0; i < count; i++) FIELD(result, i + 1) = int2obj(regs[i] & 0x3FFFFFFF);
	return result;
}

static OBJ primLineLevel(int argCount, OBJ *args) {
	// Return the level the bus pin reads now (1 is idle), or false when stopped.

	if (JD_OFF == lineState) return falseObj;
	return int2obj(lineIsHigh());
}

static PrimEntry entries[] = {
	{"start", primStart},
	{"stop", primStop},
	{"receive", primReceive},
	{"send", primSend},
	{"stats", primStats},
	{"lastBadFrame", primLastBadFrame},
	{"lineLevel", primLineLevel},
	{"deviceCounts", primDeviceCounts},
	{"debugRegs", primDebugRegs},
	{"watch", primWatch},
	{"unwatch", primUnwatch},
	{"reading", primReading},
};

void addJacdacPrims() {
	addPrimitiveSet(JacdacPrims, "jacdac", sizeof(entries) / sizeof(PrimEntry), entries);
}

#elif defined(JACDAC_USES_UARTE1) // micro:bit V2 and Calliope mini v3 (nRF52833)

// The bus shares UARTE1 with the serial primitives (UARTE0 is the IDE link); each stops the
// other. PPI starts the receiver at the rising edge that ends a start pulse and stops it at
// the end pulse (a break), so a late interrupt costs at most a frame. [jacdac:send] starts a
// frame and returns at once; the interrupt handler finishes it at ENDTX.

#include "nrf.h"

#define JD_MAX_FRAME 252 // 12-byte header plus up to 240 bytes of packets
#define JD_MIN_FRAME 16 // header plus one packet header
#define JD_RING_BYTES 2048 // received frames, each a length byte and its bytes; a power of 2
#define JD_MAX_DEVICES 64 // devices whose frames are counted one by one

#define JD_START_PULSE_USECS 13
#define JD_START_GAP_USECS 60
#define JD_END_PULSE_USECS 13
#define JD_FRAME_GAP_USECS 100 // minimum idle line before sending
#define JD_SEND_WAIT_USECS 5000 // longest a send may take before it is stopped
#define JD_STALE_RX_USECS 3000 // longer than any frame; a receive this old has lost its end
#define JD_PULSE_WAIT_USECS 20 // longest wait in the interrupt handler for an end pulse to finish
#define JD_STOP_WAIT_USECS 100 // longest wait for the UART to stop

#define JD_UART NRF_UARTE1
#define JD_UART_IRQn UARTE1_IRQn
#define JD_IRQ_PRIORITY 1 // below TIMER1 (tone, servo) and RADIO, which keep the reset priority 0
#define JD_TIMER NRF_TIMER3 // 1 MHz; CC[0] receive start, CC[1] break, CC[2] send start, CC[3..4] now
#define JD_GPIOTE_CH 7 // attachInterrupt() allocates from channel 0, startRF() uses channel 0
#define JD_PPI_START 8 // rising edge: start the receiver, and (fork) disable this channel's group
#define JD_PPI_RXSTARTED 9 // receiver started: capture the time into CC[0]
#define JD_PPI_BREAK 10 // break (end pulse): stop the receiver, and (fork) capture the time into CC[1]
#define JD_PPI_SEND 11 // CC[2] reached: start sending
#define JD_PPI_GROUP 5 // holds JD_PPI_START only, so a start pulse starts at most one receive
#define JD_PPI_MASK ((1 << JD_PPI_START) | (1 << JD_PPI_RXSTARTED) | (1 << JD_PPI_BREAK) | (1 << JD_PPI_SEND))
#define JD_DISCONNECTED 0xFFFFFFFF

enum { JD_OFF, JD_IDLE, JD_TX };

typedef struct {
	uint32_t startPulses; // receives started and ended
	uint32_t framesReceived; // good frames queued for [jacdac:receive]
	uint32_t crcErrors;
	uint32_t overruns; // good frames dropped with the queue full, plus UART overruns
	uint32_t framesSent;
	uint32_t sendAborts; // sends that found no idle line, or did not finish
	uint32_t badFrames; // no bytes, too short, or size past the bytes received
	uint32_t ringFull; // good frames dropped because the receive ring was full
	uint32_t fifoOverflows; // frames lost to a UART overrun
	uint32_t ringHighWater; // most frames waiting in the ring at once
	uint32_t loopbackGood; // loopback mode: sends whose bytes were heard back intact
	uint32_t loopbackBad; // loopback mode: sends heard back wrong (see lastBadFrame)
	uint32_t untrackedFrames; // good frames from devices past the device table
	uint32_t readingFrames; // frames [jacdac:receive] stored in the reading table
} JacdacStats;

// Interrupt latency and receive timing, for [jacdac:debugRegs].
// Latency is from the break that ends a frame to the interrupt handler, in usecs.
#define JD_LATENCY_BUCKETS 6
static const uint32_t latencyLimits[JD_LATENCY_BUCKETS - 1] = { 5, 10, 20, 50, 100 };

typedef struct {
	uint32_t latencyCounts[JD_LATENCY_BUCKETS]; // under 5, 10, 20, 50, 100 usecs, then the rest
	uint32_t maxLatency;
	uint32_t staleCloses; // receives stopped because no end pulse came
	uint32_t pulseWaitTimeouts; // end pulses still low after JD_PULSE_WAIT_USECS
	uint32_t sendsDeferred; // sends that found a receive running or not yet closed
	uint32_t maxRearm; // longest time from a break to the receiver being armed again
	uint32_t stopTimeouts; // UART stops that took longer than JD_STOP_WAIT_USECS
	uint32_t lastErrorSource; // UARTE ERRORSRC at the last frame end
	uint32_t pulsesNotLow; // start or end pulses whose line read high half way through
	uint32_t maxEndPulseDelay; // longest time from a frame's last byte to its end pulse
} JacdacTiming;

typedef struct {
	uint8_t id[8];
	uint32_t reports;
	uint32_t commands;
} JacdacDeviceCount;

static JacdacDeviceCount deviceCounts[JD_MAX_DEVICES];
static volatile int deviceCountUsed = 0;

static JacdacStats stats;
static JacdacTiming timing;

// The receiver writes into rxFrames[rxFrameIndex]; the interrupt handler copies a good frame
// into the ring as a length byte followed by the frame. A length of zero means "continue at
// the ring's start". rxHead and rxTail count bytes and only increase.
static uint8_t rxFrames[2][JD_MAX_FRAME + 4]; // room for the end pulse's NUL and a little more
static int rxFrameIndex = 0; // the buffer the receiver is armed on
static uint8_t rxRing[JD_RING_BYTES];
static volatile uint32_t rxHead = 0; // advanced by the interrupt handler
static volatile uint32_t rxTail = 0; // advanced by [jacdac:receive]
static volatile uint32_t framesQueued = 0;
static volatile uint32_t framesTaken = 0;

static int loopbackMode = false; // keep the receiver on the pin while sending, and check
static uint8_t loopbackBuf[JD_MAX_FRAME + 4]; // what it heard against what was sent

static uint8_t lastBadFrame[JD_MAX_FRAME + 4];
static int lastBadFrameLen = 0;

static uint8_t txFrame[JD_MAX_FRAME];
static uint32_t txStartTime; // when the frame being sent started
static volatile uint32_t lastLineActivity; // when the line was last seen busy, for the frame gap

static volatile int lineState = JD_OFF;

static uint32_t nrfPin; // P0 pin number
static uint32_t pinMask;
static uint32_t pinConfigInput; // PIN_CNF values: released to the pull-up,
static uint32_t pinConfigOutput; // and driving (open drain unless option 2)

static uint16_t jdCRC16(const uint8_t *p, int count) {
	// CRC-16/CCITT with initial value 0xFFFF, as Jacdac computes it over bytes 2 to the end.

	uint16_t crc = 0xFFFF;
	while (count-- > 0) {
		uint8_t x = (crc >> 8) ^ *p++;
		x ^= x >> 4;
		crc = (crc << 8) ^ (x << 12) ^ (x << 5) ^ x;
	}
	return crc;
}

static inline uint32_t timerNow() {
	// Main program only; the interrupt handler captures into CC[4].
	JD_TIMER->TASKS_CAPTURE[3] = 1;
	return JD_TIMER->CC[3];
}

static inline uint32_t timerNowISR() {
	JD_TIMER->TASKS_CAPTURE[4] = 1;
	return JD_TIMER->CC[4];
}

static inline void waitUntil(uint32_t start, uint32_t usecs) {
	while ((timerNowISR() - start) < usecs) /* wait */;
}

static inline int lineIsHigh() { return (NRF_P0->IN & pinMask) != 0; }

static inline uint32_t maskInterrupts() {
	uint32_t primask = __get_PRIMASK();
	__disable_irq();
	return primask;
}

static inline void restoreInterrupts(uint32_t primask) {
	if (!primask) __enable_irq();
}

// Receive

static void saveBadFrame(uint8_t *frame, int byteCount) {
	if (byteCount > (int) sizeof(lastBadFrame)) byteCount = sizeof(lastBadFrame);
	lastBadFrameLen = byteCount;
	memcpy(lastBadFrame, frame, byteCount);
}

static void countDevice(uint8_t *frame) {
	int i;
	for (i = 0; i < deviceCountUsed; i++) {
		if (0 == memcmp(deviceCounts[i].id, &frame[4], 8)) break;
	}
	if (i == deviceCountUsed) {
		if (i >= JD_MAX_DEVICES) {
			stats.untrackedFrames++;
			return;
		}
		memcpy(deviceCounts[i].id, &frame[4], 8);
		deviceCounts[i].reports = deviceCounts[i].commands = 0;
		deviceCountUsed = i + 1;
	}
	if (frame[3] & 1) {
		deviceCounts[i].commands++;
	} else {
		deviceCounts[i].reports++;
	}
}

static int queueFrame(uint8_t *frame, int frameLen) {
	// Copy a frame into the ring. Return false if there is no room.

	uint32_t pos = rxHead & (JD_RING_BYTES - 1);
	uint32_t skip = ((pos + 1 + frameLen) > JD_RING_BYTES) ? (JD_RING_BYTES - pos) : 0;
	if ((rxHead - rxTail) + skip + 1 + frameLen > JD_RING_BYTES) return false;
	if (skip) {
		rxRing[pos] = 0; // wrap marker
		pos = 0;
	}
	rxRing[pos] = frameLen;
	memcpy(&rxRing[pos + 1], frame, frameLen);
	rxHead += skip + 1 + frameLen;
	framesQueued++;
	uint32_t waiting = framesQueued - framesTaken;
	if (waiting > stats.ringHighWater) stats.ringHighWater = waiting;
	return true;
}

static void checkFrame(uint8_t *frame, int rxCount, uint32_t errors) {
	int frameLen = frame[2] + 12;

	if (errors & UARTE_ERRORSRC_OVERRUN_Msk) {
		stats.overruns++;
		stats.fifoOverflows++;
		saveBadFrame(frame, rxCount);
	} else if ((rxCount < JD_MIN_FRAME) || (frameLen > rxCount) || (frameLen > JD_MAX_FRAME)) {
		stats.badFrames++;
		saveBadFrame(frame, rxCount);
	} else if (jdCRC16(&frame[2], frameLen - 2) != (frame[0] | (frame[1] << 8))) {
		stats.crcErrors++;
		saveBadFrame(frame, rxCount);
	} else {
		countDevice(frame);
		if (queueFrame(frame, frameLen)) {
			stats.framesReceived++;
		} else {
			stats.overruns++;
			stats.ringFull++;
		}
	}
}

static void armReceiver() {
	// Ready the receiver for the next start pulse. The line must be high, or the rising edge
	// of the pulse now on it would start a receive. The UART must be stopped.

	JD_UART->EVENTS_RXSTARTED = 0;
	JD_UART->EVENTS_ENDRX = 0;
	JD_UART->EVENTS_RXTO = 0;
	JD_UART->EVENTS_ERROR = 0;
	JD_UART->ERRORSRC = JD_UART->ERRORSRC; // write 1s to clear
	JD_UART->RXD.PTR = (uint32_t) rxFrames[rxFrameIndex];
	JD_UART->RXD.MAXCNT = sizeof(rxFrames[0]);
	NRF_GPIOTE->EVENTS_IN[JD_GPIOTE_CH] = 0;
	NRF_PPI->TASKS_CHG[JD_PPI_GROUP].EN = 1;
}

static void pinToReceive() {
	// Release the line to the pull-up, give it to the UART receiver and the edge detector,
	// and arm the receiver.

	NRF_P0->PIN_CNF[nrfPin] = pinConfigInput;
	uint32_t t = timerNowISR();
	while (!lineIsHigh() && ((timerNowISR() - t) < JD_PULSE_WAIT_USECS)) {
		// let the pull-up raise the line, so its rising edge does not start a receive
	}
	JD_UART->ENABLE = UARTE_ENABLE_ENABLE_Disabled; // also empties the receive FIFO
	JD_UART->PSEL.TXD = JD_DISCONNECTED;
	JD_UART->PSEL.RXD = nrfPin;
	JD_UART->ENABLE = UARTE_ENABLE_ENABLE_Enabled;
	NRF_GPIOTE->CONFIG[JD_GPIOTE_CH] =
		(GPIOTE_CONFIG_MODE_Event << GPIOTE_CONFIG_MODE_Pos) |
		(nrfPin << GPIOTE_CONFIG_PSEL_Pos) |
		(GPIOTE_CONFIG_POLARITY_LoToHi << GPIOTE_CONFIG_POLARITY_Pos);
	armReceiver();
}

static void receiveEnded() {
	// Called when the receiver has stopped: after a break (through PPI) or a stale receive.
	// Re-arm on the other buffer before checking this frame, since the next start pulse can
	// come about 110 usecs after this frame's end pulse.

	uint32_t now = timerNowISR();
	uint32_t errors = JD_UART->ERRORSRC;
	int rxCount = JD_UART->RXD.AMOUNT;
	int byBreak = JD_UART->EVENTS_ERROR != 0; // if so, CC[1] holds the break's time
	uint8_t *frame = rxFrames[rxFrameIndex];

	// Wait out the end pulse, so its rising edge does not start a receive.
	while (!lineIsHigh()) {
		if ((timerNowISR() - now) > JD_PULSE_WAIT_USECS) {
			timing.pulseWaitTimeouts++; // someone else's start pulse, or a stuck line
			break;
		}
	}
	JD_UART->ENABLE = UARTE_ENABLE_ENABLE_Disabled; // empty the receive FIFO (the break's NUL)
	JD_UART->ENABLE = UARTE_ENABLE_ENABLE_Enabled;
	rxFrameIndex ^= 1;
	armReceiver();
	lastLineActivity = timerNowISR();

	timing.lastErrorSource = errors;
	if (byBreak) {
		uint32_t latency = now - JD_TIMER->CC[1];
		int i = 0;
		while ((i < (JD_LATENCY_BUCKETS - 1)) && (latency >= latencyLimits[i])) i++;
		timing.latencyCounts[i]++;
		if (latency > timing.maxLatency) timing.maxLatency = latency;
		uint32_t rearm = lastLineActivity - JD_TIMER->CC[1];
		if (rearm > timing.maxRearm) timing.maxRearm = rearm;
	}
	stats.startPulses++;
	checkFrame(frame, rxCount, errors);
}

static void finishSend(); // below

extern "C" int jacdacUARTInterrupt() {
	// Called by UARTE1_IRQHandler (serialPrims.cpp). Return false if the bus is not running,
	// so the serial primitives handle the interrupt.

	if (JD_OFF == lineState) return false;
	if (JD_TX == lineState) {
		if (JD_UART->EVENTS_ENDTX) finishSend(); // also stops the loopback receive
		return true;
	}
	if (JD_UART->EVENTS_RXTO) {
		JD_UART->EVENTS_RXTO = 0;
		receiveEnded();
	}
	return true;
}

static int receiving() {
	// Return true if a receive has started and not yet been closed.

	return JD_UART->EVENTS_RXSTARTED && !JD_UART->EVENTS_RXTO;
}

static void stopStaleReceive() {
	// A receive that has run longer than any frame lost its end pulse: stop it, and the
	// interrupt handler closes it.

	uint32_t primask = maskInterrupts();
	if ((JD_IDLE == lineState) && receiving() &&
		((timerNow() - JD_TIMER->CC[0]) > JD_STALE_RX_USECS)) {
			JD_UART->TASKS_STOPRX = 1;
			timing.staleCloses++;
	}
	restoreInterrupts(primask);
}

// Send

static int waitForEvent(volatile uint32_t *event, uint32_t usecs) {
	uint32_t start = timerNowISR();
	while (!*event) {
		if ((timerNowISR() - start) > usecs) {
			timing.stopTimeouts++;
			return false;
		}
	}
	return true;
}

static void checkLoopback() {
	// Loopback mode: the receiver ran during the send. Look for the sent bytes in what it heard.

	int n = JD_UART->RXD.AMOUNT;
	int sent = txFrame[2] + 12;
	for (int i = 0; (i + sent) <= n; i++) {
		if (0 == memcmp(&loopbackBuf[i], txFrame, sent)) {
			stats.loopbackGood++;
			return;
		}
	}
	stats.loopbackBad++;
	saveBadFrame(loopbackBuf, n);
}

static int startSend(int byteCount) {
	// Send the start pulse, then hand the pin to the UART, which starts sending (through PPI)
	// when the gap after the pulse is over. Return false if the line went busy.
	// Interrupts are off for the start pulse only, about 15 usecs.

	uint32_t primask = maskInterrupts();
	NRF_PPI->TASKS_CHG[JD_PPI_GROUP].DIS = 1; // stop listening for start pulses
	if ((JD_IDLE != lineState) || receiving() || !lineIsHigh() || NRF_GPIOTE->EVENTS_IN[JD_GPIOTE_CH]) {
		if (!JD_UART->EVENTS_RXSTARTED) {
			if (NRF_GPIOTE->EVENTS_IN[JD_GPIOTE_CH]) {
				JD_UART->TASKS_STARTRX = 1; // a pulse ended just after we stopped listening
			} else {
				NRF_PPI->TASKS_CHG[JD_PPI_GROUP].EN = 1; // still idle: listen again
			}
		} else {
			timing.sendsDeferred++;
		}
		restoreInterrupts(primask);
		return false;
	}
	lineState = JD_TX;
	NRF_GPIOTE->CONFIG[JD_GPIOTE_CH] = 0; // an edge detector holds its pin as an input
	JD_UART->ENABLE = UARTE_ENABLE_ENABLE_Disabled; // so does an enabled UART

	NRF_P0->OUTCLR = pinMask;
	NRF_P0->PIN_CNF[nrfPin] = pinConfigOutput; // start pulse
	uint32_t t = timerNowISR();
	waitUntil(t, JD_START_PULSE_USECS / 2);
	if (lineIsHigh()) timing.pulsesNotLow++;
	waitUntil(t, JD_START_PULSE_USECS);
	NRF_P0->OUTSET = pinMask;
	t = timerNowISR();

	JD_UART->ENABLE = UARTE_ENABLE_ENABLE_Disabled; // pins may only change while disabled
	JD_UART->PSEL.TXD = nrfPin;
	JD_UART->PSEL.RXD = loopbackMode ? nrfPin : JD_DISCONNECTED;
	JD_UART->ENABLE = UARTE_ENABLE_ENABLE_Enabled;
	JD_UART->TXD.PTR = (uint32_t) txFrame;
	JD_UART->TXD.MAXCNT = byteCount;
	JD_UART->EVENTS_ENDTX = 0;
	JD_UART->EVENTS_TXSTARTED = 0;
	JD_UART->EVENTS_TXSTOPPED = 0;
	if (loopbackMode) {
		JD_UART->EVENTS_RXTO = 0;
		JD_UART->ERRORSRC = JD_UART->ERRORSRC;
		JD_UART->RXD.PTR = (uint32_t) loopbackBuf;
		JD_UART->RXD.MAXCNT = sizeof(loopbackBuf);
		JD_UART->TASKS_STARTRX = 1;
	}
	JD_TIMER->EVENTS_COMPARE[2] = 0;
	JD_TIMER->CC[2] = t + JD_START_GAP_USECS;
	NRF_PPI->CHENSET = (1 << JD_PPI_SEND);
	txStartTime = t;
	JD_UART->INTENCLR = UARTE_INTENCLR_RXTO_Msk; // a loopback receive is closed by finishSend
	JD_UART->INTENSET = UARTE_INTENSET_ENDTX_Msk; // the interrupt handler finishes the send
	restoreInterrupts(primask);
	return true;
}

static void finishSend() {
	// Stop the UART, send the end pulse and return the pin to receiving. Called by the
	// interrupt handler at ENDTX, or by jacdacSend for a send that never finished.
	// Interrupts are off for the end pulse, about 15 usecs.

	uint32_t primask = maskInterrupts();
	uint32_t t;
	if (JD_TX != lineState) { // already finished
		restoreInterrupts(primask);
		return;
	}
	if (JD_UART->EVENTS_ENDTX) {
		stats.framesSent++;
		// The last byte went out at about start + gap + 10 bits per byte at 1 Mbaud.
		uint32_t delay = timerNowISR() - (txStartTime + JD_START_GAP_USECS + (10 * (txFrame[2] + 12)));
		if (((int32_t) delay > 0) && (delay > timing.maxEndPulseDelay)) timing.maxEndPulseDelay = delay;
	}
	JD_UART->INTENCLR = UARTE_INTENCLR_ENDTX_Msk;
	JD_UART->EVENTS_ENDTX = 0;
	NRF_PPI->CHENCLR = (1 << JD_PPI_SEND);
	JD_UART->TASKS_STOPTX = 1;
	waitForEvent(&JD_UART->EVENTS_TXSTOPPED, JD_STOP_WAIT_USECS);
	if (loopbackMode) {
		JD_UART->TASKS_STOPRX = 1;
		if (waitForEvent(&JD_UART->EVENTS_RXTO, JD_STOP_WAIT_USECS)) checkLoopback();
		JD_UART->EVENTS_RXTO = 0;
	}
	NRF_P0->OUTCLR = pinMask; // the end pulse starts when the UART lets go of the pin
	JD_UART->ENABLE = UARTE_ENABLE_ENABLE_Disabled;
	t = timerNowISR();
	waitUntil(t, JD_END_PULSE_USECS / 2);
	if (lineIsHigh()) timing.pulsesNotLow++;
	waitUntil(t, JD_END_PULSE_USECS);
	NRF_P0->OUTSET = pinMask;
	lineState = JD_IDLE;
	pinToReceive();
	lastLineActivity = timerNowISR();
	JD_UART->INTENSET = UARTE_INTENSET_RXTO_Msk;
	restoreInterrupts(primask);
}

static int jacdacSend(uint8_t *bytes, int byteCount) {
	// Start sending one frame, filling in its size and CRC, and return true; the interrupt
	// handler finishes it. Return false at once if the last frame is still going out, the line
	// is busy, or it has not been quiet for the frame gap plus a random backoff.

	if (JD_TX == lineState) {
		if ((timerNow() - txStartTime) > JD_SEND_WAIT_USECS) { // ENDTX never came
			finishSend();
			stats.sendAborts++;
		}
		return false;
	}
	stopStaleReceive();
	uint32_t now = timerNow();
	if ((JD_IDLE != lineState) || receiving() || !lineIsHigh()) {
		lastLineActivity = timerNow(); // not now: the interrupt handler may have set a later time
		return false;
	}
	uint32_t quietNeeded = JD_FRAME_GAP_USECS + (rand() % JD_FRAME_GAP_USECS);
	if ((now - lastLineActivity) < quietNeeded) return false;

	memcpy(txFrame, bytes, byteCount); // the byte array may move during a GC
	txFrame[2] = byteCount - 12;
	uint16_t crc = jdCRC16(&txFrame[2], byteCount - 2);
	txFrame[0] = crc & 0xFF;
	txFrame[1] = crc >> 8;
	if (!startSend(byteCount)) {
		lastLineActivity = timerNow();
		return false;
	}
	return true;
}

// Start and stop

#if defined(BLE_IDE)
// The BLE framework counts crystal clock requests (wiring.c); NimBLE makes them around radio use.
extern "C" int hw_clock_hfxo_request(void);
extern "C" int hw_clock_hfxo_release(void);
static bool hfxoHeld = false;
#endif

static void jacdacStop() {
	#if defined(BLE_IDE)
	if (hfxoHeld) {
		hw_clock_hfxo_release();
		hfxoHeld = false;
	}
	#endif
	if (JD_OFF == lineState) return;
	uint32_t primask = maskInterrupts();
	NRF_PPI->CHENCLR = JD_PPI_MASK;
	NRF_PPI->TASKS_CHG[JD_PPI_GROUP].DIS = 1;
	JD_UART->INTENCLR = 0xFFFFFFFF;
	NVIC_DisableIRQ(JD_UART_IRQn);
	if (JD_TX == lineState) { // a frame is still going out; it is cut short
		JD_UART->EVENTS_TXSTOPPED = 0;
		JD_UART->TASKS_STOPTX = 1;
		waitForEvent(&JD_UART->EVENTS_TXSTOPPED, JD_STOP_WAIT_USECS);
	}
	if (receiving()) {
		JD_UART->TASKS_STOPRX = 1;
		waitForEvent(&JD_UART->EVENTS_RXTO, JD_STOP_WAIT_USECS);
	}
	JD_UART->ENABLE = UARTE_ENABLE_ENABLE_Disabled;
	JD_UART->PSEL.TXD = JD_DISCONNECTED;
	JD_UART->PSEL.RXD = JD_DISCONNECTED;
	NVIC_ClearPendingIRQ(JD_UART_IRQn);
	NRF_GPIOTE->CONFIG[JD_GPIOTE_CH] = 0;
	JD_TIMER->TASKS_STOP = 1;
	NRF_P0->OUTCLR = pinMask; // a later pinMode(OUTPUT) must not drive high first
	NRF_P0->PIN_CNF[nrfPin] = pinConfigInput;
	lineState = JD_OFF;
	restoreInterrupts(primask);
}

extern "C" void jacdacReleaseUART() {
	// Called by the serial primitives before they take UARTE1.

	jacdacStop();
}

static int jacdacStart(int pin, int options) {
	// Options (bits): 1 = loopback check of every send, 2 = drive the line push-pull when
	// sending instead of open drain.

	jacdacStop();
	uint32_t p0Pin = g_ADigitalPinMap[pin];
	if (p0Pin > 31) return false; // P0 pins only
	if (JD_UART->ENABLE != UARTE_ENABLE_ENABLE_Disabled) return false; // the serial port is open
	if (NRF_GPIOTE->CONFIG[JD_GPIOTE_CH] & GPIOTE_CONFIG_MODE_Msk) return false; // channel in use

	// 1 Mbaud needs the crystal; the internal oscillator is less accurate. In the BLE build
	// NimBLE stops the crystal when its own requests end, so hold a request of ours while the
	// bus runs. Otherwise it is left running, since the radio uses it too.
	#if defined(BLE_IDE)
	if (!hfxoHeld) {
		hw_clock_hfxo_request();
		hfxoHeld = true;
	}
	#endif
	if (!(NRF_CLOCK->HFCLKSTAT & CLOCK_HFCLKSTAT_SRC_Msk)) {
		NRF_CLOCK->EVENTS_HFCLKSTARTED = 0;
		NRF_CLOCK->TASKS_HFCLKSTART = 1;
		uint32_t t = microsecs();
		while (!NRF_CLOCK->EVENTS_HFCLKSTARTED && ((microsecs() - t) < 2000)) /* wait */;
	}

	setPinMode(pin, INPUT); // the pin-reset on stop leaves INPUT pins alone
	nrfPin = p0Pin;
	pinMask = 1 << nrfPin;
	pinConfigInput =
		(GPIO_PIN_CNF_DIR_Input << GPIO_PIN_CNF_DIR_Pos) |
		(GPIO_PIN_CNF_INPUT_Connect << GPIO_PIN_CNF_INPUT_Pos) |
		(GPIO_PIN_CNF_PULL_Pullup << GPIO_PIN_CNF_PULL_Pos);
	pinConfigOutput = pinConfigInput |
		(GPIO_PIN_CNF_DIR_Output << GPIO_PIN_CNF_DIR_Pos) |
		(((options & 2) ? GPIO_PIN_CNF_DRIVE_S0S1 : GPIO_PIN_CNF_DRIVE_S0D1) << GPIO_PIN_CNF_DRIVE_Pos);
	loopbackMode = (options & 1) != 0;
	NRF_P0->OUTSET = pinMask;

	memset(&stats, 0, sizeof(stats));
	memset(&timing, 0, sizeof(timing));
	rxHead = rxTail = 0;
	framesQueued = framesTaken = 0;
	deviceCountUsed = 0;
	lastBadFrameLen = 0;

	JD_TIMER->TASKS_STOP = 1;
	JD_TIMER->MODE = TIMER_MODE_MODE_Timer;
	JD_TIMER->BITMODE = TIMER_BITMODE_BITMODE_32Bit;
	JD_TIMER->PRESCALER = 4; // 1 MHz (16 MHz / 2^4)
	JD_TIMER->SHORTS = 0;
	JD_TIMER->INTENCLR = 0xFFFFFFFF;
	JD_TIMER->TASKS_CLEAR = 1;
	JD_TIMER->TASKS_START = 1;

	JD_UART->INTENCLR = 0xFFFFFFFF;
	JD_UART->CONFIG = 0; // 8 bits, no parity, one stop bit, no flow control
	JD_UART->BAUDRATE = UARTE_BAUDRATE_BAUDRATE_Baud1M;
	JD_UART->PSEL.RTS = JD_DISCONNECTED;
	JD_UART->PSEL.CTS = JD_DISCONNECTED;

	NRF_PPI->CHENCLR = JD_PPI_MASK;
	NRF_PPI->CH[JD_PPI_START].EEP = (uint32_t) &NRF_GPIOTE->EVENTS_IN[JD_GPIOTE_CH];
	NRF_PPI->CH[JD_PPI_START].TEP = (uint32_t) &JD_UART->TASKS_STARTRX;
	NRF_PPI->FORK[JD_PPI_START].TEP = (uint32_t) &NRF_PPI->TASKS_CHG[JD_PPI_GROUP].DIS;
	NRF_PPI->CHG[JD_PPI_GROUP] = (1 << JD_PPI_START);
	NRF_PPI->CH[JD_PPI_RXSTARTED].EEP = (uint32_t) &JD_UART->EVENTS_RXSTARTED;
	NRF_PPI->CH[JD_PPI_RXSTARTED].TEP = (uint32_t) &JD_TIMER->TASKS_CAPTURE[0];
	NRF_PPI->FORK[JD_PPI_RXSTARTED].TEP = 0;
	NRF_PPI->CH[JD_PPI_BREAK].EEP = (uint32_t) &JD_UART->EVENTS_ERROR;
	NRF_PPI->CH[JD_PPI_BREAK].TEP = (uint32_t) &JD_UART->TASKS_STOPRX;
	NRF_PPI->FORK[JD_PPI_BREAK].TEP = (uint32_t) &JD_TIMER->TASKS_CAPTURE[1];
	NRF_PPI->CH[JD_PPI_SEND].EEP = (uint32_t) &JD_TIMER->EVENTS_COMPARE[2];
	NRF_PPI->CH[JD_PPI_SEND].TEP = (uint32_t) &JD_UART->TASKS_STARTTX;
	NRF_PPI->FORK[JD_PPI_SEND].TEP = 0;
	NRF_PPI->CHENSET = (1 << JD_PPI_RXSTARTED) | (1 << JD_PPI_BREAK);

	NVIC_DisableIRQ(JD_UART_IRQn);
	NVIC_ClearPendingIRQ(JD_UART_IRQn);
	NVIC_SetPriority(JD_UART_IRQn, JD_IRQ_PRIORITY); // Uart::begin() sets 3

	uint32_t primask = maskInterrupts();
	lineState = JD_IDLE;
	pinToReceive();
	lastLineActivity = timerNowISR();
	JD_UART->INTENSET = UARTE_INTENSET_RXTO_Msk;
	restoreInterrupts(primask);
	NVIC_EnableIRQ(JD_UART_IRQn);
	return true;
}

// Primitives

static OBJ primStart(int argCount, OBJ *args) {
	if ((argCount < 1) || !isInt(args[0])) return fail(needsIntegerError);
	int pin = mapDigitalPinNum(obj2int(args[0]));
	if (pin < 0) return falseObj;
	int options = ((argCount > 1) && isInt(args[1])) ? obj2int(args[1]) : 0;
	return jacdacStart(pin, options) ? trueObj : falseObj;
}

static OBJ primStop(int argCount, OBJ *args) {
	jacdacStop();
	return falseObj;
}

static OBJ bytesToByteArray(uint8_t *bytes, int byteCount) {
	OBJ result = newObj(ByteArrayType, (byteCount + 3) / 4, falseObj);
	if (!result) return fail(insufficientMemoryError);
	memcpy((uint8_t *) &FIELD(result, 0), bytes, byteCount);
	setByteCountAdjust(result, byteCount);
	return result;
}

static OBJ primReceive(int argCount, OBJ *args) {
	// Return the next good frame as a byte array, or false if there is none.

	if (JD_IDLE == lineState) stopStaleReceive();
	takeReadingFrames(); // frames holding only watched readings go into the reading table
	if (rxTail == rxHead) return falseObj;
	uint32_t pos = rxTail & (JD_RING_BYTES - 1);
	uint32_t skip = 0;
	if (0 == rxRing[pos]) { // wrap marker
		skip = JD_RING_BYTES - pos;
		pos = 0;
	}
	int frameLen = rxRing[pos];
	OBJ result = bytesToByteArray(&rxRing[pos + 1], frameLen);
	if (IS_TYPE(result, ByteArrayType)) {
		rxTail += skip + 1 + frameLen;
		framesTaken++;
	}
	return result;
}

static OBJ primLastBadFrame(int argCount, OBJ *args) {
	// Return the bytes of the most recent frame that failed its CRC or length check.

	if (lastBadFrameLen <= 0) return falseObj;
	uint8_t copy[sizeof(lastBadFrame)];
	uint32_t primask = maskInterrupts();
	int byteCount = lastBadFrameLen;
	memcpy(copy, lastBadFrame, byteCount);
	restoreInterrupts(primask);
	return bytesToByteArray(copy, byteCount);
}

static OBJ primSend(int argCount, OBJ *args) {
	if ((argCount < 1) || !IS_TYPE(args[0], ByteArrayType)) return fail(needsByteArray);
	int byteCount = BYTES(args[0]);
	if ((byteCount < JD_MIN_FRAME) || (byteCount > JD_MAX_FRAME)) return fail(indexOutOfRangeError);
	if (JD_OFF == lineState) return falseObj;
	return jacdacSend((uint8_t *) &FIELD(args[0], 0), byteCount) ? trueObj : falseObj;
}

static OBJ countersToList(uint32_t *counters, int count) {
	OBJ result = newObj(ListType, count + 1, zeroObj);
	if (!result) return fail(insufficientMemoryError);
	FIELD(result, 0) = int2obj(count);
	for (int i = 0; i < count; i++) {
		FIELD(result, i + 1) = int2obj(counters[i] & 0x3FFFFFFF);
	}
	return result;
}

static OBJ primStats(int argCount, OBJ *args) {
	// Return the counters as a list, in the order of the JacdacStats fields.

	JacdacStats s;
	uint32_t primask = maskInterrupts();
	s = stats;
	restoreInterrupts(primask);
	return countersToList((uint32_t *) &s, sizeof(s) / sizeof(uint32_t));
}

static OBJ primDeviceCounts(int argCount, OBJ *args) {
	// Return a byte array of up to six 16-byte entries from the device table, starting at
	// entry 'first' (1-based): device id (8 bytes as on the wire), reports (u32), commands
	// (u32), little endian. Return false past the end.

	int first = ((argCount > 0) && isInt(args[0])) ? obj2int(args[0]) : 1;
	if ((first < 1) || (first > deviceCountUsed)) return falseObj;
	uint8_t copy[6 * sizeof(JacdacDeviceCount)];
	int count = deviceCountUsed - (first - 1);
	if (count > 6) count = 6;
	uint32_t primask = maskInterrupts();
	memcpy(copy, &deviceCounts[first - 1], count * sizeof(JacdacDeviceCount));
	restoreInterrupts(primask);
	return bytesToByteArray(copy, count * sizeof(JacdacDeviceCount));
}

static OBJ primDebugRegs(int argCount, OBJ *args) {
	// For debugging: the JacdacTiming counters, then UART, edge detector, PPI and clock
	// registers, as a list of integers (low 30 bits).

	uint32_t regs[sizeof(JacdacTiming) / sizeof(uint32_t) + 9];
	uint32_t primask = maskInterrupts();
	memcpy(regs, &timing, sizeof(timing));
	restoreInterrupts(primask);
	uint32_t *r = &regs[sizeof(JacdacTiming) / sizeof(uint32_t)];
	r[0] = JD_UART->ENABLE;
	r[1] = JD_UART->PSEL.RXD;
	r[2] = JD_UART->PSEL.TXD;
	r[3] = JD_UART->INTEN;
	r[4] = NRF_GPIOTE->CONFIG[JD_GPIOTE_CH];
	r[5] = (NRF_PPI->CHEN & JD_PPI_MASK) >> JD_PPI_START;
	r[6] = NRF_CLOCK->HFCLKSTAT;
	r[7] = lineState;
	r[8] = receiving();
	return countersToList(regs, sizeof(regs) / sizeof(uint32_t));
}

static OBJ primLineLevel(int argCount, OBJ *args) {
	// Return the level the bus pin reads now (1 is idle), or false when stopped.

	if (JD_OFF == lineState) return falseObj;
	return int2obj(lineIsHigh());
}

static PrimEntry entries[] = {
	{"start", primStart},
	{"stop", primStop},
	{"receive", primReceive},
	{"send", primSend},
	{"stats", primStats},
	{"lastBadFrame", primLastBadFrame},
	{"lineLevel", primLineLevel},
	{"deviceCounts", primDeviceCounts},
	{"debugRegs", primDebugRegs},
	{"watch", primWatch},
	{"unwatch", primUnwatch},
	{"reading", primReading},
};

void addJacdacPrims() {
	addPrimitiveSet(JacdacPrims, "jacdac", sizeof(entries) / sizeof(PrimEntry), entries);
}

#else // no Jacdac support on this board

static PrimEntry noPrimEntries[] = { };

void addJacdacPrims() {
	addPrimitiveSet(JacdacPrims, "jacdac", 0, noPrimEntries);
}

void resetJacdacReadings() { }

#endif

#if HAS_JACDAC || defined(JACDAC_USES_UARTE1)

// Reading table, shared by both board families. The library watches the services it keeps
// streaming, and [jacdac:receive] stores their readings (register 0x101 reports) here instead
// of returning a frame for each one, so a fast sensor costs no MicroBlocks code per reading.

#define JD_MAX_WATCHED 16

typedef struct {
	uint32_t key; // device id bytes 1-4 with the top two bits dropped, as the library keys devices
	uint32_t count; // readings stored since watched
	uint32_t msecs; // when the latest reading was stored, on the clock of the millisecs block
	uint8_t service; // service index; 0 marks a free entry
	uint8_t byteCount;
	uint8_t bytes[12]; // room for three 32-bit values, such as a gyroscope's x, y and z
} JacdacReading;

static JacdacReading readings[JD_MAX_WATCHED];

void resetJacdacReadings() {
	// Called when all tasks stop, so a program never inherits the entries of an earlier one.

	memset(readings, 0, sizeof(readings));
}

static int watchedIndex(uint32_t key, int service) {
	if (service < 1) return -1;
	for (int i = 0; i < JD_MAX_WATCHED; i++) {
		if ((readings[i].service == service) && (readings[i].key == key)) return i;
	}
	return -1;
}

static int takeReadings(uint8_t *frame, int frameLen) {
	// If this frame is a report whose packets are all readings of watched services, store
	// them and return true. Otherwise return false and leave the frame to the library.

	if (frame[3] & 1) return false; // a command
	uint32_t key = frame[4] | (frame[5] << 8) | (frame[6] << 16) | ((frame[7] & 63) << 24);
	int end = 12 + frame[2];
	if ((end < 16) || (end > frameLen)) return false; // no packets, or size past the bytes
	uint32_t now = (uint32_t) (totalMicrosecs() / 1000);
	for (int pass = 0; pass < 2; pass++) { // check every packet before storing any
		for (int p = 12; (p + 4) <= end; p += (frame[p] + 7) & ~3) {
			int byteCount = frame[p];
			int i = watchedIndex(key, frame[p + 1]);
			if (0 == pass) {
				if ((i < 0) || (frame[p + 2] != 0x01) || (frame[p + 3] != 0x11)) return false;
				// the library decodes 1, 2, or 4 and more bytes
				if ((byteCount == 0) || (byteCount == 3) || ((p + 4 + byteCount) > end)) return false;
			} else {
				if (byteCount > (int) sizeof(readings[i].bytes)) byteCount = sizeof(readings[i].bytes);
				memcpy(readings[i].bytes, &frame[p + 4], byteCount);
				readings[i].byteCount = byteCount;
				readings[i].msecs = now;
				readings[i].count++;
			}
		}
	}
	return true;
}

static void takeReadingFrames() {
	// Store the frames at the front of the receive ring that hold only watched readings.

	while (rxTail != rxHead) {
		uint32_t pos = rxTail & (JD_RING_BYTES - 1);
		uint32_t skip = 0;
		if (0 == rxRing[pos]) { // wrap marker
			skip = JD_RING_BYTES - pos;
			pos = 0;
		}
		int frameLen = rxRing[pos];
		if (!takeReadings(&rxRing[pos + 1], frameLen)) return;
		rxTail += skip + 1 + frameLen;
		framesTaken++;
		stats.readingFrames++;
	}
}

static OBJ primWatch(int argCount, OBJ *args) {
	// Store the readings of a device's service in the table from now on. Return its entry
	// number, or false if the table is full. Watching it again returns the same entry.

	if ((argCount < 2) || !isInt(args[0]) || !isInt(args[1])) return fail(needsIntegerError);
	uint32_t key = obj2int(args[0]);
	int service = obj2int(args[1]);
	if ((service < 1) || (service > 62)) return fail(indexOutOfRangeError);
	int i = watchedIndex(key, service);
	if (i < 0) {
		for (i = 0; (i < JD_MAX_WATCHED) && readings[i].service; i++) /* find a free entry */;
		if (JD_MAX_WATCHED == i) return falseObj;
		memset(&readings[i], 0, sizeof(JacdacReading));
		readings[i].key = key;
		readings[i].service = service;
	}
	return int2obj(i + 1);
}

static OBJ primUnwatch(int argCount, OBJ *args) {
	// Free a table entry, or every entry if none is given.

	if (argCount < 1) {
		resetJacdacReadings();
	} else if (isInt(args[0])) {
		int i = obj2int(args[0]) - 1;
		if ((i >= 0) && (i < JD_MAX_WATCHED)) readings[i].service = 0;
	}
	return falseObj;
}

static OBJ primReading(int argCount, OBJ *args) {
	// Return a list of the number of readings stored, the millisecs time of the latest one
	// and its payload bytes. Return false if the entry is free, has no reading yet, or
	// still has the number of readings given as the optional second argument.

	if ((argCount < 1) || !isInt(args[0])) return fail(needsIntegerError);
	int i = obj2int(args[0]) - 1;
	if ((i < 0) || (i >= JD_MAX_WATCHED) || !readings[i].service) return falseObj;
	uint32_t seen = ((argCount > 1) && isInt(args[1])) ? obj2int(args[1]) : 0;
	if ((readings[i].count & 0x3FFFFFFF) == seen) return falseObj;
	tempGCRoot = newObj(ListType, 4, zeroObj); // use tempGCRoot in case of GC
	if (!tempGCRoot) return fail(insufficientMemoryError);
	FIELD(tempGCRoot, 0) = int2obj(3);
	FIELD(tempGCRoot, 1) = int2obj(readings[i].count & 0x3FFFFFFF);
	FIELD(tempGCRoot, 2) = int2obj(readings[i].msecs & 0x3FFFFFFF);
	OBJ bytes = bytesToByteArray(readings[i].bytes, readings[i].byteCount);
	FIELD(tempGCRoot, 3) = bytes;
	return tempGCRoot;
}

#endif
