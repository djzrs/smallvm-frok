// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
//
// Copyright 2026 John Maloney and Bernat Romagosa

// mb-editor.js - MicroBlocks top-level editor.

/* global MB_BlockSearchBox, ColorSlotPickerMorph, MB_Files, MB_FilePicker, MB_LibraryImportDialog, MB_LibraryInfoDialog, MB_Module, MB_Parser, MB_Specs, MB_Project, Color, Point, BlockMorph, ReporterBlockMorph, ScriptsMorph, ScrollFrameMorph, StringMorph, HatBlockMorph, SpeechBubbleMorph, TextMorph, ZOOM, world, askChrome, blockScale, detect, chromeDrawnMenu, chromeMenuFor, clipboardText, cropTransparent, errorFrame, errorSite, fireIDEEvent, fixEmbeddedQuotes, fixedCallArgs, forEachExpression, htmlText, isMobile, isReportableError, localized, readMBClipboard, setClipboardBuffer, storeIDEProperty, uniqueNameNotIn, waitMSecs */

class MB_Editor {
	constructor() {
		this.palette = null;
		this.scripts = null;
		this.project = new MB_Project();
		this.codeManager = new MB_CodeManager(this.project);
		MB_connection.setCodeManager(this.codeManager); // so chunk CRCs from the board reach it
		this.readFromBoard = false;
		this.ideVersion = '0.0.0'; // GP's default until the version file is read (MicroBlocksRuntime.gp:1100)
		this.isPilot = false; // set by readVersionFile
		this.latestVmVersion = 0; // GP's default until the version file is read (MicroBlocksRuntime.gp:1101)
		this.versionReader = null; // the read, once started
		this.projectName = null; // the file name a save should use
		this.lastProjectFolder = 'Examples'; // where the file picker opens
		this.lastLibraryFolder = 'Libraries'; // and where it opens for a library
		this.runningChunks = new Map(); // used for block highlighting
		this.stoppingHighlights = new Map(); // block -> steps until its highlight goes
		this.resultBubbles = new Map(); // block -> the bubble showing its value
		this.blockForResultImage = null; // the script to save a picture of when its result arrives
		this.chunkErrorListeners = []; // called with each decoded board error
		// Turns the board's four location bytes into a site, called with the bytes
		// and then the message's own chunk id; the chunk the fault is in is the
		// low byte of the location. Null sends every error to the task's chunk.
		this.errorDecoder = (location, chunkID) => this.decodeErrorLocation(location, chunkID);
		this.saveNeeded = false; // the scripts changed since the last step
		this.exportedScriptScale = 0.65; // block scale of a script picture, set by the chrome
		this.lastTransferPercent = null; // the last transfer percentage sent to the chrome
		this.transferSpinner = null; // the file transfer spinner showing, with its title
		this.spinnerShowing = false; // the chrome is showing the spinner this port raised
		this.unsavedEdits = false; // the project changed since it was last opened or saved
		this.category = null; // the selected palette category, or null while a library is
		this.library = null; // the selected library's name, or null while a category is
		this.paletteY = 0; // where the next block goes while the palette is being filled
		this.undoStack = [];
		this.redoStack = [];
		// Libraries loaded only to serve another, by name. The project text does not
		// record them, so they are marked again whenever the project is rebuilt from it.
		this.implementationLibs = new Set();
		this.watchProjectVariables();
		this.blockSize = 125; // a fresh profile draws at GP's default block size
		this.autosave = (typeof MB_Autosave === 'function') ? new MB_Autosave(this) : null;
		this.boardTurn = Promise.resolve(); // what erases or downloads a project takes turns on the board
	}

	open(world) {
		this.paletteWidth = 260; // screen px, whatever the block size

		this.palette = new ScrollFrameMorph();
		this.palette.contents.reactToDropOf = (droppedMorph) => {
			if ((droppedMorph instanceof BlockMorph) || (droppedMorph instanceof SelectedScriptsMorph)) {
				droppedMorph.destroy();
				this.scriptChanged(); // its chunk is deleted at the next step
			}
		};
		this.trashcan = this.newTrashcan();
		this.palette.add(this.trashcan);

		// The scripting pane scrolls, so a script taller than the window can
		// be reached without dragging it off the pane.
		this.scripts = new ScriptsMorph();
		this.scriptsFrame = new ScrollFrameMorph(this.scripts);
		// What FrameMorph's constructor would have set; ScriptsMorph takes no
		// scroll frame, and adjustBounds does nothing without one.
		this.scripts.scrollFrame = this.scriptsFrame;
		// The panes take only blocks and selections, so a dialog released over one stays on
		// the world. A block released on either pane's scroll bar is deleted, as on the palette.
		const takesBlocks = (m) => (m instanceof BlockMorph) || (m instanceof SelectedScriptsMorph);
		for (const pane of [this.palette, this.palette.contents, this.scriptsFrame]) pane.wantsDropOf = takesBlocks;
		this.palette.reactToDropOf = this.scriptsFrame.reactToDropOf = this.palette.contents.reactToDropOf;
		// The area reaches 50 screen pixels past its scripts on the right and below only.
		// Script positions are saved from its top left, so that corner must not move.
		Object.defineProperty(this.scriptsFrame, 'growth', { get: () => 50 / ZOOM });
		// The scripting pane scrolls itself while a block is dragged near its edge; the palette does not.
		this.scriptsFrame.enableAutoScrolling = false;
		this.palette.enableAutoScrolling = false;
		// The scripting pane's scroll bars show only while it scrolls and while the
		// pointer is over one. The palette's always show.
		this.scriptsFrame.stepFrame = () => {
			ScrollFrameMorph.prototype.stepFrame.call(this.scriptsFrame);
			this.hideIdleScrollBars();
		};

		// The panes exist now, so they can take their colours. This is the only
		// place that gives them one, here and on every later change.
		this.applyDarkMode();

		world.add(this.palette);
		world.add(this.scriptsFrame);
		this.paletteResizer = this.newPaneResizer();
		world.add(this.paletteResizer); // after the panes, so it is in front

		// A right-click that no morph answers opens nothing.
		world.contextMenu = () => null;

		// morphic asks each of the world's own morphs whether the page is holding
		// work, and warns before the browser unloads it if any says yes
		// (WorldMorph.hasUnsavedEdits, morphic.js).
		this.scriptsFrame.hasUnsavedEdits = () => this.hasUnsavedEdits();

		// While a chrome dialog's field has focus, a click on the world should not
		// take it back if MB.delegateKeyboardEvents is set.
		if (world.keyboardHandler) world.keyboardHandler.focus = function () {
			if (!MB.delegateKeyboardEvents) HTMLTextAreaElement.prototype.focus.call(this);
		};

		// The keyboard textarea keeps the focus after an edit ends, which on a touch screen keeps
		// the soft keyboard up. A touch that ends with nothing being edited lets the keyboard go.
		if (world.keyboardHandler) world.worldCanvas.addEventListener('touchend', () => {
			if (!world.cursor && (document.activeElement === world.keyboardHandler)) world.keyboardHandler.blur();
		});
		// A chrome menu closes on a click outside it, and morphic's touchstart prevents
		// that click, so a touch on the canvas closes the menu itself.
		world.worldCanvas.addEventListener('touchstart', () => { if (typeof Menus !== 'undefined') Menus.close(); });

		// morphic takes a Cmd-click as a right click; the click event after it must not close its menu.
		world.worldCanvas.addEventListener('click', (event) => {
			if (event.metaKey) event.ignoreGlobalListener = true;
		});

		// Text copied or cut while editing is what the text menu's paste offers.
		if (world.keyboardHandler) for (const type of ['copy', 'cut']) {
			world.keyboardHandler.addEventListener(type, () => {
				const area = world.keyboardHandler;
				setClipboardBuffer(area.value.slice(area.selectionStart, area.selectionEnd));
			});
		}

		// Escape with nothing being edited goes to the chrome, as GP's Page sends it. Until
		// morphic refocuses its keyboard textarea after a click, the key goes to the body.
		// The IDE's keys act unless a chrome dialog has them. Morphic handles a key before
		// this listener, ending an edit or closing a menu, so who had the keys is read first.
		// A key aimed at text no longer in the world frees the keys and goes no further,
		// not even to morphic. A removed morph keeps its parent, so the text is gone when
		// any ancestor has let it go.
		const gone = (m) => (m.parent !== null) && (!m.parent.children.includes(m) || gone(m.parent));
		if (world.keyboardHandler) document.addEventListener('keydown', (event) => {
			if (!world.cursor || !gone(world.cursor.target)) return;
			world.stopEditing();
			event.stopPropagation();
			event.preventDefault();
		}, true);
		// Whether Shift is down now, as of the last key, press or release: a result shown while it is
		// gets copied, and it arrives after the click.
		const noteShift = (event) => { this.shiftDown = event.shiftKey; };
		['keydown', 'keyup', 'pointerdown', 'pointerup'].forEach((type) => document.addEventListener(type, noteShift, true));
		window.addEventListener('blur', () => { this.shiftDown = false; });
		let morphicHadKeys = false;
		document.addEventListener('keydown', () => { morphicHadKeys = !!(world.keyboardFocus || world.activeMenu); }, true);
		// A chrome control clicked last keeps the focus, so its keys come here too. A chrome
		// text field, window or Boardie's panel keeps all of them, and a button its own Enter
		// and Space. A window closed by the key has already let its target go.
		const inChromeWindow = (el) => !!el && (((typeof FloatingWindow === 'function') && (el instanceof FloatingWindow))
			|| el.classList.contains('boardie') || inChromeWindow(el.parentElement));
		const chromeKeeps = (event) => {
			const target = event.target;
			if ((target === document.body) || (target === world.keyboardHandler)) return false;
			if (!target.isConnected || inChromeWindow(target)) return true;
			if (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return true;
			return ['Enter', ' '].includes(event.key) && !(event.ctrlKey || event.metaKey);
		};
		if (world.keyboardHandler) document.addEventListener('keydown', (event) => {
			if (MB_BlockSearchBox.tookKey()) return; // first, so the mark never outlives its key
			if (morphicHadKeys || chromeKeeps(event)) return;
			if (event.isComposing || (229 === event.keyCode)) return; // an input method is composing
			const spinnerWasUp = this.spinnerShowing; // Escape below cancels it
			if ('Escape' === event.key) fireIDEEvent('ide.keyPressed', 'ESC');
			if (MB.delegateKeyboardEvents) return;
			if (this.shortcutKey(event, spinnerWasUp) || this.searchKey(event) || this.scripts.selectionKey(event)
				|| this.scrollKey(event)) event.preventDefault();
		});

		// A block released on the world rather than on a pane, as under the tip bar, slides back
		// to where it was picked up. A duplicate with nowhere to return to is discarded, and one
		// grabbed again mid-slide comes back here with no hand, so it is kept in view.
		// A definition released on a library's entry, or on My Blocks, then moves there.
		world.reactToDropOf = (morph, hand) => {
			if (!((morph instanceof BlockMorph) || (morph instanceof SelectedScriptsMorph))) return;
			if (hand && hand.grabOrigin) {
				const lib = (morph instanceof BlockMorph) && morph.isFunctionDefinition() && this.moduleEntryAt(hand.position());
				const moveIt = lib ? () => this.addToLibrary(morph.definedFunctionName(), lib) : null;
				morph.slideBackTo(hand.grabOrigin, null, null, moveIt);
			} else if (hand) morph.destroy();
			else {
				this.scripts.add(morph);
				morph.keepWithin(this.scriptsFrame);
				if (morph instanceof SelectedScriptsMorph) morph.unpackInto(this.scripts);
			}
		};

		// WorldMorph.fillPage hands every direct child the new bounds when the
		// browser window resizes.
		this.palette.reactToWorldResize = () => this.fixLayout();
		this.scriptsFrame.reactToWorldResize = () => this.fixLayout();
		this.fixLayout();
		this.pixelRatio = Math.ceil(window.devicePixelRatio || 1);

		// The tip bar sits at the bottom of the window and says what the block
		// under the pointer does.
		if (typeof MB_Tips !== 'undefined') MB_Tips.open();

		// Start on Control, the category shown whenever no library is selected.
		this.selectCategory('cat;Control');

		// Read the version file and set this.ideVersion and this.isPilot.
		this.readVersionFile();
		return this;
	}

	fixLayout() {
		// Two panes, filling the world canvas above the tip bar, if there is one.
		// open lays out before MB_Tips.open builds the bar, so this uses its fixed height.

		let height = world.height();
		if (typeof MB_Tips !== 'undefined') height -= MB_Tips.height;
		this.palette.setPosition(world.position());
		const paletteWidth = this.paletteWidth / ZOOM; // paletteWidth is screen px, the world is in scene units
		this.palette.setExtent(new Point(paletteWidth, height));
		this.scriptsFrame.setPosition(
			world.position().add(new Point(paletteWidth, 0)));
		this.scriptsFrame.setExtent(
			new Point(world.width() - paletteWidth,
			this.palette.height()
		));
		if (this.paletteResizer) {
			this.paletteResizer.setPosition(this.palette.topRight());
			// 15 screen px wide, whatever the block size.
			this.paletteResizer.setExtent(new Point(15 / ZOOM, this.palette.height()));
		}
		this.placeTrashcan();
	}

	checkPixelRatio() {
		// Morphic sizes canvases for the pixel ratio the page loaded at. When the ratio
		// changes (the page is zoomed, or the window moves to another screen), the
		// canvases are rebuilt at the new one, as a reload would.
		const ratio = Math.ceil(window.devicePixelRatio || 1);
		if (ratio === this.pixelRatio) return;
		this.pixelRatio = ratio;
		disableRetinaSupport();
		enableRetinaSupport();
		this.redrawCachedImages();
		IDE.resize(); // the world canvas, at the new ratio
		world.changed();
	}

	redrawCachedImages() {
		// Canvases made at the old ratio now answer the wrong size. Each is drawn again,
		// or, where it was handed to its morph rather than drawn by it, copied at the new ratio.
		const copy = (m) => {
			const pic = newCanvas(m.extent());
			pic.getContext('2d').drawImage(m.cachedImage, 0, 0, m.width(), m.height());
			return pic;
		};
		world.allChildren().concat(world.hand.allChildren()).forEach((m) => {
			const im = m.cachedImage;
			if (!im || (im.isRetinaEnabled === false)) return; // made at 1 on purpose
			if ((m instanceof BlockHighlightMorph) && (m.parent instanceof BlockMorph)) {
				m.parent.addHighlight(m.parent.removeHighlight()); // made again, in its colour
			} else if ((m instanceof ShadowMorph) || (m.constructor === Morph)) {
				m.cachedImage = copy(m);
			} else {
				m.cachedImage = null;
				m.shouldRerender = true;
			}
		});
		// The hand keeps its own picture of what it holds.
		const hand = world.hand, held = hand.children[0];
		if (held && hand.cachedFullImage) {
			if ((held instanceof BlockMorph) || (held instanceof SelectedScriptsMorph)) {
				hand.takePicture(held);
			} else {
				hand.cachedFullImage = held.fullImage();
				hand.cachedFullBounds = held.fullBounds();
			}
		}
	}

	newTrashcan() {
		// A picture at the palette's bottom right saying that a block dropped on the
		// palette is deleted. Clicks, drops and the wheel go to the palette under it.
		const trashcan = new Morph();
		trashcan.image = null;
		trashcan.topMorphAt = () => null;
		trashcan.render = (ctx) => {
			if (trashcan.image && trashcan.image.naturalWidth) ctx.drawImage(trashcan.image, 0, 0, trashcan.width(), trashcan.height());
		};
		return trashcan;
	}

	placeTrashcan() {
		// 32 screen px square, 8 in from the right and bottom edges or from a scrollbar there.
		const palette = this.palette, size = 32 / ZOOM, inset = 8 / ZOOM;
		let right = palette.right() - inset, bottom = palette.bottom() - inset;
		if (palette.vBar.isVisible) right -= palette.vBar.width();
		if (palette.hBar.isVisible) bottom -= palette.hBar.height();
		this.trashcan.setExtent(new Point(size, size));
		this.trashcan.setPosition(new Point(right - size, bottom - size));
	}

	newPaneResizer() {
		// A strip over the left edge of the scripting area. Dragging it sets the
		// palette's width, from 90 to 600 screen px and no closer than 25 scene units to the world's right edge.
		const resizer = new Morph();
		resizer.color = new Color(180, 180, 255);
		resizer.alpha = 0; // drawn only while the pointer is over it
		let offset = 0;
		const highlight = (on) => {
			resizer.alpha = on ? 0.6 : 0;
			resizer.changed();
		};
		// A block being carried passes through to the scripting area below.
		resizer.topMorphAt = (point) => (world.hand.children.length ? null : Morph.prototype.topMorphAt.call(resizer, point));
		resizer.mouseEnter = () => highlight(true);
		resizer.mouseLeave = () => highlight(false);
		resizer.mouseDownLeft = (pos) => {
			offset = pos.x - resizer.left();
			resizer.lockMouseFocus();
		};
		resizer.mouseMove = (pos, button) => {
			if (button !== 'left') return;
			const right = (pos.x - offset - this.palette.left()) * ZOOM;
			this.paletteWidth = Math.max(90, Math.min(right, 600, (world.width() - 25) * ZOOM));
			this.fixLayout();
		};
		return resizer;
	}

	scriptsPane() { return this.scripts; }

	removeAllScripts() {
		this.scriptsPane().cancelSelection();
		let allScripts = this.scriptsPane().children.slice();
		allScripts.forEach((m) => { m.destroy(); });
		this.removeResultBubbles(); // they sit on the world, not in the pane
	}

	scrollScriptsToTopLeft() {
		// Before a project's scripts are added: they are placed from the pane's
		// top-left, so the pane must be back at the frame's top-left to show them.
		const frame = this.scriptsFrame, pane = this.scriptsPane();
		pane.setPosition(frame.topLeft());
		pane.adjustBounds();
		frame.adjustScrollBars();
	}

	addBlockToScriptsAt(b, x, y) {
		// Add the given block to the scripts pane at the given position.
		// x and y are relative to the pane, which is what updateProject records.

		let scriptsPane = this.scriptsPane();
		b.setPosition(scriptsPane.position().add(new Point(x, y)));
		if (!b.isFunctionDefinition()) b.category = MB_Specs.categoryForSelector(b.selector);
		b.setColor(b.colorFor(b.category));
		scriptsPane.add(b);
		scriptsPane.adjustBounds();
		scriptsPane.changed();
	}

	// ***** Copy and paste *****

	exchangeScripter(unread = []) {
		// What MB_ScriptExchange asks of the scripter it imports into and exports from.
		// A shipped file it could not read is added to unread.
		return {
			project: () => this.project,
			scriptEditor: () => this.scriptsPane(),
			installLibraryNamed: (libName) => this.installLibraryNamed(libName, unread),
			blockScale: () => 1, // the block size magnifies the whole world, so pane and file units are equal
		};
	}

	async installLibraryNamed(libName, unread = []) {
		// Take a shipped library into the project by the name its own module line
		// declares, which is what a copied script's depends line carries. A shipped
		// file it could not read is added to unread.

		if (this.project.libraryNamed(libName)) return;
		const filePath = await this.fileNameForLibraryNamed(libName);
		if (!filePath) {
			// a name no shipped library declares, unless the file named after it could not be read
			const named = this.findLibraryFile(MB_Editor.renamedLibraries.get(libName) || libName);
			if (named && (this.unreadLibraryFiles || []).includes(named)) unread.push(named);
			return;
		}
		const data = await MB_Files.readFile(filePath);
		if (data === undefined) {
			unread.push(filePath);
			return;
		}
		await this.importLibraryFromString(data, filePath, false, unread);
	}

	// Scripts written before a library was renamed still name it the old way.
	static renamedLibraries = new Map([
		['HSV Colors', 'Color'],
		['VL53L0X', 'Distance (VL53L0X)'],
		['CutebotPRO', 'Cutebot Pro'],
	]);

	async fileNameForLibraryNamed(libName) {
		// The shipped file whose module line declares this name. Building the
		// index reads every shipped library once, so it is kept.

		await MB_Files.readAgainIfFailed();
		const wanted = MB_Editor.renamedLibraries.get(libName) || libName;
		// Nearly every library is in a file named after the module it declares,
		// and checking one file is worth a second of reading the whole set.
		const named = this.findLibraryFile(wanted);
		if (named && (wanted === MB_Editor.libraryNameIn(await MB_Files.readFile(named)))) return named;

		// Kept as the promise, not the map: a caller arriving while the reads are
		// still going waits for the finished index rather than reading an empty one.
		// What is kept has to be worth keeping, so an index is not built before the
		// file list arrives, one whose reads failed is dropped, and one that is short
		// a file it could not read reads that file again when a name goes unfound.
		const paths = MB_Files.allFilesIn('Libraries').filter((p) => p.endsWith('.ubl'));
		if (0 === paths.length) return null;
		if (!this.embeddedLibraries) {
			this.embeddedLibraries = this.readLibraryIndex(paths);
			this.embeddedLibraries.catch(() => { this.embeddedLibraries = null; });
		}
		const index = await this.embeddedLibraries;
		// Every name the index holds was read out of a file, so a name it answers
		// for is right and only a name it does not answer for is in doubt. The files
		// that could not be read are the only ones that can settle that, so they are
		// the only ones read again: a file briefly out costs the next call one read,
		// where rebuilding the index would cost it all 223.
		if (!index.has(wanted) && this.unreadLibraryFiles.length) {
			this.embeddedLibraries = this.readLibrariesInto(index, this.unreadLibraryFiles);
			this.embeddedLibraries.catch(() => { this.embeddedLibraries = null; });
			await this.embeddedLibraries;
		}
		return index.get(wanted) || null;
	}

	async readLibraryIndex(paths) {
		// Every shipped library's declared name, against the file that declares it.
		return this.readLibrariesInto(new Map(), paths);
	}

	async readLibrariesInto(index, paths) {
		// The reads go out together: sequentially this is a second of waiting with
		// nothing on screen. A later file wins, so the order is kept. A file that
		// could not be read answers undefined, which declares no name at all, so it
		// is held aside as unread rather than taken for a file with nothing to say.
		const texts = await Promise.all(paths.map((p) => MB_Files.readFile(p)));
		const unread = [];
		paths.forEach((filePath, i) => {
			if (undefined === texts[i]) { unread.push(filePath); return; }
			const name = MB_Editor.libraryNameIn(texts[i]);
			if (name) index.set(name, filePath);
		});
		this.unreadLibraryFiles = unread;
		return index;
	}

	static libraryNameIn(data) {
		// The name a library file's module line declares. A quoted name ends at
		// its closing quote, because the line may carry a category after it.

		for (const line of String(data == null ? '' : data).split('\n')) {
			if (!line.startsWith('module')) continue;
			const rest = line.slice('module'.length).trim();
			if (!rest.startsWith("'")) return rest.split(/\s+/)[0] || null;
			const end = rest.indexOf("'", 1);
			return (end < 0) ? null : rest.slice(1, end);
		}
		return null;
	}

	async importEmbeddedLibrary(libName, unread = []) {
		// Take the shipped library a dependency names into the project, by the
		// name of its file. A leading underscore asks for it as an implementation
		// library, whose blocks serve another library and are not offered alone.
		// A shipped file it could not read is added to unread.

		await MB_Files.readAgainIfFailed();
		const asImplementation = libName.startsWith('_');
		const wanted = asImplementation ? libName.slice(1) : libName;
		const filePath = this.findLibraryFile(wanted);
		if (!filePath) return; // a name no shipped file answers to
		if (this.libraryHoldingFile(wanted, filePath)) return;
		const data = await MB_Files.readFile(filePath);
		if (data === undefined) {
			unread.push(filePath);
			return;
		}
		await this.importLibraryFromString(data, filePath, asImplementation, unread);
	}

	informCouldNotRead(unread) {
		// Name in one inform the shipped files an action could not read, if any.
		const names = [...new Set(unread)];
		if (names.length) this.inform(localized('Could not read: ') + names.join(', '));
	}

	findLibraryFile(libName) {
		// The shipped file of a library's name. A name may carry a folder, as
		// 'Robots/CoCube Module' does, so the match is anchored at a separator,
		// which keeps a longer name ending the same way from answering for it.

		const suffix = '/' + libName + '.ubl';
		for (const filePath of MB_Files.allFilesIn('Libraries')) {
			if (filePath.endsWith(suffix)) return filePath;
		}
		return null;
	}

	libraryHoldingFile(libName, filePath) {
		// A library already in the project that a dependency name asks for. Its
		// module name and the name of its file differ for a handful of shipped
		// libraries, so both are worth asking about.

		const shippedPath = this.project.withoutExtension(filePath.slice('Libraries/'.length));
		for (const lib of this.project.libraries.values()) {
			if ((lib.moduleName === libName) || (lib.path === shippedPath)) return lib;
		}
		return null;
	}

	async installDependenciesOf(libName, unread) {
		// Bring in the libraries a library names, and the ones those name in turn.
		// A shipped file it could not read is added to unread; with no unread to
		// add to, it is named to the user here.

		const lib = this.project.libraryNamed(libName);
		if (!lib) return;
		const informHere = !unread;
		if (informHere) unread = [];
		for (const dependency of lib.dependencies) {
			// a loaded library already implements this dependency
			if (this.project.replacementFor(lib.dependencyName(dependency))) continue;
			if (dependency.startsWith('http')) {
				await this.importLibraryDependencyFromUrl(dependency);
			} else {
				await this.importEmbeddedLibrary(dependency, unread);
			}
		}
		if (informHere) this.informCouldNotRead(unread);
	}

	async importLibraryDependencyFromUrl(dependency) {
		// Fetch a dependency named by its web address. A version requirement after a '#'
		// is not checked.

		const hash = dependency.lastIndexOf('#');
		await this.importLibraryFromUrl((hash < 0) ? dependency : dependency.slice(0, hash));
	}

	scriptStringFor(aBlock) {
		// The text that copying the script aBlock is in writes.

		const exporter = new MB_ScriptExchange(this.project);
		return 'GP Script\n' + exporter.exportScripts(this.exchangeScripter(), [aBlock.topBlock()]);
	}

	allScriptsString() {
		// The text that copying the whole scripts pane writes. Ends an open edit first,
		// so the text has what was typed.

		this.endOpenEdit();
		return this.scriptsString(this.scriptsPane().children.filter((m) => m instanceof BlockMorph));
	}

	scriptsString(blocks) {
		// The text that copying the scripts with the given top blocks writes.

		const exporter = new MB_ScriptExchange(this.project);
		return 'GP Scripts\n' + exporter.exportScripts(this.exchangeScripter(), blocks);
	}

	scriptsURL(pageURL) {
		// A link that pastes every script in the pane when opened.
		return this.urlPrefix(pageURL) + '#scripts=' + MB_ScriptExchange.urlEncode(this.allScriptsString());
	}

	projectURL(pageURL) {
		// A link that opens this project when opened.
		this.endOpenEdit();
		this.updateProject();
		let code = this.project.codeString();
		if (this.projectName) {
			const title = this.projectName.replace(/\.ubp$/, '');
			code = "projectName '" + fixEmbeddedQuotes(title) + "'\n\n" + code;
		}
		// In the fragment, which the browser does not send, so the server cannot refuse a large project.
		return this.urlPrefix(pageURL) + '#project=' + MB_ScriptExchange.urlEncode(code);
	}

	urlPrefix(pageURL) {
		// The page address up to and including .html, else without its query and fragment.
		const i = pageURL.indexOf('.html');
		if (i >= 0) return pageURL.slice(0, i + 5);
		return pageURL.split(/[?#]/)[0];
	}

	handlePaste(event) {
		return this.pasteScriptText(event.data);
	}

	pasteScriptText(text, atHand = false) {
		// Both a browser paste event and the chrome's paste menu item arrive here.
		// The menu item pastes at the hand, moved up and left by about a menu's offset.
		if (!text.startsWith('GP Script')) return; // ignore non-script paste
		const dst = atHand ? world.hand.position().subtract(new Point(40, 90)).subtract(this.scriptsPane().position()) : null;
		return this.pasteScripts(text.slice(text.indexOf('\n') + 1), dst);
	}

	async pasteScripts(scriptString, dst) {
		// Add the scripts and custom blocks in scriptString to the project, keeping the
		// distances between scripts. dst is the pane-relative top-left of the group;
		// by default the group goes below the lowest script.

		let pane = this.scriptsPane();
		scriptString = scriptString.replace(/\r\n?/g, '\n');
		for (const entry of MB_Parser.parse(scriptString) || []) {
			let script = Array.isArray(entry) && entry[0] === 'script' ? entry[entry.length - 1] : null;
			if (Array.isArray(script) && Array.isArray(script[0])) script = script[0];
			if (Array.isArray(script) && script[0] === 'to') this.hideDefinition(stringArg(script[1]));
		}
		if (!dst) dst = this.pasteSpot();
		const importer = new MB_ScriptExchange(this.project);
		const unread = [];
		await importer.importScripts(this.exchangeScripter(unread), scriptString, pane.left() + dst.x, pane.top() + dst.y);
		this.informCouldNotRead(unread);
		pane.adjustBounds();
		pane.changed();

		this.updateProject();
		try {
			await this.codeManager.saveAllChunksAfterLoad();
		} catch (e) {
			this.reportError(e);
		}
		this.scriptChanged();
		this.updateProjectProperties();
	}

	importFromPNG(pngBytes) {
		// Paste the scripts a picture carries, if it carries any.
		let s = MB_ScriptPicture.getScriptText(pngBytes);
		if (s == null) return;
		return this.pasteScripts(s.slice(s.indexOf('\n') + 1));
	}

	hideDefinition(funcName) {
		// Remove the pane's definition hat for funcName; a paste that defines it brings its own.
		const pane = this.scriptsPane();
		for (const m of pane.children.slice()) {
			if (this.isDefinitionHatFor(m, funcName)) {
				if (pane.selection && pane.selection.includes(m)) pane.cancelSelection();
				m.destroy();
			}
		}
	}

	showDefinition(func) {
		// One definition hat per function, and never a second for the same one.
		if (func == null) return;
		if (this.definitionShown(func.functionName)) return;
		const hat = scriptForFunction(func);
		// A hidden definition keeps its body at the block size it was made at.
		this.relayoutScript(hat);
		// Flush below the lowest script and at least 50 down; 50 in from the left,
		// or level with a script further left.
		const pane = this.scriptsPane(), inset = 50 * blockScale();
		let left = pane.left() + inset, top = pane.top() + inset;
		for (const m of pane.children) {
			if (m instanceof BlockMorph) {
				left = Math.min(left, m.fullBounds().left());
				top = Math.max(top, m.fullBounds().bottom());
			}
		}
		hat.setPosition(new Point(left, top));
		pane.add(hat);
		pane.adjustBounds();
		this.updateProject();
	}

	definitionShown(funcName) {
		return this.definitionHatFor(funcName) != null;
	}

	showFunctions(functions) {
		for (const func of functions) this.showDefinition(func);
		this.definitionsShownOrHidden();
	}

	hideFunctions(functions) {
		for (const func of functions) this.hideDefinition(func.functionName);
		this.definitionsShownOrHidden();
	}

	definitionsShownOrHidden() {
		// Showing or hiding a definition changes nothing the board runs, but undo can take it back.
		this.updateProject();
		this.storeUndoState();
	}

	functionsOfLibrary(libName) {
		const lib = this.project.libraryNamed(libName);
		return lib ? lib.functions : [];
	}

	exportMyBlocksAsLibrary() {
		// Main's own blocks as a library file, under the name the user gives it.
		// Nothing is written if the dialog is dismissed.

		this.endOpenEdit();
		return this.prompt(localized('Library name?'), 'my library').then((libName) => {
			if (!libName) return;
			this.updateProject();
			this.saveTextAsFile(this.project.main.codeString(this.project, libName), libName + '.ubl');
		});
	}

	pasteSpot() {
		// Where a paste goes, relative to the pane: 100 in from the left, below the lowest script.
		return new Point(100, this.scriptsBottom() - this.scriptsPane().top() + (30 * blockScale()));
	}

	scriptsBottom() {
		// The bottom of the lowest script in the pane, or the pane's top if it has none.
		let result = this.scriptsPane().top();
		for (const m of this.scriptsPane().children) {
			if (m instanceof BlockMorph) result = Math.max(result, m.fullBounds().bottom());
		}
		return result;
	}

	// ***** Populate the blocks palette *****

	currentCategory() { return this.category; }
	currentLibrary() { return this.library; }

	selectCategory(cat) {
		// Show one category's blocks and tell the IDE which. Deselects the library.

		this.category = cat;
		this.library = null;
		this.updatePalette();
		storeIDEProperty('currentCategory', cat);
	}

	selectLibrary(libName) {
		// Show one library's blocks and tell the IDE which. Deselects the category.

		this.library = libName;
		this.category = null;
		this.updatePalette();
		storeIDEProperty('currentCategory', libName);
	}

	applyUserPreferences() {
		// Resize, recolour and refill for a preference that changes the canvas,
		// and leave the user on the library or category they were showing. Only
		// a selection that is no longer offered falls back.

		const prefs = this.readUserPreferences();
		if (typeof prefs.locale !== 'string') {
			// The chrome starts in the saved language, read after this runs.
			this.saveToUserPreferences('locale', this.isChineseWebapp() ? 'zh-chs' : 'en');
		} else if (prefs.locale === 'zh_chs') {
			this.saveToUserPreferences('locale', 'zh-chs'); // earlier versions saved this misspelling
		}
		const percent = prefs.blockSizePercent;
		if (typeof percent === 'number' && Number.isFinite(percent)) {
			this.applyBlockSize(Math.max(25, Math.min(500, percent)));
		} else {
			this.applyBlockSize(this.blockSize);
		}
		this.applyDarkMode();
		const libs = this.libraryList();
		storeIDEProperty('libraryList', libs);
		const offered = this.library
			? libs.some((lib) => lib.label === this.library)
			: this.category && (this.devMode() || ('cat;Comm' !== this.category));
		if (offered) {
			this.updatePalette();
		} else {
			this.selectCategory('cat;Control');
		}
	}

	isChineseWebapp() {
		// A Chinese mirror of the IDE, or a browser that asks for Chinese.
		return ['microblocksfun.cn', 'blocks.aimaker.space'].some((host) => location.href.includes(host))
			|| Array.from(navigator.languages || []).some((lang) => lang.includes('zh'));
	}

	libraryList() {
		// The project's libraries as the IDE's library buttons want them. An
		// implementation library holds another library's working parts and is
		// offered only where those are.

		let result = [];
		for (const lib of this.project.libraries.values()) {
			if (this.showHiddenBlocks() || !lib.isImplementationLib()) {
				result.push({ label: lib.moduleName, category: lib.moduleCategory });
			}
		}
		result.sort((a, b) => (a.label < b.label) ? -1 : ((a.label > b.label) ? 1 : 0));
		return result;
	}

	updateLibraryList() {
		// Tell the IDE which libraries the project has and, unless a library
		// that is still there is selected, select cat;Control. Called after a project change.

		storeIDEProperty('libraryList', this.libraryList());
		if (this.library && this.project.libraryNamed(this.library)) {
			this.updatePalette();
		} else {
			this.selectCategory('cat;Control');
		}
	}

	updatePalette() {
		// Empty the palette and refill it from the current selection.

		if (!this.palette) return;
		let contents = this.palette.contents;
		contents.children.slice().forEach((m) => { m.destroy(); });
		contents.setPosition(this.palette.position()); // scroll back to the top
		// the insets and the gap between blocks are screen pixels, the same at every block size
		this.paletteY = contents.top() + (16 / ZOOM);
		if (this.library) {
			this.addBlocksForLibrary(this.library);
		} else if ('cat;Variables' == this.category) {
			this.addVariableBlocks();
			this.addAdvancedBlocksForCategory(this.category);
		} else if ('cat;My Blocks' == this.category) {
			this.addMyBlocks();
		} else {
			this.addBlocksForCategory(this.category);
		}
		contents.adjustBounds();
		this.placeTrashcan(); // the scrollbars may have come or gone
		this.palette.changed();
	}

	userPreference(pref) {
		// A preference from the IDE object the pure Javascript build keeps them
		// in (userPreference, ide.js); a page without one reads every one off.

		try {
			return (typeof IDE != 'undefined') && (IDE.userPreference(pref) == true);
		} catch (e) {
			return false;
		}
	}

	devMode() {
		return this.userPreference('devMode');
	}

	darkMode() {
		return this.userPreference('darkMode');
	}

	paneColors() {
		// The pane, scrollbar handle and section label colours for the mode the
		// IDE is in. The dark three are the IDE's blueGray family, the same
		// values the chrome's stylesheet uses either side of the canvas.

		return this.darkMode()
			? {
				palette: new Color(62, 66, 89),
				scripts: new Color(55, 59, 79),
				slider: new Color(144, 149, 174),
				paletteSlider: new Color(158, 163, 188),
				paletteTrack: new Color(74, 79, 105),
				label: new Color(144, 149, 174),
			}
			: {
				palette: new Color(235, 237, 241),
				scripts: new Color(244, 244, 247),
				slider: new Color(176, 179, 197),
				paletteSlider: new Color(120, 125, 152),
				paletteTrack: new Color(222, 224, 231),
				label: new Color(84, 90, 122),
			};
	}

	applyDarkMode() {
		// Recolour the panes and their scrollbar handles. setColor rather than
		// the colour field, because only setColor repaints what is already on
		// screen. Block colours are not touched: the mode changes the surfaces
		// blocks sit on and nothing about the blocks.
		//
		// The chrome applies its preferences while it is initialising, which is
		// before open() has built the panes. open() calls this once they exist,
		// so there is nothing to colour until then.

		if (!this.palette) return;
		const colors = this.paneColors();
		this.palette.setColor(colors.palette);
		this.scripts.setColor(colors.scripts);
		this.scriptsFrame.setColor(colors.scripts);

		// The palette's bars are opaque on a track, so they show whenever its blocks overflow.
		for (const bar of [this.palette.hBar, this.palette.vBar]) {
			bar.alpha = 1;
			bar.setColor(colors.paletteTrack);
			bar.button.alpha = 1;
			bar.button.setColor(colors.paletteSlider);
		}
		if (typeof Image !== 'undefined') { // no page to load it from otherwise
			const image = new Image();
			image.onload = () => this.trashcan.rerender();
			image.src = 'img/trashcan-' + (this.darkMode() ? 'dark' : 'light') + '.svg';
			this.trashcan.image = image;
		}
	}

	addPaletteBlock(b) {
		b.setPosition(new Point(this.palette.contents.left() + (16 / ZOOM), this.paletteY));
		b.isTemplate = true;
		this.palette.contents.add(b);
		this.paletteY += b.height() + (8 / ZOOM);
	}

	addPaletteLabel(text) {
		// A heading in screen pixels, as GP sets it at every block size: bold
		// 14 px text on GP's line height, 12 px above and below, 6 px in.

		let label = new StringMorph(text, 14 / ZOOM);
		label.setColor(this.paneColors().label); // labels are rebuilt, not recoloured
		label.toggleWeight();
		this.paletteY += 12 / ZOOM;
		label.setPosition(new Point(this.palette.contents.left() + (6 / ZOOM), this.paletteY));
		this.palette.contents.add(label);
		this.paletteY += resultTextMetrics(label.fontSize).lineHeight + (12 / ZOOM);
	}

	addPaletteButton(label, action) {
		// A push button in the palette: a pill 26 screen px high with a bold 14 px
		// Arial label and a border half a screen px wide, yellow under the pointer,
		// the same size at every block size.

		const dark = this.darkMode();
		const ink = new Color(38, 41, 56); // blueGray 900
		const labelColor = dark ? new Color(176, 179, 197) : ink; // blueGray 200
		const borderColor = dark ? 'rgb(69, 74, 100)' : 'rgb(176, 179, 197)'; // blueGray 700, 200
		const button = new TriggerMorph(this, action, label, 14 / ZOOM, 'sans-serif', null, null, labelColor, true);
		button.label.fontName = 'Arial';
		button.label.fixLayout();
		// GP centres the label's line on its own text metrics, not Morphic's
		// 1.2 font sizes, then insets it one device pixel right and down, at
		// GP's 2 device pixels per screen pixel, as resultTextMetrics assumes.
		const { lineHeight, baseline } = resultTextMetrics(button.label.fontSize);
		const inset = 1 / (2 * ZOOM);
		button.label.render = function (ctx) {
			ctx.font = this.font();
			ctx.textBaseline = 'alphabetic';
			ctx.fillStyle = this.getRenderColor().toString();
			ctx.fillText(this.text, 0, baseline);
		};
		button.fixLayout = () => button.label.setPosition(button.position().add(new Point(
			((button.width() - button.label.width()) / 2) + inset,
			((button.height() - lineHeight) / 2) + inset)));
		// GP's pill is its label's width plus 25, the width rounded to a whole
		// device pixel at GP's 2 per screen pixel.
		const labelWidth = Math.round(button.label.width() * 2 * ZOOM) / (2 * ZOOM);
		button.setExtent(new Point(Math.max(30 / ZOOM, labelWidth + (25 / ZOOM)), 26 / ZOOM));
		button.render = (ctx) => {
			const w = button.width(), h = button.height();
			ctx.beginPath();
			if (button.userState !== 'normal') {
				ctx.roundRect(0, 0, w, h, h / 2);
				ctx.fillStyle = 'rgb(254, 215, 34)'; // yellow
				ctx.fill();
				return;
			}
			const line = 1 / (2 * ZOOM); // half a screen px
			ctx.roundRect(line / 2, line / 2, w - line, h - line, (h - line) / 2);
			ctx.lineWidth = line;
			ctx.strokeStyle = borderColor;
			ctx.stroke();
		};
		button.rerender = () => { // the label turns dark on yellow
			button.label.setColor((button.userState === 'normal') ? labelColor : ink);
			button.changed();
		};
		button.mouseClickLeft = () => {
			// Back to normal before the action, as GP's buttons do: a click that opens
			// a dialog leaves the pointer here, and nothing would clear the yellow.
			button.userState = 'normal';
			button.rerender();
			button.trigger();
		};
		button.setPosition(new Point(this.palette.contents.left() + (16 / ZOOM), this.paletteY));
		this.palette.contents.add(button);
		this.paletteY += button.height() + (7 / ZOOM);
	}

	addPaletteBlockForSpec(spec, category) {
		// A spec read from a file may describe no block type blockForSpec knows.

		let b = spec ? MB_Specs.blockForSpec(spec, category) : undefined;
		if (b) this.addPaletteBlock(b);
	}

	addBlocksForSpecs(specs, category) {
		for (const spec of specs) {
			if ('-' == spec) { // separator
				this.paletteY += 20;
			} else {
				this.addPaletteBlockForSpec(spec, category);
			}
		}
	}

	addBlocksForCategory(cat) {
		// The category's blocks then its advanced section. No heading: the
		// selected button in the IDE already carries the name.

		if (!cat) return;
		let name = cat.substring(4); // without the 'cat;' prefix
		this.addBlocksForSpecs(MB_Specs.specsForCategory(cat), name);
		this.addAdvancedBlocksForCategory(cat);
	}

	showHiddenBlocks() {
		// Whether a library's working parts, the names starting with an
		// underscore, are offered. Developer mode as well as the preference:
		// the menu item that sets it is itself offered only in developer mode.

		return this.devMode() && this.userPreference('showImplementationBlocks');
	}

	addBlocksForLibrary(libName) {
		// A library's blocks in the order its block list gives them. Names
		// starting with an underscore are the library's own working parts.

		let lib = this.project.libraryNamed(libName);
		if (!lib) return;
		for (const op of lib.blockList) {
			if ('-' == op) { // a library's separator stays the same on screen
				this.paletteY += 20 / ZOOM;
			} else if ('advanced' == op) {
				if (!this.devMode()) return; // the rest is for developer mode
				this.addPaletteLabel(localized('Advanced:'));
			} else if (this.showHiddenBlocks() || !op.startsWith('_')) {
				let spec = MB_Specs.specArrayForProjectSpec(this.project.blockSpecs.get(op))
					|| MB_Specs.specArrayForSelector(op);
				this.addPaletteBlockForSpec(spec, lib.moduleCategory);
			}
		}
	}

	addVariableBlocks() {
		// Set and change default to the project's first variable and each variable
		// gets a reporter. Delete a variable is offered only when the palette has
		// a variable to delete.

		this.addPaletteButton(localized('Add a variable'), () => this.promptForVariable());
		let varNames = this.visibleVars();
		if (varNames.length > 0) {
			this.addPaletteButton(localized('Delete a variable'), () => this.deleteVariableMenu());
		}
		// GP's gaps around the buttons are screen pixels, the same at every block size.
		this.paletteY += 20 / ZOOM;
		let defaultVar = (varNames.length > 0) ? varNames[0] : '';
		for (const spec of MB_Specs.specsForCategory('cat;Variables')) {
			if ('-' == spec) {
				continue; // GP sets this palette's gaps itself, before initialize local and the reporters
			} else if ('local' == spec[1]) {
				if (!this.devMode()) continue; // initialize local is offered only in developer mode
				this.paletteY += 10 / ZOOM;
				this.addPaletteBlock(MB_Specs.blockForSpec(spec, 'Variables'));
			} else if ('v' != spec[1]) { // one reporter per variable follows instead
				let s = spec.slice();
				if (('=' == s[1]) || ('+=' == s[1])) s[4] = defaultVar;
				this.addPaletteBlock(MB_Specs.blockForSpec(s, 'Variables'));
			}
		}
		this.paletteY += 20 / ZOOM;
		let varSpec = MB_Specs.specArrayForSelector('v');
		let upper = (v) => v.toUpperCase();
		varNames.sort((a, b) => (upper(a) < upper(b)) ? -1 : ((upper(a) > upper(b)) ? 1 : 0));
		for (const varName of varNames) {
			let s = varSpec.slice();
			s[4] = varName;
			this.addPaletteBlock(MB_Specs.blockForSpec(s, 'Variables'));
		}
	}

	addMyBlocks() {
		// The two buttons that make a block, then the main module's functions. A
		// library's functions belong to the library.

		this.addPaletteButton(localized('Add a command block'), () => this.promptForFunction(false));
		this.addPaletteButton(localized('Add a reporter block'), () => this.promptForFunction(true));
		this.paletteY += 8 / ZOOM;
		for (const func of this.project.main.functions) {
			if (func.functionName.startsWith('_') && !this.showHiddenBlocks()) continue;
			this.addPaletteBlockForSpec(this.paletteSpecForFunction(func), 'My Blocks');
		}
	}

	paletteSpecForFunction(func) {
		return MB_Specs.specArrayForProjectSpec(this.project.blockSpecs.get(func.functionName))
			|| MB_Specs.specArrayForFunction(func);
	}

	addAdvancedBlocksForCategory(cat) {
		// The category's advanced blocks, shown only in developer mode.

		if (!this.devMode()) return;
		let specs = MB_Specs.specsForCategory(cat + '-Advanced');
		if (specs.length == 0) return;
		this.addPaletteLabel(localized('Advanced:'));
		this.addBlocksForSpecs(specs, cat.substring(4));
	}

	searchKey(event) {
		// Ctrl-Space opens the block search box, as does Cmd-Space where the system
		// leaves it to the page. Not while an input method is composing.
		if ((' ' !== event.key) || !(event.ctrlKey || event.metaKey) || event.isComposing) return false;
		MB_BlockSearchBox.open();
		return true;
	}

	scrollKey(event) {
		// The arrows, Page Up, Page Down, Home and End scroll the pane under the pointer,
		// and a held key keeps scrolling. With Cmd, Ctrl or Alt the key is the browser's.
		const steps = { ArrowLeft: [50, 0], ArrowRight: [-50, 0], ArrowUp: [0, 50], ArrowDown: [0, -50] };
		if (event.ctrlKey || event.metaKey || event.altKey) return false;
		if (!(event.key in steps) && !['PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) return false;
		if ((typeof Menus !== 'undefined') && Menus.current()) return false;
		const frame = world.hand.morphAtPointer().parentThatIsA(ScrollFrameMorph);
		if (!frame) return false;
		if (frame.arrowKey && (event.key in steps)) { // a list moves its marked row instead
			frame.arrowKey(Math.sign(steps[event.key][0]), Math.sign(steps[event.key][1]));
			return true;
		}
		const page = Math.round(frame.height() / 3);
		const [dx, dy] = steps[event.key] || { PageUp: [0, page], PageDown: [0, -page], Home: [0, 1e6], End: [0, -1e6] }[event.key];
		if (dx) frame.scrollX(dx);
		if (dy) frame.scrollY(dy);
		frame.adjustScrollBars();
		return true;
	}

	// Run/stop

	async startAll() {
		try {
			this.endOpenEdit();
			this.updateProject();
			await this.codeManager.syncAndStartAll();
		} catch (e) {
			this.reportError(e);
		}
	}

	shortcutKey(event, spinnerWasUp) {
		// Answer whether a key pressed with no text being edited acted. An open chrome menu
		// takes Escape and blocks the rest. Otherwise Escape stops a read from the board first,
		// an open file picker takes Enter and Escape, and Escape stops every script only when
		// there is no spinner to cancel and no selection.
		const menu = (typeof Menus !== 'undefined') && Menus.current();
		const picker = world.children.find((m) => m.picker instanceof MB_FilePicker);
		const letter = (event.ctrlKey || event.metaKey) ? event.key.toLowerCase() : null;
		if (event.repeat || menu) { // a held key acts once
			if (menu && !event.repeat && ('Escape' === event.key)) Menus.close();
			return ['Escape', 'Enter', 'Delete', 'Backspace'].includes(event.key) || ['z', 's', 'o', ' '].includes(letter);
		}
		if (('Escape' === event.key) && (this.readFromBoard || (MB_connection.decompiler != null))) {
			MB_connection.stopDecompilation(); // a read from the board, armed or running, goes first
		} else if (picker && ('Escape' === event.key)) {
			picker.picker.removeFromOwner();
		} else if (picker && ('Enter' === event.key)) {
			picker.picker.okay();
			return false; // a selection still runs
		} else if ('Escape' === event.key) {
			if (spinnerWasUp) return true;
			if (this.scripts.hasSelection()) return false;
			this.stopAll();
		} else if (('z' === letter) && (world.hand.children.length === 0)) {
			if (event.shiftKey) this.redo(); else this.undo();
		} else if (('s' === letter) && !event.shiftKey) {
			this.saveProject();
		} else if (('o' === letter) && !event.shiftKey) {
			this.openProjectMenu();
		} else {
			return false;
		}
		return true;
	}

	async stopAll(forceRecompile) {
		// Shift held, on the Stop button or with Escape, forces a full recompile.
		try {
			this.endOpenEdit();
			this.updateProject();
			await this.codeManager.stopAndSyncScripts(false, forceRecompile || this.shiftDown);
		} catch (e) {
			this.reportError(e);
		}
	}

	endOpenEdit() {
		// The top bar's buttons and menus are outside the canvas, so a press on them does
		// not end an open slot edit the way a press in the pane does. End it here, so what
		// follows reads the typed value.
		if (world.cursor) world.stopEditing();
	}

	async stopSyncAndStartAll() {
		// Stop the board, bring it into line with the project, and start it.
		try {
			this.endOpenEdit();
			this.updateProject();
			await this.codeManager.stopAndSyncScripts();
			// Not codeManager.syncAndStartAll: that would sync a second time and can alert "not connected".
			MB_connection.sendMsg('startAllMsg', 1); // chunk type 1 means 16-bit instructions
			await MB_connection.sendQueue; // written before the caller closes the port
		} catch (e) {
			this.reportError(e);
		}
	}

	reportError(e) {
		// Report an error the way GP's error dialog would; inform is the hook the new UI fills in.
		console.error(e);
		this.inform(String(e));
	}

	reportUncaught(error, sourceURL) {
		// Tell the user about an error nothing caught, since it may have left an action half done.
		// Never throws: the board message loop calls this from the catch that keeps it running.
		try {
			if (!isReportableError(error, sourceURL)) return;
			if (typeof FloatingWindow === 'undefined') { // the dialogs load after the engine
				if (!this.uncaughtWaiting) this.uncaughtWaiting = error;
				return;
			}
			if (this.uncaughtDialog && this.uncaughtDialog.isConnected) return; // one at a time
			// The same throw again within a minute is not shown, even when its message varies.
			const site = errorSite(error);
			const now = Date.now();
			if (!this.uncaughtShownAt) this.uncaughtShownAt = new Map();
			if (now - (this.uncaughtShownAt.get(site) ?? -Infinity) < 60000) return;
			this.uncaughtShownAt.set(site, now);
			const details = [String(error), errorFrame(error)].filter((s) => s).map(htmlText).join('<br>');
			const advice = localized('MicroBlocks hit an error, so the last thing it was doing may not have finished. Your project is still open: check that it looks right before you save it.');
			this.inform(advice + '<br><br><small>' + details + '</small>', localized('Error'));
			this.uncaughtDialog = [...document.querySelectorAll('win-')].pop();
		} catch (e) {
			console.error('Could not report an error:', e);
		}
	}

	reportWaitingError() {
		// Show an error that came before the dialogs could.
		const error = this.uncaughtWaiting;
		this.uncaughtWaiting = null;
		if (error != null) this.reportUncaught(error);
	}

	toggleRunning(aBlock) {
		let top = aBlock.topBlock();
		// A definition is not run from the pane: its code goes to the board with
		// the function it defines, so running the hat would store the same body
		// under a second chunk.
		if (top.isFunctionDefinition()) return;
		let runningChunkID = this.runningChunks.get(top);
		if (runningChunkID !== undefined) {
			MB_connection.sendMsg('stopChunkMsg', runningChunkID);
		} else if ('not connected' == MB_connection.updateConnection()) {
			this.showError(top, localized('Board not connected'));
		} else {
			this.codeManager.evalOnBoard(top);
		}
	}

	updateRunning(chunkID, isRunning) {
		let runningBlock = this.codeManager.blockForChunkID(chunkID);
		if (!(runningBlock instanceof BlockMorph)) {
			return; // unknown chunk
		}

		// A script that stops keeps its highlight for two steps, so one that
		// runs again at once does not flicker.
		this.stoppingHighlights.delete(runningBlock);
		if (isRunning) {
			if (!runningBlock.getHighlight()) runningBlock.addHighlight();
			this.runningChunks.set(runningBlock, chunkID);
		} else {
			this.runningChunks.delete(runningBlock);
			this.stoppingHighlights.set(runningBlock, 2);
		}
	}

	updateStopping() {
		// Called four times a second, with step. A stopped script's highlight goes
		// when its count of steps runs out.
		for (const [block, count] of this.stoppingHighlights) {
			if (count > 1) {
				this.stoppingHighlights.set(block, count - 1);
			} else {
				this.stoppingHighlights.delete(block);
				block.removeHighlight();
			}
		}
	}

	// Project updating

	scriptChanged() {
		// The next step sends the change to the board, as in GP's MicroBlocksScripter.
		this.saveNeeded = true;
		this.unsavedEdits = true; // until the project is written to a file
		if (this.autosave) this.autosave.edited();
	}

	async saveBeforeRun() {
		// Store any pending edit and let a download in progress finish, so a script
		// started now is not stored again while it runs: storing a chunk stops its task.
		// Answer false if the download is still going after 30 seconds.
		const deadline = Date.now() + 30000;
		// An edit pending while part of a script is held is stored after the drop.
		while ((this.saveNeeded && (this.scriptsOutOfPane() !== 'part')) || (this.codeManager.savesInProgress > 0)) {
			if (Date.now() > deadline) return false;
			if (this.codeManager.savesInProgress > 0) await waitMSecs(5);
			else await this.step();
		}
		return true;
	}

	async step() {
		// Called four times a second. Send the scripts to a connected board if they
		// changed, as GP's MicroBlocksScripter step does. Wait while another download runs.
		this.sendTransferPercent(); // before the returns below: a transfer holds them both
		this.checkPixelRatio();
		if (!this.saveNeeded || this.codeManager.savesInProgress > 0) return;
		if (this.scriptsOutOfPane() === 'part') return; // its text lacks the held part; save after the drop
		this.saveNeeded = false; // an edit made during the sync below sets it again
		try {
			this.updateProject();
			this.storeUndoState();
			await this.codeManager.syncScripts();
		} catch (e) {
			this.reportError(e);
		}
	}

	readVersionFile() {
		// GP reads gp/runtime/versions at startup (MicroBlocksRuntime.gp:1098).
		// Here the read is a fetch, so it happens on demand and is kept; the
		// build must copy the file, or this answers GP's missing-file default.
		if (this.versionReader == null) {
			this.ideVersion = '0.0.0';
			this.isPilot = false;
			this.latestVmVersion = 0;
			this.versionReader = MB_Files.readFile('versions').then((data) => {
				if (data === undefined) this.versionReader = null; // not read, so the next check tries again
				for (const line of (data || '').split(/\r?\n/)) {
					if (line.startsWith('IDE ')) this.ideVersion = line.slice(4);
					if (line.startsWith('VM ')) this.latestVmVersion = Number(line.slice(3));
				}
			});

		}
		return this.versionReader.then(() => {
			// Check for pilot release
			let i = this.ideVersion.toLowerCase().indexOf('-pilot');
			if (i >= 0) {
				this.isPilot = true;
				this.ideVersion = this.ideVersion.slice(0, i); // remove '-pilot'
			}
			// these locations run as if they are the pilot release
			if (['run-pilot', ':8000'].some((s) => location.href.includes(s))) this.isPilot = true;
			return this.ideVersion;
		});
	}

	platformLetter() {
		const ua = navigator.userAgent;
		if (/Win/i.test(ua)) return 'W'; // Windows
		if (/CrOS/i.test(ua)) return 'C'; // Chromebook
		if (/Linux/i.test(ua)) return 'L'; // Linux
		if (/Mac/i.test(ua)) {
			if (navigator.maxTouchPoints && navigator.maxTouchPoints > 1) {
				// an iPad pretending to be macOS
				return 'I'; // iOS
			}
			return 'M'; // MacOS
		}
		if (/iPhone|iPad|iPod/i.test(ua)) return 'I'; // iOS
		if (/Android/i.test(ua)) return 'A'; // Android

		return 'U'; // unknown
	}

	async logUsage() {
		// Ask microblocks.fun for the latest version number, once, so it can log this start.
		// The fetch result is not read and a failure is not reported. Wait until the version
		// file is read so we know if we are running a pilot or release IDE. The query includes
		// a the platform, a randomly assigned 32-bit computer ID, and the IDE version.

		await this.readVersionFile();
		// The random stamp forces the fetch to go to the server.
		let platform = this.platformLetter();
		if (/\belectron\b/i.test(navigator.userAgent)) {
			platform = platform + '-E'; // Electron stand-alone app
		}
		const stamp = 100000 + Math.floor(Math.random() * 900000);
		const url = 'https://microblocks.fun/downloads/' +
			(this.isPilot ? 'pilot/' : 'latest/') + 'VERSION.txt?' +
			platform + '=' + stamp +
// Need to make sure using computerID does not violate any privacy rules; omit for now
//			'&id=' + IDE.getComputerID() +
			'&v=' + this.ideVersion;
		fetch(url, { mode: 'no-cors', cache: 'no-store' }).catch(() => {});
	}

	sendTransferPercent() {
		// The chrome's spinner draws its ring from spinner.setPercent and has no
		// other source for it. A running transfer keeps its own percentage, so
		// send that on each step while it moves, and nothing while it does not.
		const percent = MB_connection.fileTransferProgress;
		if (percent === this.lastTransferPercent) return;
		this.lastTransferPercent = percent;
		if (percent == null) return;
		fireIDEEvent('spinner.setPercent', percent);
		if (this.transferSpinner) fireIDEEvent('spinner.setTitle', percent + '% ' + this.transferSpinner.title);
	}

	async withTransferSpinner(title, fileName, transfer) {
		// Show the spinner while transfer runs, its title led by the percentage done.
		// A cancelled transfer can still be finishing when the next one starts,
		// and then the spinner showing is the next one's.
		const spinner = this.transferSpinner = { title: localized(title) };
		fireIDEEvent('spinner.show', { title: '0% ' + spinner.title,
			subtitle: fileName, note: null, percent: 0 });
		try {
			return await transfer();
		} finally {
			if (spinner === this.transferSpinner) {
				this.transferSpinner = null;
				fireIDEEvent('spinner.hide');
			}
		}
	}

	scriptsOutOfPane() {
		// Answer 'whole' if the hand holds only scripts of the project, taken whole from
		// the scripting pane, 'part' if it holds anything else from the pane or a block
		// dropped on the world is sliding back, or null. A copy is not from the pane.
		const pane = this.scriptsPane();
		const world = pane && pane.world();
		if (!world) return null;
		if (world.children.some((m) => (m instanceof BlockMorph) || (m instanceof SelectedScriptsMorph))) return 'part';
		const hand = world.hand;
		if (!((hand.children.length > 0) && hand.grabOrigin && (hand.grabOrigin.origin === pane))) return null;
		const held = [];
		for (const m of hand.children) held.push(...((m instanceof SelectedScriptsMorph) ? m.children : [m]));
		const scripts = this.project.main.scripts.map((entry) => entry[2]);
		return held.every((m) => scripts.includes(m)) ? 'whole' : 'part';
	}

	updateProject() {
		// Replace the project scripts with the scripts in the scripting pane.
		// A script out of the pane is still part of the project, so the project
		// stays as it was until it is back.
		if (this.scriptsOutOfPane()) return;

		let newScripts = [];
		for (const aBlockMorph of this.scriptsPane().children) {
			if (aBlockMorph instanceof BlockMorph) {
				// An edit to a definition in the pane goes back to its function.
				if (aBlockMorph.isFunctionDefinition()) aBlockMorph.updateDefinedFunction();
				let x = Math.round(aBlockMorph.left() - this.scripts.left());
				let y = Math.round(aBlockMorph.top() - this.scripts.top());
				newScripts.push([x, y, aBlockMorph]);
			}
		}
		this.project.main.setScripts(newScripts);
		// Name anything new here: a pasted script, a duplicate, a block dragged
		// into its own script. Everything the pane holds comes through this.
		this.project.main.assignScriptIds();
	}

	// ***** Libraries *****

	librariesChanged() {
		// A library came or went: stop the board and forget the variable names it
		// was told.

		MB_connection.sendMsg('stopAllMsg');
		this.clearRunningHighlights();
		this.codeManager.clearVariableNames();
		this.project.updateCategories(); // fix block color after library change
		this.scriptChanged(); // the next step sends the board the changed code
	}

	removeLibraryNamed(libName) {
		// Take a library out of the project, then tell the board and the IDE.

		this.updateProject();
		this.hideLibraryDefinitions(this.project.libraryNamed(libName));
		this.project.removeLibraryNamed(libName);
		this.librariesChanged();
		this.codeManager.recompileNeeded(); // a script's text is unchanged by the delete
		this.updateLibraryList();
		// A call into the library is rebuilt as an unknown block.
		for (const top of this.scriptsPane().children.slice()) {
			if (!(top instanceof BlockMorph) || top.isFunctionDefinition()) continue;
			this.replaceScript(top, MB_Parser.blockForDecompiled(top.expression()));
		}
	}

	async exportLibrary(libName) {
		// A library's own source in a file named after it.

		this.endOpenEdit();
		let lib = this.project.libraryNamed(libName);
		if (!lib) return;
		try {
			await this.saveFileWithDialog(lib.codeString(this.project), lib.moduleName + '.ubl', 'library', 'text/plain');
		} catch (e) {
			this.reportError(e); // e.g. a folder the browser may not write to
		}
	}

	showLibraryInfo(libName, forEditing = this.devMode()) {
		// A window with a library's description, version, author and dependencies,
		// which can change them when forEditing.

		const lib = this.project.libraryNamed(libName);
		if (!lib) return;
		(new LibraryInfoWindow(lib, forEditing)).popUp();
	}

	newLibrary(libName) {
		// Add an empty library of the given name and show its blocks. Answers it, or
		// null for a blank name or one already in the project, which is left as it is.

		if (!libName) return null;
		if (this.project.libraryNamed(libName)) {
			this.inform(localized('A library with that name is already in the project. Remove it first to make a new one.'));
			return null;
		}
		const lib = new MB_Module(libName);
		this.project.addLibrary(lib);
		this.implementationLibs.delete(libName);
		this.updateLibraryList();
		this.selectLibrary(libName);
		return lib;
	}

	libraryCategories() {
		// The categories a library can be given; 'Library' is shown as Generic.

		const result = ['cat;Output', 'cat;Input', 'cat;Pins', 'cat;Comm', 'cat;Control',
			'cat;Operators', 'cat;Variables', 'cat;Data', 'cat;My Blocks'];
		if (!this.devMode()) result.splice(result.indexOf('cat;Comm'), 1);
		result.push('Library');
		return result;
	}

	async reloadLibrary(libName) {
		// Replace a library with the shipped file of its name and show it. Only a
		// library with a shipped path qualifies; one that arrived with the project
		// or from elsewhere has none and is left alone.

		let lib = this.project.libraryNamed(libName);
		if (!lib || (lib.path == null) || lib.path.startsWith('/')) return;
		const filePath = this.findLibraryFile(libName);
		if (!filePath) return;
		const data = await MB_Files.readFile(filePath);
		if (!data) return;
		await this.importLibraryFromString(data, filePath);
	}

	importLibrary() {
		// Show the library picker on the shipped libraries. Its Computer button
		// leads to the browser's chooser, whose file arrives at processDroppedFile.

		const open = MB_FilePicker.findOpen(world);
		if (open) open.removeFromOwner();
		const dialog = new MB_LibraryImportDialog((path) => this.openLibraryFile(path), this.lastLibraryFolder);
		dialog.filePicker.onSelectCloud(() => this.promptLibraryURL(dialog.filePicker));
		dialog.open(world);
	}

	async promptLibraryURL(picker) {
		// Ask for the web address of a library and import it, closing the picker if it arrives.

		const url = await this.prompt(localized('Library URL?'), 'https://');
		if (!url) return;
		const path = url.split(/[?#]/)[0]; // a query or a line anchor does not change the file
		if (!(path.endsWith('.ubl') || path.endsWith('.ubp')) || (path.lastIndexOf('/') < 10)) {
			this.inform(localized('Invalid URL'));
			return;
		}
		IDE.spinner.show('Fetching...');
		try {
			// A fetch that fails shows its message and answers at once, so the spinner goes as the message appears.
			if (!(await this.importLibraryFromUrl(url))) return;
			if (picker) picker.removeFromOwner(); // can be removed when the DOM window is finalized
			await this.withBoardTurn(() => this.codeManager.saveAllChunksAfterLoad()); // a connected board takes the new chunks
		} finally {
			IDE.spinner.hide();
		}
		return url;
	}

	async importLibraryFromUrl(fullUrl) {
		// Fetch a library from the web and import it. Answers true if it arrived.

		const failed = (msg) => {
			this.informAndWait(localized(msg), 'Could not fetch library');
			return false;
		};
		let response = null, text = null;
		try {
			response = await fetch(MB_Editor.repositoryFileURL(fullUrl) || fullUrl);
			if (response.ok) text = await response.text();
		} catch (e) {
			// A host that is down and one whose answer the browser will not let a page
			// read (no Access-Control-Allow-Origin) both arrive here, and look the same.
			return failed('The host may be down, or may not allow web pages to read it.');
		}
		if (404 === response.status) return failed('File not found in server.');
		if (!text || !text.startsWith('module ')) {
			return failed('That URL does not return a MicroBlocks library.');
		}
		return null !== (await this.importLibraryFromString(text, fullUrl));
	}

	static repositoryFileURL(fullUrl) {
		// The address a web page can read the file of a Codeberg or GitHub file link from, or null if it is neither.

		return MB_Editor.codebergFileURL(fullUrl) || MB_Editor.githubFileURL(fullUrl);
	}

	static githubFileURL(fullUrl) {
		// The raw address of a GitHub file link, or null if it is not one:
		// github.com/OWNER/REPO/{blob|raw}/REF/PATH becomes raw.githubusercontent.com/OWNER/REPO/REF/PATH
		// REF may hold slashes (refs/heads/main), so REF/PATH is passed on whole.

		const prefix = ['https://github.com/', 'http://github.com/'].find((p) => fullUrl.startsWith(p));
		if (!prefix) return null;
		const parts = fullUrl.slice(prefix.length).split(/[?#]/)[0].split('/');
		if (parts.length < 5) return null;
		const [owner, repo, route] = parts;
		if (!['blob', 'raw'].includes(route)) return null;
		if (!parts[parts.length - 1]) return null; // a folder, not a file
		return `https://raw.githubusercontent.com/${owner}/${repo}/${parts.slice(3).join('/')}`;
	}

	static codebergFileURL(fullUrl) {
		// The API address of a Codeberg file link, or null if it is not one:
		// OWNER/REPO/{src|raw}/{branch|commit|tag}/REF/PATH becomes api/v1/repos/OWNER/REPO/raw/PATH?ref=REF

		const prefix = ['https://codeberg.org/', 'http://codeberg.org/'].find((p) => fullUrl.startsWith(p));
		if (!prefix) return null;
		const parts = fullUrl.slice(prefix.length).split(/[?#]/)[0].split('/');
		if (parts.length < 6) return null;
		const [owner, repo, route, refKind, ref] = parts;
		if (!['src', 'raw'].includes(route)) return null;
		if (!['branch', 'commit', 'tag'].includes(refKind)) return null;
		const filePath = parts.slice(5).join('/');
		if (!filePath) return null;
		return `https://codeberg.org/api/v1/repos/${owner}/${repo}/raw/${filePath}?ref=${ref}`;
	}

	async openLibraryFile(filePath) {
		// Take a library file the picker chose into the project.

		this.lastLibraryFolder = filePath.slice(0, filePath.lastIndexOf('/') + 1);
		const data = await MB_Files.readFile(filePath);
		if (data === undefined) {
			this.inform(localized('Could not read: ') + filePath);
			return;
		}
		if (await this.importLibraryFromString(data, filePath)) {
			await this.withBoardTurn(() => this.codeManager.saveAllChunksAfterLoad()); // a connected board takes the new chunks
		}
	}

	async importLibraryFromString(data, filePath, asImplementation, unread) {
		// Add a library to the project with the libraries it depends on, and show
		// it, replacing one of the same name and any implementing the same library.
		// A filePath under Libraries leaves the library a path the reload verb can
		// read it back from, and a web address is passed on as its source; a bare
		// file name from the user's computer leaves neither. A dependency it could
		// not read is added to unread, if given. Answers the module name, or null.

		const isURL = /^https?:\/\//.test(filePath);
		const namePath = isURL ? filePath.split('?')[0] : filePath;
		const fileName = namePath.slice(namePath.lastIndexOf('/') + 1);
		const libName = this.project.withoutExtension(fileName);
		const problems = [];
		if (!this.definesALibrary(data, problems)) {
			const msg = (problems.length > 0) ? 'Could not read: ' : 'No library found in: ';
			this.inform(localized(msg) + fileName);
			return null;
		}
		// A shown hat of a library being replaced would otherwise stay on the
		// pane, defining a block the project no longer has.
		const replacing = this.project.libraryNamed(libName);
		this.hideLibraryDefinitions(replacing);
		const oldLibs = Array.from(this.project.libraries.values());
		const moduleName = this.project.addLibraryFromString(data, libName, isURL ? filePath : '//' + filePath);
		for (const old of oldLibs) {
			if (!this.project.libraryNamed(old.moduleName)) this.hideLibraryDefinitions(old); // one it replaced
		}
		if (asImplementation && (!replacing || replacing.isImplementationLib())) {
			this.project.libraryNamed(moduleName).beImplementation();
			this.implementationLibs.add(moduleName);
		} else {
			this.implementationLibs.delete(moduleName); // a library of its own now
		}
		// A library replacing one of its own name keeps the dependencies the
		// project already resolved for it; a new one needs them brought in.
		if (!replacing) await this.installDependenciesOf(moduleName, unread);
		this.codeManager.recompileNeeded(); // its functions were loaded anew
		this.librariesChanged();
		this.updateLibraryList();
		this.selectLibrary(moduleName); // last, so a dependency's own select does not win
		await this.reportReplacedLibraries(this.project.libraryNamed(moduleName), oldLibs);
		return moduleName;
	}

	async reportReplacedLibraries(lib, oldLibs) {
		// Tell the user which of oldLibs, no longer in the project, lib replaced. For the author of lib,
		// also list the functions of each shipped library it implements that it lacks or defines with a
		// different block.

		if (!lib) return;
		const msg = [];
		for (const old of oldLibs) {
			if ((old.moduleName !== lib.moduleName) && !this.project.libraryNamed(old.moduleName) && lib.replaces(old)) {
				msg.push(localized('%1 replaces %2').replace('%1', lib.moduleName).replace('%2', old.moduleName) + '.');
			}
		}
		for (const libName of lib.implementedLibs) {
			const cmds = await lib.embeddedLibraryCmds(libName);
			if (!cmds) continue;
			const shipped = new MB_Module(libName);
			shipped.loadFromCmds(cmds);
			const missing = lib.missingFunctionsOf(shipped);
			if (missing.length > 0) {
				msg.push(localized('Blocks and functions of %1 that this library does not define:').replace('%1', libName) +
					' ' + missing.join(', ') + '.');
			}
			const mismatched = lib.mismatchedFunctionsOf(shipped);
			if (mismatched.length > 0) {
				msg.push(localized('Blocks and functions of %1 that differ in this library:').replace('%1', libName) +
					' ' + mismatched.join(', ') + '.');
			}
		}
		if (msg.length > 0) this.inform(msg.join('\n'));
	}

	definesALibrary(data, problems = []) {
		// Whether a file's text would give the project a library with anything in
		// it. A library's block specs are its 'spec' commands and its functions
		// its 'to' commands, so one of either is the whole question. A file with
		// neither, such as an empty one or a web page saved by mistake, would add
		// a library button over an empty palette and say nothing about why.

		let cmdList = null;
		try {
			cmdList = MB_Parser.parse(data, '<string>', problems);
		} catch (e) {
			return false;
		}
		if (problems.length > 0) return false; // only the part before the damage would load
		for (const cmd of cmdList || []) {
			if (Array.isArray(cmd) && (('spec' === cmd[0]) || ('to' === cmd[0]))) return true;
		}
		return false;
	}

	hideLibraryDefinitions(lib) {
		// Take the definition hats of a library's functions off the scripting pane.

		if (!lib) return;
		for (const func of lib.functions) this.hideDefinition(func.functionName);
	}

	// Custom blocks and variables. Each takes the answer the chrome's dialog
	// collected; none asks the user anything.

	uniqueFunctionName(baseSpec) {
		// Make the first word of baseSpec unlike any block op, built in or the
		// project's. A spec that starts with an input gets the word 'f' first.
		const taken = this.takenOpNames();
		let words = String(baseSpec).split(/\s+/).filter((w) => w.length > 0);
		if ('_' === words[0]) words.unshift('f');
		words[0] = uniqueNameNotIn(taken, words[0]);
		return words.join(' ');
	}

	takenOpNames() {
		// Every block op, built in or with a spec in the project.
		MB_Specs.initialize();
		return [...MB_Specs.selectorToSpec.keys(), ...this.project.blockSpecs.keys()];
	}

	prototypeFromName(name) {
		// Answer the op, spec and input names for a block name in which each
		// %name word is an input, or null if it has none. The op is the label
		// words joined by underscores, or the first free of function1,
		// function2... if that is empty or taken.
		const isInput = (w) => /^%[\p{L}_][\p{L}\p{M}\p{Nd}_]*$/u.test(w);
		const words = name.split(/\s+/);
		if (!words.some(isInput)) return null;
		const labels = [], argNames = [], spec = [];
		for (const w of words) {
			if (isInput(w)) {
				argNames.push(uniqueNameNotIn(argNames, w.slice(1)));
				spec.push('_');
			} else {
				const label = w.replaceAll(':', ''); // a colon starts a section, a lone '_' is an input
				if (('' === label) || ('_' === label)) continue;
				labels.push(label);
				spec.push(label);
			}
		}
		const taken = this.takenOpNames(); // and a function with no spec, in any module
		for (const m of [this.project.main, ...this.project.libraries.values()]) {
			for (const f of m.functions) taken.push(f.functionName);
		}
		let opName = labels.join('_');
		for (let i = 1; ('' === opName) || taken.includes(opName); i++) opName = 'function' + i;
		return { opName, argNames, specString: spec.join(' ') };
	}

	uniqueVarName(varName, forScriptVar = false) {
		// Make varName unlike any global, and unless forScriptVar, unlike any
		// local or for-loop variable in a script. Function bodies are not read.
		this.updateProject();
		const taken = this.project.allVariableNames();
		if (!forScriptVar) {
			for (const entry of this.project.scriptsToScan()) {
				if (entry[2]) forEachExpression(entry[2].expression(), (node) => {
					if (['local', 'for'].includes(node.selector)) taken.push(node.args[0]);
				});
			}
		}
		return uniqueNameNotIn(taken, varName);
	}

	visibleVars() {
		// The globals the palette offers. A name starting with an underscore is a
		// library's own working variable, shown only with implementation blocks.

		return this.project.allVariableNames().filter((v) => this.showHiddenBlocks() || !v.startsWith('_'));
	}

	async promptForVariable() {
		// Ask for a name and make a global of it. An unanswered prompt gives null,
		// which createVariable would take for a name. Answers the name added.

		const name = await this.prompt(localized('New variable name?'), '');
		if (!name) return null;
		return this.createVariable(name);
	}

	deleteVariable(name) {
		// Remove the global from main and from every library that declares it.

		this.project.deleteVariable(name);
		this.updatePalette();
	}

	deleteVariableMenu() {
		// Offer the palette's variables and delete the one chosen.

		const names = this.visibleVars();
		if (0 === names.length) return;
		const world = this.palette.world();
		const items = names.map((name) => [name, () => this.deleteVariable(name)]);
		// After the click that asked for it, which would otherwise close it.
		setTimeout(() => chromeMenuFor(world, items));
	}

	createVariable(name) {
		// Add a global to main under a unique form of name. Answers the name
		// added, or null for a blank answer.
		const varName = String(name).trim();
		if ('' === varName) return null;
		const result = this.uniqueVarName(varName);
		this.project.addVariable(result);
		this.updatePalette();
		return result;
	}

	async promptForFunction(isReporter) {
		// Ask for a name and define a block of it, a command or a reporter. An
		// unanswered prompt gives null, which createFunction would take for a name.

		const name = await this.prompt(localized('Enter function name:'), 'myBlock');
		if (!name) return;
		this.createFunction(name, isReporter);
	}

	createFunction(name, isReporter) {
		// Define a function under a unique form of name and park its definition
		// below the scripts. Each %name word in name is an input. Answers the
		// definition hat.
		name = String(name).trim();
		if ('' === name) return null;
		this.updateProject();
		const proto = this.prototypeFromName(name);
		const opName = proto ? proto.opName : this.uniqueFunctionName(name);
		const argNames = proto ? proto.argNames : [];
		const func = this.project.main.defineFunction(opName, argNames, null);
		if (this.hasCallsTo(opName)) recompileNeeded(); // a caller of a deleted function of this name
		this.project.recordBlockSpec(opName, { blockType: isReporter ? 'r' : ' ',
			opName, specString: proto ? proto.specString : opName,
			slotTypes: argNames.map(() => 'auto').join(' '), defaults: argNames.map(() => '10') });
		const hat = scriptForFunction(func);
		if (isReporter) hat.nextBlock(MB_Parser.blockForDecompiled(
			{ selector: 'return', args: [0], isReporter: false, next: null }));
		this.addToBottom(hat);
		this.updatePalette();
		this.scriptChanged();
		this.updateProjectProperties();
		return hat;
	}

	hasCallsTo(op) {
		// Answer whether any function or script calls op.
		return this.usersOf(op) > 0;
	}

	deleteFunction(name) {
		// Remove the function from the module that holds it, library or main,
		// with its spec and any definition of it in the pane. Calls to it stay.
		for (const m of this.scriptsPane().children.slice()) {
			if ((m instanceof BlockMorph) && m.isFunctionDefinition() &&
				(m.definedFunctionName() === name)) m.destroy();
		}
		this.updateProject();
		const func = this.project.functionNamed(name);
		if (func == null) return;
		const modules = [this.project.main, ...this.project.libraries.values()];
		modules.find((m) => m.functions.includes(func)).removeFunction(func);
		this.project.deleteBlockSpecFor(name);
		this.updatePalette();
		this.scriptChanged();
		this.updateProjectProperties();
	}

	addToLibrary(name, lib) {
		// Move the function to lib, a library or the main module, with its palette
		// entry and spec, and show lib. The globals it uses go to lib as well, and
		// leave main only when the function comes from main.
		this.updateProject();
		const func = this.project.functionNamed(name);
		if (func == null) return;
		const main = this.project.main, spec = this.project.blockSpecs.get(name);
		const take = (m) => {
			m.removeFunction(func);
			m.blockList = m.blockList.filter((op) => op !== name);
			m.blockSpecs.delete(name);
		};
		for (const other of this.project.libraries.values()) {
			if (other.functions.includes(func)) take(other);
		}
		if (!lib.functions.includes(func)) {
			const globals = func.globalVars();
			if (main.functions.includes(func)) {
				take(main);
				for (const v of globals) main.deleteVariable(v);
			}
			lib.addFunction(func);
			lib.blockList.push(name);
			if (spec) lib.blockSpecs.set(name, spec);
			for (const v of globals) lib.addVariable(v);
		}
		this.recolourCallsOf(name);
		if (lib === main) this.selectCategory('cat;My Blocks');
		else this.selectLibrary(lib.moduleName);
		this.scriptChanged();
		this.updateProjectProperties();
	}

	moduleEntryAt(worldPoint) {
		// The library whose entry in the left bar is at worldPoint, main for My Blocks, else null.
		const r = world.worldCanvas.getBoundingClientRect();
		const el = document.elementFromPoint(r.left + worldPoint.x * ZOOM, r.top + worldPoint.y * ZOOM);
		const label = el && el.closest('.category-button')?.querySelector('l-')?.key;
		if (!label) return null;
		if (el.closest('[data-ide="libraries-list"]')) return this.project.libraryNamed(label) || null;
		if (el.closest('[data-ide="categories-list"]') && (label === 'cat;My Blocks')) return this.project.main;
		return null;
	}

	recolourCallsOf(op) {
		// Give every call to op in the pane the colour of the category op is in now.
		const category = MB_Specs.categoryForSelector(op);
		for (const script of this.scriptsPane().children) {
			if (!(script instanceof BlockMorph)) continue;
			for (const m of script.allChildren()) {
				if (!(m instanceof BlockMorph) || (m.selector !== op)) continue;
				m.category = category;
				m.fixBlockColor(null, true);
			}
		}
	}

	usersOf(op) {
		// How many scripts and function bodies call op, counted the way the
		// warning before a delete counts them: once each, not once per call.
		const uses = (node) => {
			let found = false;
			forEachExpression(node, (n) => { found = found || (n.selector === op); });
			return found;
		};
		let count = 0;
		for (const f of this.project.allFunctions()) if (f.cmdList && uses(f.cmdList.expression())) count++;
		for (const entry of this.project.scriptsToScan()) if (entry[2] && uses(entry[2].expression())) count++;
		return count;
	}

	findUsers(aBlock, purpose) {
		// Show a menu of the functions, then the scripts in the pane, that use aBlock:
		// 'users' call it, 'accessors' read the variable it names, 'modifiers' set it.
		const isUse = this.useTest(aBlock, purpose);
		const functions = this.project.allFunctions().filter((f) => {
			if ('users' === purpose) return f.allCalls().includes(aBlock.selector);
			let found = false;
			f.forAllBlocks((b) => { found = found || isUse(b); });
			return found;
		});
		const scripts = [];
		for (const script of this.scriptsPane().children) {
			if (!(script instanceof BlockMorph)) continue;
			const user = script.allChildren().find((m) => (m instanceof BlockMorph) && isUse(m));
			if (user) scripts.push([script, user]);
		}
		if (functions.length + scripts.length === 0) {
			this.inform(localized({
				users: 'This block is not being used in this project',
				accessors: 'This variable is not being read anywhere in this project',
				modifiers: 'This variable is not being modified anywhere in this project',
			}[purpose]));
			return;
		}
		const items = [];
		let id = 1;
		for (const f of functions) {
			items.push([String(id++), () => this.jumpToUserIn(f.functionName, isUse), null,
				this.pictureOf(this.blockForFunction(f)), '--block']);
		}
		if (functions.length > 0) items.push('-');
		for (const [script, user] of scripts) {
			items.push([String(id++), () => this.jumpToBlock(user), null,
				this.pictureOf(script, 600, 200), '--script']);
		}
		chromeMenuFor(world, items);
	}

	useTest(aBlock, purpose) {
		// Answer a test of one block morph: does it call aBlock, read the variable
		// aBlock names, or set or change that variable.
		const varNameOf = (b) => ('v' === b.selector) ? b.blockSpec : b.inputs()[0].evaluate();
		if ('users' === purpose) return (b) => b.selector === aBlock.selector;
		const varName = varNameOf(aBlock);
		if ('accessors' === purpose) return (b) => ('v' === b.selector) && (b.blockSpec === varName);
		return (b) => ['=', '+='].includes(b.selector) && (varNameOf(b) === varName);
	}

	blockForFunction(func) {
		// A block that calls func, coloured as the palette colours it.
		const lib = [...this.project.libraries.values()].find((m) => m.functions.includes(func));
		return MB_Specs.blockForSpec(this.paletteSpecForFunction(func), lib ? lib.moduleCategory : 'My Blocks');
	}

	pictureOf(aMorph, maxWidth = 2000, maxHeight = 4000) {
		// A PNG data URL of aMorph and everything on it, cut off at maxWidth by maxHeight
		// image pixels. Morphic draws at the ceiling of the device pixel ratio.
		const ratio = Math.ceil(window.devicePixelRatio || 1);
		const pic = newCanvas(aMorph.fullBounds().extent().min(new Point(maxWidth / ratio, maxHeight / ratio)));
		pic.getContext('2d').drawImage(aMorph.fullImage(), 0, 0);
		return pic.toDataURL('image/png');
	}

	jumpToUserIn(funcName, isUse) {
		// Show the definition of funcName and point out the first block in it that isUse accepts.
		this.showAndScrollToDefinition(funcName);
		const hat = this.definitionHatFor(funcName);
		const user = hat && hat.allChildren().find((m) => (m instanceof BlockMorph) && isUse(m));
		if (user) this.jumpToBlock(user);
	}

	jumpToBlock(aBlock) {
		// Scroll aBlock into view and flash it yellow six times so the eye finds it.
		this.scrollScriptsToShow(aBlock.fullBounds());
		(async () => {
			for (let i = 0; i < 6; i++) {
				aBlock.flash(new Color(255, 255, 0));
				await waitMSecs(50);
				aBlock.unflash();
				await waitMSecs(80);
			}
		})();
	}

	definitionHatFor(funcName) {
		return this.scriptsPane().children.find((m) => this.isDefinitionHatFor(m, funcName));
	}

	isDefinitionHatFor(aMorph, funcName) {
		return aMorph instanceof BlockMorph && aMorph.selector === 'to' && aMorph.argList()[0] === funcName;
	}

	showAndScrollToDefinition(funcName) {
		// Show the definition of funcName, adding its hat below the scripts if the
		// pane has none, and scroll the pane to it.
		if (!this.definitionShown(funcName)) {
			this.showDefinition(this.project.functionNamed(funcName));
			this.definitionsShownOrHidden();
		}
		const hat = this.definitionHatFor(funcName);
		if (hat) this.scrollScriptsToShow(hat.fullBounds());
	}

	scrollScriptsToShow(aRect) {
		// Scroll the scripts pane the least distance that brings aRect into view, or
		// its top-left part when aRect is larger than the visible pane. The vertical
		// scroll bar's width is always kept clear.
		const frame = this.scriptsFrame, pane = this.scriptsPane();
		const right = frame.right() - frame.scrollBarSize;
		const bottom = frame.bottom() - (frame.hBar.isVisible ? frame.scrollBarSize : 0);
		const width = Math.min(aRect.width(), right - frame.left());
		const height = Math.min(aRect.height(), bottom - frame.top());
		let dx = 0, dy = 0;
		if (aRect.left() + width > right) dx = right - (aRect.left() + width);
		else if (aRect.left() < frame.left()) dx = frame.left() - aRect.left();
		if (aRect.top() + height > bottom) dy = bottom - (aRect.top() + height);
		else if (aRect.top() < frame.top()) dy = frame.top() - aRect.top();
		if ((dx === 0) && (dy === 0)) return;
		pane.moveBy(new Point(dx, dy));
		pane.adjustBounds();
		frame.adjustScrollBars();
	}

	hideIdleScrollBars() {
		// Each frame: hide the scripting pane's scroll bars 200 ms after it last
		// scrolled, unless a block is being dragged. Any move of its contents counts
		// as a scroll, whatever made it. The pointer over where a bar would be shows it.
		const frame = this.scriptsFrame, world = frame.world();
		if (!world) return;
		const hand = world.hand, now = Date.now(), pos = frame.contents.position();
		if (frame.lastContentsPosition && !pos.eq(frame.lastContentsPosition)) frame.lastScrollTime = now;
		frame.lastContentsPosition = pos;
		const bars = [frame.hBar, frame.vBar];
		const overflows = (frame.contents.width() > frame.width()) || (frame.contents.height() > frame.height());
		if (overflows && bars.some(bar => bar.bounds.containsPoint(hand.position()))) {
			frame.lastScrollTime = now;
			if (!bars.some(bar => bar.isVisible)) frame.adjustScrollBars();
		}
		if (hand.children.length || (now - (frame.lastScrollTime || 0) <= 200)) return;
		for (const bar of bars) if (bar.isVisible) bar.hide();
	}

	async deleteFunctionWithConfirm(name) {
		// Ask before removing a block definition, saying how much of the project
		// still calls the block.
		this.updateProject();
		const users = this.usersOf(name);
		let question = localized('Are you sure you want to remove this block definition?');
		if (users > 0) {
			question = localized('This block is still being used in') + ' ' + users + ' ' +
				localized('scripts or functions.') + '\n\n' + question;
		}
		if (!(await this.confirm(question))) return;
		this.deleteFunction(name);
	}

	async deleteObsoleteWithConfirm(op) {
		// Remove the spec of an obsolete block, one a library update dropped,
		// asking first while the project still calls it. The calls stay.
		this.updateProject();
		const users = this.usersOf(op);
		if (users > 0) {
			const question = localized('This block is still being used in') + ' ' + users + ' ' +
				localized('scripts or functions.') + '\n\n' +
				localized('Are you sure you want to remove this obsolete block definition?');
			if (!(await this.confirm(question))) return;
		}
		this.project.deleteBlockSpecFor(op);
		this.updatePalette();
		this.scriptChanged();
		this.updateProjectProperties();
	}

	copyToClipboard(text) {
		// The chrome's clipboard where there is one, so its paste item can see
		// the text, and the browser's own on a page without the chrome.
		if (typeof setClipboard === 'function') setClipboard(text);
		else navigator.clipboard.writeText(text);
	}

	scriptURL(aBlock, pageURL) {
		// A link that pastes the script aBlock is in when opened.
		return this.urlPrefix(pageURL) + '#scripts=' +
			MB_ScriptExchange.urlEncode(this.scriptStringFor(aBlock));
	}

	helpURLFor(op) {
		// The wiki page for a block, or null. A block the user wrote has none.
		if (typeof MB_Help === 'undefined') return null;
		return MB_Help.wikiURLFor(op);
	}

	changeFunctionPrototype(op, blockType, specString, typeString, defaults, argNames) {
		// Give the function op the prototype the user edited, then fix every
		// call to it in main to match.
		this.updateProject();
		this.scriptsPane().cancelSelection(); // the rebuild replaces selected blocks
		const func = this.project.functionNamed(op);
		if (func) {
			func.argNames = argNames.slice();
			func.localVars = func.collectLocalVars();
		}
		const oldSpec = this.project.blockSpecs.get(op);
		const colourSlots = oldSpec
			? specSlotInfo(oldSpec).map(([type]) => 'color' === type.split('.')[0]) : [];
		// Recorded first: rebuilt calls read their slots from the project's spec.
		this.project.recordBlockSpec(op, { blockType, opName: op, specString,
			slotTypes: typeString, defaults: defaults.slice() });
		// A reporter does not chain and a command does not fit a value slot, so
		// a call that changed shape has to leave the place it was standing in.
		if (oldSpec && (oldSpec.blockType !== blockType)) this.ejectCallsOf(op, 'r' === blockType);
		this.updateCallsOf(op, colourSlots);
		if (func) this.rebuildDefinitionsOf(func);
		this.updatePalette();
		// Its own, because updateCallsOf answers early when the spec is missing.
		this.scriptChanged();
	}

	rebuildDefinitionsOf(func) {
		// Replace each definition of func in the pane with one showing its
		// current prototype, keeping its place, its script id and its body.
		const pane = this.scriptsPane();
		for (const old of pane.children.slice()) {
			if (!(old instanceof BlockMorph) || (old.functionDefinition !== func)) continue;
			const body = old.nextBlock();
			if (body) old.removeChild(body);
			const hat = scriptForFunction(func, body);
			hat.mbScriptId = old.mbScriptId;
			hat.setPosition(old.position());
			old.destroy();
			pane.add(hat);
		}
	}

	ejectCallsOf(op, becomesReporter) {
		// Take every call to op out of the script or the function body it sits
		// in and leave it in the scripting area on its own, in the shape its
		// new spec gives it, so the user can pick it up and put it back.
		// Sweeps again while anything moved: an ejected call can carry another
		// call to op inside it, and that one is in a slot of a block the last
		// sweep had not seen.
		let moved = true;
		for (let sweep = 0; moved && (sweep < 100); sweep += 1) {
			moved = false;
			for (const script of this.scriptsPane().children.slice()) {
				if (!(script instanceof BlockMorph)) continue;
				moved = this.ejectCallsFrom(op, becomesReporter, script, null) || moved;
			}
			for (const func of this.project.main.functions) {
				// A definition that is showing was reached through the pane
				// above, because the hat holds the function's own body.
				const showing = this.scriptsPane().children.some((m) => m.functionDefinition === func);
				if (!func.cmdList || showing) continue;
				moved = this.ejectCallsFrom(op, becomesReporter, null, func) || moved;
			}
		}
		this.updateProject();
	}

	ejectCallsFrom(op, becomesReporter, script, func) {
		// Eject each call to op from one script in the pane, or from the body of
		// one function whose definition is not showing, and answer whether any
		// moved. A call already standing on its own is where this would put it,
		// so it is left alone. Each ejection changes the tree, so the next call
		// is looked for afresh.
		const pane = this.scriptsPane();
		let moved = false;
		const gap = 10 * blockScale();
		let at = script ? script.fullBounds().topRight().add(new Point(gap, 0)) : null;
		for (;;) {
			const head = func ? func.cmdList : script;
			if (head == null) return moved;
			const call = head.allBlocks().find((b) => (b.selector === op) && (b.parent !== pane));
			if (call == null) return moved;
			moved = true;
			const node = call.expression();
			if (call === head) {
				// Nothing above it to reattach the rest to, so the rest becomes
				// the body.
				const tail = call.nextBlock();
				if (tail) call.removeChild(tail);
				func.cmdList = tail;
				call.destroy();
			} else if (call instanceof ReporterBlockMorph) {
				call.prepareToBeGrabbed(null);
				call.destroy();
			} else {
				call.extract();
			}
			// Rebuilt rather than reshaped: the shape is decided when a block is
			// built, and nothing turns a command block into a reporter in place.
			const fresh = MB_Parser.blockForDecompiled(
				{ selector: op, args: node.args, isReporter: becomesReporter, next: null });
			if (at) {
				this.addBlockToScriptsAt(fresh, at.x - pane.left(), at.y - pane.top());
				at = at.add(new Point(0, fresh.fullBounds().height() + gap));
			} else {
				this.addToBottom(fresh);
			}
		}
	}

	updateCallsOf(op, colourSlots = []) {
		// Pad or cut every call to op in main's functions and scripts to the
		// inputs its spec declares, and replace a literal of the wrong type with
		// the slot's default. colourSlots says which inputs were colour slots.
		// Everything that calls op is rebuilt, so its calls show the new labels.
		const spec = this.project.blockSpecs.get(op);
		if (spec == null) return;
		const { sections, repeatLast } = specSections(spec);
		const rule = {
			colourSlots,
			minArgs: sections[0].split(/\s+/).filter((w) => '_' === w).length,
			isVariadic: (sections.length > 1) || repeatLast,
			slots: specSlotInfo(spec).map(([type, value]) => {
				type = type.split('.')[0];
				if (('color' === type) && (value == null)) {
					// Marked as filled in here, so a later type change replaces it;
					// a colour the user picked or wrote stays.
					value = { isColor: true, r: 35, g: 190, b: 30, alpha: 255, isDefaultColour: true };
				} else if (value instanceof Color) {
					// A colour default picked in the definition, as a colour node.
					value = { isColor: true, r: value.r, g: value.g, b: value.b, alpha: Math.round(value.a * 255) };
				}
				if (('auto' === type) && (typeof value === 'string') && /^-?\d+$/.test(value)) {
					value = Number(value);
				}
				return [type, value];
			}),
		};
		const fixCalls = (node) => {
			let calls = false;
			forEachExpression(node, (n) => {
				if (n.selector === op) {
					fixedCallArgs(n, rule);
					calls = true;
				}
			});
			return calls;
		};

		for (const func of this.project.main.functions) {
			if (!func.cmdList) continue;
			const node = func.cmdList.expression();
			if (!fixCalls(node)) continue;
			func.cmdList = MB_Parser.blockForDecompiled(node);
			this.rehangDefinitionsOf(func);
		}
		for (const old of this.scriptsPane().children.slice()) {
			if (!(old instanceof BlockMorph) || old.isFunctionDefinition()) continue;
			const node = old.expression();
			if (!fixCalls(node)) continue;
			this.replaceScript(old, MB_Parser.blockForDecompiled(node));
		}
		this.updateProject();
		this.scriptChanged(); // every rebuilt call is a chunk the board has not got
	}

	replaceScript(old, fresh) {
		// Put fresh where old was. It keeps old's id, so its chunk is replaced, not deleted.
		fresh.mbScriptId = old.mbScriptId;
		fresh.setPosition(old.position());
		old.destroy();
		this.scriptsPane().add(fresh);
		if (this.runningChunks.has(old)) {
			this.runningChunks.set(fresh, this.runningChunks.get(old));
			this.runningChunks.delete(old);
			fresh.addHighlight();
		}
	}

	changeOperator(aBlock, newOp) {
		// Make aBlock call newOp with the inputs it has, and rebuild its script to match.
		aBlock.selector = newOp;
		this.rebuildScriptOf(aBlock);
	}

	changeVar(aBlock, varName) {
		// Make the variable reporter aBlock read varName, and rebuild its script to match.
		aBlock.blockSpec = varName;
		this.rebuildScriptOf(aBlock);
	}

	rebuildScriptOf(aBlock) {
		// Rebuild the script aBlock is in from its expression, after aBlock changed in place.
		const top = aBlock.topBlock();
		if (top.isFunctionDefinition()) {
			const func = top.functionDefinition;
			func.cmdList = MB_Parser.blockForDecompiled(top.nextBlock().expression());
			this.rehangDefinitionsOf(func);
		} else {
			this.replaceScript(top, MB_Parser.blockForDecompiled(top.expression()));
		}
		this.updateProject();
		this.scriptChanged();
		aBlock.fixLayout();
	}

	rehangDefinitionsOf(func) {
		// Give each definition of func in the pane the function's current body.
		let first = true;
		for (const hat of this.scriptsPane().children) {
			if (!(hat instanceof BlockMorph) || (hat.functionDefinition !== func)) continue;
			if (hat.nextBlock()) hat.removeChild(hat.nextBlock());
			const body = (first || !func.cmdList) ? func.cmdList : func.cmdList.fullCopy();
			if (body) hat.nextBlock(body);
			first = false;
		}
	}

	addToBottom(aBlock) {
		// Put aBlock in the pane, below the lowest script and level with the
		// leftmost one.
		const pane = this.scriptsPane();
		const scripts = pane.children.filter((m) => m instanceof BlockMorph);
		let left = pane.left() + (50 * blockScale());
		let bottom = pane.top();
		for (const script of scripts) {
			left = Math.min(left, script.fullBounds().left());
			bottom = Math.max(bottom, script.fullBounds().bottom());
		}
		aBlock.setPosition(new Point(left, bottom + (10 * blockScale())));
		pane.add(aBlock);
		pane.adjustBounds();
		this.updateProject();
	}

	watchProjectVariables() {
		this.project.onVariableChange = () => this.storeUndoState();
	}

	storeUndoState() {
		// At most 51 code strings: the state being stored and 50 to step back through.
		if (this.undoStack.length > 50) this.undoStack.shift();
		this.undoStack.push(this.project.codeString());
		this.redoStack = [];
		this.undoStateChanged();
	}

	undoAvailable() { return this.undoStack.length > 0; }
	redoAvailable() { return this.redoStack.length > 0; }

	undoStateChanged() {
		fireIDEEvent('scripts.undoAvailable', this.undoAvailable());
		fireIDEEvent('scripts.redoAvailable', this.redoAvailable());
	}

	async restoreUndoState(source) {
		// Undo, redo and a language change share this path. Each hands over the code
		// string it wants shown, and the project reloads from it in place, so the code
		// manager and its compiler keep looking at the project the user sees.
		this.saveNeeded = false;
		this.project.loadFromString(source ?? ''); // nothing left to undo leaves an empty project
		this.markImplementationLibs();
		this.watchProjectVariables();
		this.removeAllScripts();
		for (const [x, y, script] of this.project.main.scripts) {
			this.addBlockToScriptsAt(script, x, y);
		}
		this.project.main.assignScriptIds();
		this.updatePalette(); // the restored project may declare other variables and blocks
		this.codeManager.recompileNeeded();
		await this.codeManager.syncScripts();
	}

	markImplementationLibs() {
		// Mark each listed library that another one in the project still depends on as
		// an implementation. A name stays after its library is removed, so undoing the
		// removal hides it again.
		const served = new Set();
		for (const lib of this.project.libraries.values()) {
			for (const dep of lib.dependencyNames()) if (dep.startsWith('_')) served.add(dep.slice(1));
		}
		for (const libName of this.implementationLibs) {
			if (served.has(libName)) this.project.libraryNamed(libName)?.beImplementation();
		}
	}

	cancelScriptEdit() {
		// Undo and redo rebuild the scripts, so an edit open in one of them can only be dropped.
		const cursor = world.cursor;
		if (cursor && cursor.target.allParents().includes(this.scriptsPane())) cursor.cancel();
	}

	async undo() {
		this.cancelScriptEdit();
		if (this.undoStack.length) this.redoStack.push(this.undoStack.pop());
		await this.restoreUndoState(this.undoStack.at(-1));
		this.undoStateChanged();
	}

	async redo() {
		this.cancelScriptEdit();
		if (this.redoStack.length) {
			const source = this.redoStack.pop();
			this.undoStack.push(source);
			await this.restoreUndoState(source);
		}
		this.undoStateChanged();
	}

	async updateAfterLanguageChange() {
		// Reconstruct all scripts with the new translation.

		if (this.scripts == null) return; // not yet initialized
		// storeIDEProperty fires 'board.type' only when it changes, so fire it
		// here for the Connect label to follow the language.
		if ((typeof IDE != 'undefined') && IDE.board && (IDE.board.type != null)) {
			IDE.fireEvent('board.type', IDE.board.type);
		}
		this.endOpenEdit();
		MB_BlockSearchBox.close(); // its index holds the old language's words
		await this.restoreUndoState(this.project.codeString());
	}

	readCustomTranslationFile() {
		// Let the user choose a .po file and use it as a language named after the
		// file. It is not saved as the locale: the server has no such file to load.
		const inp = document.createElement('input');
		inp.type = 'file';
		inp.style.display = 'none';
		inp.accept = '.po';
		inp.addEventListener('cancel', () => inp.remove());
		inp.addEventListener('change', async () => {
			inp.remove();
			const file = inp.files[0];
			if (file) await this.installTranslation(await file.text(), file.name.replace(/\.[^.]*$/, ''));
		});
		document.body.appendChild(inp);
		inp.click();
	}

	async installTranslation(text, langName) {
		// Use the text of a .po file as the strings of the named language.
		GetText.locales[langName] = {};
		GetText.parseLocale(text, langName);
		GetText.currentLocale = langName;
		GetText.localizable.forEach((e) => e.localize());
		await this.updateAfterLanguageChange();
	}

	blockSizePercent() { return this.blockSize; }

	resizeBlock(block, fontFactor, scale = SyntaxElementMorph.prototype.scale) {
		// TextMorph includes multi-line input text, which is separate from StringMorph.
		const parts = block.allChildren();
		// Laid out from the bottom up, as in relayoutScript.
		SyntaxElementMorph.prototype.fixesParentLayout = false;
		try {
			for (const part of parts) {
				part.pixelsPerUnit = 2; // a picture is not drawn at the world's zoom
				if (part instanceof SyntaxElementMorph) part.setScale(scale);
				if (part instanceof BlockExpanderMorph) part.setExtent(part.extent().multiplyBy(fontFactor));
				if (part instanceof StringMorph || part instanceof TextMorph) {
					part.setFontSize(part.fontSize * fontFactor);
					part.fixLayout();
					part.rerender();
				}
			}
			for (const part of parts.reverse()) {
				// a prototype's row is laid out only from below, after its inputs have grown
				if ((part instanceof SyntaxElementMorph) || (part instanceof BlockSectionDefinitionMorph)) part.fixLayout();
			}
		} finally {
			SyntaxElementMorph.prototype.fixesParentLayout = true;
		}
	}

	relayoutBlocks() {
		for (const block of this.scripts.children) {
			if (block instanceof BlockMorph) this.relayoutScript(block);
		}
		this.updatePalette();
	}

	relayoutScript(block) {
		// Block text height is rounded to half a CSS pixel at the world's zoom, so it
		// changes with the zoom. A definition whose details are hidden holds its
		// inputs' declarations off the tree, and a prototype's row is laid out only
		// from below, so both are collected and laid out here as well.
		const partsOf = (m, out = []) => {
			out.push(m);
			m.children.forEach((child) => partsOf(child, out));
			if (m.declaration && !m.children.includes(m.declaration)) partsOf(m.declaration, out);
			return out;
		};
		const parts = partsOf(block);
		// Each part is laid out after the parts inside it, so no part needs to lay out
		// its parent; with that on, each would lay out every block above it.
		SyntaxElementMorph.prototype.fixesParentLayout = false;
		try {
			for (const part of parts) {
				if (part instanceof StringMorph || part instanceof TextMorph) {
					part.fixLayout(true);
					part.rerender();
				}
			}
			for (const part of parts.reverse()) {
				if ((part instanceof SyntaxElementMorph) || (part instanceof InputDeclarationMorph) ||
						(part instanceof BlockSectionDefinitionMorph) || (part instanceof BlockExpanderMorph)) {
					part.fixLayout();
				}
			}
		} finally {
			SyntaxElementMorph.prototype.fixesParentLayout = true;
		}
		block.fullChanged();
	}

	applyBlockSize(percent) {
		// Keep script positions in project file units while changing the rendered scale.
		this.blockSize = percent;
		const oldZoom = ZOOM;
		const scrolled = this.palette ? this.palette.topLeft().subtract(this.palette.contents.topLeft()) : null;
		world.zoom(Math.max(Math.min(percent, 250), 50) / 100);
		if ((ZOOM !== oldZoom) && this.scripts) this.relayoutBlocks();
		if (ZOOM !== oldZoom) {
			// An open file or colour picker was sized at the old zoom.
			const picker = (typeof MB_FilePicker !== 'undefined') && MB_FilePicker.findOpen(world);
			if (picker) picker.removeFromOwner();
			const colorPicker = detect(world.children, (m) => m instanceof ColorSlotPickerMorph);
			if (colorPicker) {
				// an edit in one of its boxes would go on taking keys
				if (world.cursor && colorPicker.allChildren().includes(world.cursor.target)) world.stopEditing();
				colorPicker.destroy();
			}
		}
		// A wheel notch scrolls 120 screen pixels, as in GP; morphic scrolls in scene units.
		// Both settings objects: the first touch event swaps MorphicPreferences to the second.
		standardSettings.mouseScrollAmount = touchScreenSettings.mouseScrollAmount = 120 / ZOOM;
		IDE.resize();
		if (scrolled && (ZOOM !== oldZoom)) {
			// The palette, rebuilt at the new size, keeps where it was scrolled to as
			// far as its new contents allow.
			this.palette.contents.setPosition(this.palette.position());
			this.palette.scrollX(-scrolled.x);
			this.palette.scrollY(-scrolled.y);
			this.palette.adjustScrollBars();
		}
	}

	async setBlockScalePercent(percent) {
		if (Number.isFinite(percent) && percent >= 25 && percent <= 300) {
			this.applyBlockSize(percent);
			const prefs = this.readUserPreferences();
			prefs.blockSizePercent = percent;
			localStorage['user-prefs'] = JSON.stringify(prefs);
			this.blockSize = percent;
		}
		await this.codeManager.syncScripts();
		IDE.recreateScriptControls();
	}

	zoomIn() {
		for (const level of [50, 75, 100, 125, 150, 200, 250]) {
			if (level > this.blockSize) return this.setBlockScalePercent(level);
		}
	}

	zoomOut() {
		for (const level of [250, 200, 150, 125, 100, 75, 50]) {
			if (level < this.blockSize) return this.setBlockScalePercent(level);
		}
	}

	restoreZoom() {
		return this.setBlockScalePercent(isMobile() ? 125 : 100);
	}

	readUserPreferences() {
		try {
			const prefs = JSON.parse(localStorage['user-prefs'] || '{}');
			return prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
		} catch (e) {
			return {};
		}
	}

	saveToUserPreferences(key, value) {
		const prefs = this.readUserPreferences();
		prefs[key] = value;
		localStorage['user-prefs'] = JSON.stringify(prefs);
	}

	// File operations

	async canReplaceCurrentProject() {
		// Ask before discarding work, as GP does (MicroBlocksEditor.gp:203).
		// updateProject() first, or a block the user has just dragged into the
		// pane is not in the project yet and does not count as work.
		this.updateProject();
		if (!this.project.hasUserCode()) return true;
		return this.confirm(localized('Discard current project?'), false);
	}

	hasUnsavedEdits() {
		// Whether a reload or a tab close would lose work: the project was edited
		// since it was last opened or saved, and there is something left in it.
		// updateProject() first, as canReplaceCurrentProject does, or a block the
		// user has just dragged into the pane is not in the project yet.
		this.updateProject();
		return this.unsavedEdits && this.project.hasUserCode();
	}

	confirm(question, closedAnswer) {
		// Answer a promise of true or false from the chrome's dialog, as GP's Page confirm
		// does, or from the browser's own on a page without the chrome. A window closed
		// unanswered answers closedAnswer if one is given, and otherwise never.
		if (typeof FloatingWindow === 'undefined') return Promise.resolve(confirm(question));
		return new Promise((resolve) => askChrome('window.confirm',
			{ title: null, text: question, yesLabel: null, noLabel: null }, resolve,
			(closedAnswer === undefined) ? null : () => resolve(closedAnswer)));
	}

	informAndWait(msg, title) {
		// Answer a promise of true once the user has read msg and clicked Ok. A window
		// closed without clicking Ok never answers.
		if (typeof FloatingWindow === 'undefined') { alert(msg); return Promise.resolve(true); }
		return new Promise((resolve) => askChrome('window.inform',
			{ title: title || null, text: String(msg) }, resolve));
	}

	prompt(question, defaultValue, editRule, details) {
		// Answer a promise of the text entered, or null, from the chrome's dialog, as GP's
		// Page prompt does, or from the browser's own on a page without the chrome.
		// details is shown under the question.
		if (typeof FloatingWindow === 'undefined') return Promise.resolve(prompt(question, defaultValue));
		return new Promise((resolve) => askChrome('window.prompt',
			{ title: question, text: details || null, default: defaultValue, editRule: editRule }, resolve));
	}

	async newProject() {
		if (!(await this.canReplaceCurrentProject())) return;
		// A connect's download still running would carry on into the board this erases.
		// An erase that fails is reported, and New still goes on.
		await this.withBoardTurn(() => this.clearProject().catch((e) => this.reportUncaught(e)));
		// A connected board's libraries come back, as they do on connect,
		// then a new project starts on Output.
		await MB_connection.installBoardSpecificBlocks();
		this.updateLibraryList();
		this.selectCategory('cat;Output');
	}

	clearProject() {
		this.closeAllDialogs();
		this.project = new MB_Project();
		this.watchProjectVariables();
		this.codeManager = new MB_CodeManager(this.project);
		this.projectName = null;
		MB_connection.setCodeManager(this.codeManager);
		this.removeAllScripts();
		this.scrollScriptsToTopLeft();
		this.updateProjectProperties();

		// Replacing the project erases what the board still holds. Answered rather
		// than awaited, so a caller that downloads afterwards can wait on it and
		// does not have to send a second erase of its own.
		const cleared = MB_connection.clearBoardIfConnected();
		// The empty project is an undo state of its own, so undo can return to it.
		this.storeUndoState();

		// Last before the return, because removeAllScripts above destroys blocks and
		// each of those is an edit. An empty project has nothing to lose.
		this.unsavedEdits = false;
		if (this.autosave) this.autosave.replaced();
		return cleared;
	}

	closeAllDialogs() {
		// Close whatever the old project left open: everything on the world but the
		// two panes and the divider between them, the chrome's windows (the graph among them),
		// the graph's samples and the spinner.
		// A block in the hand stays, since the hand is not a child of the world.
		const keep = [this.palette, this.scriptsFrame, this.paletteResizer];
		for (const m of world.children.slice()) {
			if (!keep.includes(m)) m.destroy();
		}
		// The port also runs with no DOM, and with a partial one.
		if ((typeof document !== 'undefined') && (typeof document.querySelectorAll === 'function')) {
			document.querySelectorAll('win-').forEach((w) => w.remove());
		}
		if (this.spinnerShowing) fireIDEEvent('spinner.hide');
		this.clearLoggedData();
	}

	updateProjectProperties() {
		// The chrome shows the title without its extension and offers the custom block
		// items when there are any, as GP's updateTitle and setProperty calls do.
		storeIDEProperty('project.title', (this.projectName || '').replace(/\.[^.]*$/, ''));
		storeIDEProperty('project.hasCustomBlocks', this.project.main.functions.length > 0);
	}

	async saveProject() {
		// Write the project to a file the user names in the browser's save dialog, or
		// to a download where there is no dialog. A .ubp name becomes the project's name.

		this.endOpenEdit();
		this.updateProject();
		let name = this.projectName || 'Untitled';
		if (!name.endsWith('.ubp')) name += '.ubp';
		const wasUnsaved = this.unsavedEdits;
		this.unsavedEdits = false; // an edit made while the dialog is open sets it again
		let saved = null;
		try {
			saved = await this.saveFileWithDialog(this.project.codeString(), name, 'project', 'text/plain');
		} catch (e) {
			this.reportError(e); // e.g. a folder the browser may not write to
		}
		if (saved == null) {
			this.unsavedEdits = this.unsavedEdits || wasUnsaved;
			return;
		}
		if (saved.name.endsWith('.ubp')) {
			this.projectName = saved.name;
			this.updateProjectProperties();
		}
		if (this.autosave) this.autosave.saved(saved.downloaded);
	}

	async saveFileWithDialog(data, fileName, id, mimeType) {
		// Answer the name the user saved under and whether it went to a download, or
		// null if they cancelled. id lets the browser remember the last folder used for
		// each kind of file.
		if ((typeof window !== 'undefined') && (typeof window.showSaveFilePicker === 'function')) {
			const ext = fileName.slice(fileName.lastIndexOf('.'));
			let handle = null;
			try {
				handle = await window.showSaveFilePicker({
					suggestedName: fileName, id: id, types: [{ accept: { [mimeType]: [ext] } }] });
			} catch (error) {
				if ('AbortError' == error.name) return null;
				// otherwise the dialog was refused, e.g. for want of a user gesture: download instead
			}
			if (handle) {
				const writable = await handle.createWritable();
				await writable.write(new Blob([data]));
				await writable.close(); // the file is written only once close succeeds
				return { name: handle.name, downloaded: false };
			}
		}
		this.saveDataAsFile(data, fileName, mimeType);
		return { name: fileName, downloaded: true };
	}

	saveTextAsFile(text, fileName) {
		this.saveDataAsFile(text, fileName, 'text/plain');
	}

	saveDataAsFile(data, fileName, mimeType = 'application/octet-stream') {
		// A download is all a web page can do; there is no file system to
		// write to and no path to write it at. data is text or bytes.

		const url = URL.createObjectURL(new Blob([data], { type: mimeType }));
		const link = document.createElement('a');
		link.href = url;
		link.download = fileName;
		document.body.appendChild(link);
		link.click();
		document.body.removeChild(link);
		URL.revokeObjectURL(url);
	}

	scriptsPicturePNG() {
		// The scripts pane as PNG bytes. A canvas is the only thing in a browser
		// that draws one, and toDataURL the only synchronous way to read it back;
		// a page without a real canvas answers an empty string, and gets null.
		// It is drawn at a script picture's pixels per block unit. Past its canvas
		// size limit, 16384 squared in area on desktop browsers and less on iOS, a
		// browser throws or answers an empty picture, so a large pane is drawn
		// smaller to fit, then at half the scale each time that fails.

		const pane = this.scriptsPane();
		const box = pane.scriptsBounds();
		if (!box) return null; // no scripts
		const px = 2 * this.exportedScriptScale; // as in exportScriptImage; pane units are block units
		const w = box.width() * px, h = box.height() * px;
		let scale = px * Math.min(1, 32000 / w, 32000 / h, Math.sqrt((0.99 * 16384 * 16384) / (w * h)));
		for (let i = 0; i < 5; i++, scale /= 2) {
			let pngBytes = null;
			try { pngBytes = this.canvasPNG(pane.scriptsPicture(scale)); } catch (e) { } // past the limit
			if (pngBytes) return pngBytes;
		}
		return null;
	}

	canvasPNG(canvas) {
		const url = canvas.toDataURL('image/png');
		const base64 = url.slice(url.indexOf(',') + 1);
		if (!base64) return null;
		const binary = atob(base64);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes;
	}

	saveScriptsImage() {
		// A picture of every script, carrying the scripts as text so that the
		// wiki and any MicroBlocks IDE can read them back out of it. It is drawn
		// at the exported script scale, as a picture of one script is, whatever the
		// block size and the screen, or smaller if the browser cannot hold it.

		this.endOpenEdit(); // drawn and written with the typed value
		if (!this.scriptsPane().scriptsBounds()) return; // no scripts
		const pngBytes = this.scriptsPicturePNG();
		if (pngBytes == null) {
			// a page that cannot encode even a tiny canvas has no picture at any size
			if (this.canvasPNG(newCanvas(new Point(1, 1)))) this.inform(localized('The scripts are too large to save as a picture.'));
			return;
		}
		const withText = MB_ScriptPicture.addScriptText(pngBytes, this.allScriptsString());
		this.saveDataAsFile(new Uint8Array(withText), 'allScripts' + Date.now() + '.png', 'image/png');
	}

	exportScriptImage(topBlock, result = null, isError = false) {
		// Save a PNG picture of the given script at the export scale, carrying the script's text.
		// If result is not null, include a speech bubble showing the result.

		const start = Date.now();
		const scale = this.exportedScriptScale;
		const px = 2 * scale; // image pixels per block unit, doubled for high resolution
		const script = this.scaledScriptCopy(topBlock, px);
		const fb = script.fullBounds();
		let scriptW = fb.width();
		let scriptH = fb.height();
		if (this.isReporterScript(topBlock)) {
			scriptH += 2 * px; // padding to align reporter and command block bottoms in the Wiki
		}

		let bubble = null, bubbleW = 0, bubbleH = 0, bubbleInsetX = 0, bubbleInsetY = 0;
		if (result != null) {
			bubble = new MB_ResultBubbleMorph(result, isError, px);
			bubbleW = bubble.fullBounds().width();
			bubbleH = bubble.fullBounds().height();
			bubbleInsetX = 15 * scale;
			bubbleInsetY = 15 * scale;
			if (topBlock instanceof HatBlockMorph) bubbleInsetY = (script.height() / 2) + (3 * scale);
		}

		// add an extra pixel all around to allow for anti-aliasing
		scriptW += 2;
		scriptH += 2;

		let pic = newCanvas(new Point(scriptW + bubbleW - bubbleInsetX, scriptH + bubbleH - bubbleInsetY), true);
		const ctx = pic.getContext('2d');
		ctx.drawImage(script.fullImage(), 1, (bubbleH - bubbleInsetY) + 1);
		if (bubble) {
			const adjustment = Math.round(6 * scale); // the bubble's bounds are slightly too large
			const x = (script.width() - bubbleInsetX) + adjustment;
			ctx.drawImage(bubble.fullImage(), x, -adjustment);
			if (topBlock instanceof HatBlockMorph) pic = cropTransparent(pic); // remove extra space
		}

		const pngBytes = this.canvasPNG(pic);
		if (pngBytes == null) return;
		const withText = MB_ScriptPicture.addScriptText(pngBytes, this.scriptStringFor(topBlock));
		if ((Date.now() - start) > 4500) {
			// after ~4.5 seconds the browser wants a click before it will save a file
			this.inform(localized('PNG preparation complete.'));
		}
		this.saveDataAsFile(new Uint8Array(withText), 'scriptImage' + Math.round(performance.now()) + '.png', 'image/png');
	}

	scaledScriptCopy(topBlock, px) {
		// A copy of the script laid out at px pixels per block unit, so it draws sharp at that size.
		const copy = topBlock.fullCopy();
		this.resizeBlock(copy, px, px);
		return copy;
	}

	isReporterScript(topBlock) {
		// A definition counts as the block it defines.
		if (!topBlock.isFunctionDefinition()) return topBlock instanceof ReporterBlockMorph;
		const spec = this.project.blockSpecs.get(topBlock.definedFunctionName());
		return (spec != null) && ('r' === spec.blockType);
	}

	exportScriptImageWithResult(aBlock) {
		// Run the script and save its picture when the result arrives (see exportResultImage).

		const topBlock = aBlock.topBlock();
		if (topBlock.isFunctionDefinition()) return;
		this.blockForResultImage = topBlock;
		if (!this.codeManager.isRunning(topBlock)) this.codeManager.evalOnBoard(topBlock);
	}

	exportResultImage(aBlock, value, isError) {
		if ((aBlock == null) || (aBlock !== this.blockForResultImage)) return;
		this.blockForResultImage = null;
		// show the result bubble briefly before saving
		setTimeout(() => this.exportScriptImage(aBlock, value, isError), 500);
	}

	browserReadBytes(handler) {
		// Choose any file and hand its bytes to handler, for the board's own file
		// system, where a file is not a project and not text.

		const inp = document.createElement('input');
		inp.type = 'file';
		inp.style.display = 'none';
		inp.addEventListener('cancel', () => inp.remove());
		inp.addEventListener('change', async () => {
			inp.remove();
			const file = inp.files[0];
			if (file) await handler(file.name, new Uint8Array(await file.arrayBuffer()));
		});
		document.body.appendChild(inp);
		inp.click();
	}

	chromeMenu(items) {
		// The chrome draws the menu; items are '-' or [label, action, tip].
		return chromeMenuFor(world, items);
	}

	// ***** The board's file system *****

	async uploadFileToBoard() {
		// Put a file the user chooses onto the board. The chooser takes any file,
		// not just a project.

		await this.browserReadBytes((fileName, bytes) => this.writeFileToBoard(fileName, bytes));
	}

	async writeFileToBoard(fileName, bytes) {
		// Another transfer is running, and its spinner is the one showing.
		if (MB_connection.busy()) return false;
		return this.withTransferSpinner('Writing file to board...', fileName,
			() => MB_connection.writeFileToBoard(fileName, bytes));
	}

	async downloadFileFromBoard() {
		// The order is the point: list, offer a menu, read the chosen file, ask,
		// then save.

		const files = await MB_connection.getFileListFromBoard();
		if (files == null) return;
		// The code store is a file on the board and is not one a user wants.
		const names = Object.keys(files).filter((name) => 'ublockscode' !== name).sort();
		if (0 === names.length) return this.inform(localized('No files on board.'));
		this.chromeMenu(names.map((name) => [name, () => this.readAndSaveFile(name, files[name])]));
	}

	async readAndSaveFile(fileName, fileSize) {
		const bytes = await this.withTransferSpinner('Reading file from board...', fileName,
			() => MB_connection.readFileFromBoard(fileName, fileSize));
		// Null is a transfer the board did not finish, which is not an empty file.
		if (bytes == null) return;
		if (!(await this.confirm(localized('Save file?')))) return;
		this.saveDataAsFile(bytes, fileName);
	}

	async snapshotCode() {
		// Ask the board to save its code in a file, named by the user.
		const title = (this.projectName || '').replace(/\.[^.]*$/, '');
		MB_connection.snapshotCode(await this.prompt(localized('Code file name?'), title));
	}

	openVMFolder() {
		// The server's folder of VM builds, the pilot one when the IDE is a pilot.
		window.open('https://microblocks.fun/downloads/' + (this.isPilot ? 'pilot' : 'latest') + '/vm/', '_blank');
	}

	async toggleBLE() {
		// Not a toggle, despite the endpoint's name: it asks and sends the answer
		// either way, so declining sends 0.
		const allow = await this.confirm(localized('Allow the attached board to be connected via BLE?'));
		MB_connection.sendMsg('enableBLEMsg', allow ? 1 : 0);
	}

	openProjectMenu() {
		// Show the file picker on the built-in projects. Its Computer button
		// leads to the browser's chooser.

		const open = document.querySelector('.window.browser');
		if (open) { open.remove(); }
		(new FileBrowser(
					path => MB_editor.openProjectFromFile(path),
					'Examples',
					['.ubp', '.gpp'])
				).popUp()
	}

	openProject() {
		// Cancelling the picker asks nothing: openProjectFromString asks once a file is chosen.
		this.importLocalFile((fileName, contents) => this.openProjectFromString(contents, fileName));
	}

	async openProjectFromString(contents, name, clearFirst = true) {
		if (!MB_Project.isProjectText(contents)) {
			// Opening it would replace the project, and the board's code, with
			// whatever part of it could be read.
			this.inform(localized('Could not read: ') + name);
			return;
		}
		if (!(await MB_editor.canReplaceCurrentProject())) return;
		// Asked before anything is cleared, so the open project and the board stay as
		// they are until every question is answered.
		const libraryUpdates = await new MB_Project().checkForNewerLibraryVersions(contents);
		// Loaded before anything is cleared, so a file that fails to load leaves the
		// open project and the board alone. A block takes its label from the
		// editor's project, so the new one stands in for it while it loads. With no
		// code manager, loading cannot mark the open project's code for recompiling.
		const openProject = MB_editor.project, openCodeManager = MB_editor.codeManager;
		const project = new MB_Project();
		MB_editor.project = project;
		MB_editor.codeManager = null;
		try {
			project.loadFromString(contents, libraryUpdates);
		} catch (e) {
			console.error('Could not read:', name, e);
			this.inform(localized('Could not read: ') + name);
			return;
		} finally {
			MB_editor.project = openProject;
			MB_editor.codeManager = openCodeManager;
		}
		// A script line with no body has nothing to show.
		project.main.scripts = project.main.scripts.filter((entry) => entry[2] != null);
		// A connect's download still running would carry on into the board this one is sent to.
		const endTurn = await this.takeBoardTurn();
		try {
			// clearFirst decides whether the empty project becomes an undo state before
			// the new one is shown, because clearProject stores one. Clearing therefore
			// adds a step for undo to stop at. A dropped file passes false and skips it.
			const cleared = clearFirst ? MB_editor.clearProject() : null;
			// Without clearProject the old scripts stay on screen, and the next save keeps them.
			if (!clearFirst) {
				MB_editor.removeAllScripts();
				MB_editor.scrollScriptsToTopLeft();
				if (MB_editor.autosave) MB_editor.autosave.replaced(); // as clearProject does
			}
			MB_editor.saveNeeded = false; // don't save scripts while project is loading, as GP does
			MB_editor.project = project;
			MB_editor.implementationLibs.clear(); // an opened project's libraries are all its own
			MB_editor.watchProjectVariables();
			MB_editor.project.main.scripts.forEach( (entry) => {
				let x = entry[0], y = entry[1], script = entry[2];
				MB_editor.addBlockToScriptsAt(script, x, y);
			});
			MB_editor.codeManager = new MB_CodeManager(MB_editor.project);
			MB_editor.projectName = name;
			MB_connection.setCodeManager(MB_editor.codeManager);
			MB_editor.updateProjectProperties();

			// Without the erase the project that was open keeps running on the board.
			// Awaited: the download below must not overtake the erase. clearProject
			// has already sent one when it ran, so waiting on that is the whole of
			// it; sending a second erases an already empty board and stops it twice.
			await (cleared || MB_connection.clearBoardIfConnected());
			MB_editor.updateLibraryList(); // its libraries, variables and functions reach the palette
			console.log("Loaded:", name,
				MB_editor.project.main.scripts.length, 'scripts,',
				MB_editor.project.allFunctions().length, 'functions'
			);
			// Opening a project ends by downloading it to a connected board.
			await MB_editor.codeManager.saveAllChunksAfterLoad();
		} finally {
			endTurn();
		}
		// Keep the opened project as the state an edit can undo back to.
		MB_editor.storeUndoState();
		// Last, for the same reason as in clearProject: loading the project
		// destroys and builds blocks, and each of those is an edit.
		MB_editor.unsavedEdits = false;
		MB_editor.reportFunctionsInSeveralLibraries();
	}

	reportFunctionsInSeveralLibraries() {
		const duplicates = this.project.functionsInSeveralLibraries();
		if (duplicates.length > 0) {
			this.inform(localized('These functions are defined in more than one library, so only one of each is used:') +
				' ' + duplicates.join('; ') + '.');
		}
	}

	async importFromURL(url) {
		// Open what a page address carries: a scripts fragment is pasted into the
		// project and a project parameter replaces it, fetched first when it names
		// a web address. An address carrying neither does nothing.

		const link = MB_ScriptExchange.fromURL(url);
		if (link == null) return;
		if ('scripts' === link.kind) return this.pasteScripts(link.text);
		if ('projectLink' === link.kind) {
			let text;
			try {
				const response = await fetch(link.url);
				if (!response.ok) throw new Error(response.status + ' ' + response.statusText);
				text = await response.text();
			} catch (error) {
				console.error('Could not read:', link.url, error);
				this.inform(localized('Could not read: ') + link.url);
				return;
			}
			return this.openProjectFromString(text, link.name);
		}
		if (!MB_ScriptExchange.isCompleteProject(link.text)) {
			// Half a link loads half a project over the one the user had.
			this.inform(localized('This link is incomplete and was not opened.'));
			return;
		}
		return this.openProjectFromString(link.text, link.name);
	}

	async openProjectFromFile(location) {
		// Open a built-in project, such as one chosen in the file picker.

		this.lastProjectFolder = location.slice(0, location.lastIndexOf('/') + 1);
		const data = await MB_Files.readFile(location);
		if (data === undefined) {
			this.inform(localized('Could not read: ') + location);
			return;
		}
		await this.openProjectFromString(data, location.slice(location.lastIndexOf('/') + 1));
	}

	browserReadFile(ext) {
		// Let the user choose a file with the browser's file chooser, limited to
		// the extension if one is given. The file is read as a dropped one is.

		const inp = document.createElement('input');
		inp.type = 'file';
		inp.style.display = 'none';
		if (ext) inp.accept = '.' + ext;
		inp.addEventListener('cancel', () => inp.remove());
		inp.addEventListener('change', async () => {
			inp.remove();
			const file = inp.files[0];
			if (file) await this.openDroppedFile(file);
		});
		document.body.appendChild(inp);
		inp.click();
	}

	async processDroppedFile(fileName, data) {
		// Act on a file by its extension: a project, a library, graph data, a picture,
		// ESP firmware or a translation. Any other file is written to the board.
		// data is the file's text for a project, library, graph data or translation, else its bytes.

		const name = fileName.toLowerCase();
		if (name.endsWith('.ubp') || name.endsWith('.ubp.txt')) await this.openProjectFromString(data, fileName, false);
		else if (name.endsWith('.ubl')) {
			if (await this.importLibraryFromString(data, fileName)) {
				await this.withBoardTurn(() => this.codeManager.saveAllChunksAfterLoad());
			}
		}
		else if (name.endsWith('.csv')) this.importLoggedData(data);
		else if (MB_Editor.isScriptPicture(name)) await this.importFromPNG(data);
		else if (name.endsWith('.bin')) await MB_Firmware.installFirmwareFile(fileName, data);
		else if (name.endsWith('.po')) await this.installTranslation(data, MB_Editor.droppedTranslationName(fileName));
		else await this.writeFileToBoard(fileName, data);
	}

	async processDroppedText(text) {
		// A link dragged from another page opens what it points at, if that is
		// something the IDE opens. Any other text becomes a comment at the hand.
		if (!text.startsWith('http')) return this.addCommentAtHand(text);
		await this.openURL(text.split(/\r\n|\r|\n/)[0], false);
	}

	async openFromURL() {
		// Ask for a web address and open what it points at, as a dropped link is opened.
		let url = String((await this.prompt(localized('URL?'), 'https://')) || '').trim();
		if (!url || ('https://' === url)) return; // cancelled, or nothing typed
		url = url.replace(/^https?:/i, (scheme) => scheme.toLowerCase());
		IDE.spinner.show('Fetching...');
		if (!(url.startsWith('http') && (await this.openURL(url, true)))) {
			this.inform(localized('Invalid URL'));
		}
		IDE.spinner.hide();
		return url;
	}

	async openURL(url, clearFirst) {
		// Open a link carrying project= or scripts=, or fetch a project, library or
		// script picture and open it. Answers false for an address that is none of
		// these. clearFirst is passed to openProjectFromString for a project.

		if (MB_ScriptExchange.fromURL(url)) {
			await this.importFromURL(url);
			return true;
		}
		const path = url.split(/[?#]/)[0]; // a query or a line anchor does not change the file
		if (!['.ubp', '.ubl', '.png'].some((ext) => path.toLowerCase().endsWith(ext))) return false;
		const address = url.split('#')[0];
		let fileName = path.slice(path.lastIndexOf('/') + 1);
		try { fileName = decodeURIComponent(fileName); } catch (e) { /* not encoded: keep it as it is */ }
		let data;
		try {
			// A web page cannot read a Codeberg or GitHub file page, but can read the file's own address.
			const response = await fetch(MB_Editor.repositoryFileURL(path) || address);
			if (!response.ok) throw new Error(response.status + ' ' + response.statusText);
			data = MB_Editor.isTextFile(fileName)
				? await response.text() : new Uint8Array(await response.arrayBuffer());
		} catch (error) {
			console.error('Could not read:', url, error);
			this.inform(localized('Could not read: ') + url);
			return true;
		}
		if (fileName.toLowerCase().endsWith('.ubl')) {
			// Given the address, the library keeps it as the source the reload verb reads.
			if (await this.importLibraryFromString(data, address)) {
				await this.withBoardTurn(() => this.codeManager.saveAllChunksAfterLoad());
			}
		} else if (fileName.toLowerCase().endsWith('.ubp')) {
			await this.openProjectFromString(data, fileName, clearFirst);
		} else {
			await this.processDroppedFile(fileName, data);
		}
		return true;
	}

	addCommentAtHand(text) {
		const comment = MB_Parser.blockForDecompiled(
			{ selector: 'comment', args: [text], isReporter: false, next: null });
		const pane = this.scriptsPane();
		const hand = world.hand.position();
		this.addBlockToScriptsAt(comment, hand.x - pane.left(), hand.y - pane.top());
		this.scriptChanged();
	}

	importLoggedData(text) {
		// Replace the graph's data with the file's: one sample a line, its values
		// separated by a comma and a space.
		const lines = text.replaceAll(',', '').split(/\r\n|\r|\n/);
		if (lines[lines.length - 1] === '') lines.pop(); // the final newline
		this.clearLoggedData();
		for (const line of lines) this.addLoggedData(line);
	}

	static droppedTranslationName(fileName) {
		// A dropped .po replaces the current language's strings. English is what
		// every other language falls back to, so it keeps its own and the file
		// becomes a language named after it.
		const current = GetText.currentLocale;
		return (!current || current === 'en') ? fileName.replace(/\.[^.]*$/, '') : current;
	}

	static isTextFile(fileName) {
		// A project, a library, graph data or a translation. Every other file is read as bytes.
		const name = fileName.toLowerCase();
		return ['.ubp', '.ubp.txt', '.ubl', '.csv', '.po'].some((ext) => name.endsWith(ext));
	}

	static isScriptPicture(fileName) {
		// A picture has to be read as bytes: the scripts it carries are in a
		// chunk of the file that decoding it as text would not keep.
		return fileName.toLowerCase().endsWith('.png');
	}

	async openDroppedFiles(files) {
		// One at a time, in order: a project load and a board write must not overlap,
		// and the board takes one file transfer at a time.
		for (const file of files) {
			try {
				await this.openDroppedFile(file);
			} catch (e) {
				console.error(e);
			}
		}
	}

	async openDroppedFile(file) {
		// Read one file the user dropped or chose and act on it.
		const data = MB_Editor.isTextFile(file.name)
			? await file.text() : new Uint8Array(await file.arrayBuffer());
		await this.processDroppedFile(file.name, data);
	}

	importLocalFile(callback) {
		async function processFile(file) {
			let txt = await file.text();
			if (callback) callback(file.name, txt);
		}

		var inp = document.createElement('input');
		inp.type = 'file';
		inp.multiple = true;
		inp.addEventListener(
			'change',
			(evt) => {
				document.body.removeChild(inp);
				for (const file of inp.files) {
					processFile(file);
				}
			},
			false
		);
		document.body.appendChild(inp);
		inp.click(); // show the input dialog
	}

	// Connect/Disconnect

	async justConnected() {
		// A blank project erases the board below, so a restore is answered first.
		if (this.autosave) await this.autosave.offer;
		// Half downloaded, an open's project looks like a different one, and is erased under it.
		const endTurn = await this.takeBoardTurn();
		try {
			if (this.readFromBoard) {
				this.readFromBoard = false;
				// Not awaited: justConnected is synchronous here, and nothing after
				// this branch depends on the read having finished.
				this.openProjectFromBoard();
			} else {
				if (!(await this.codeManager.boardHasSameProject())) {
					console.log('Full download');
					await MB_connection.clearBoardIfConnected();
					this.runningChunks = new Map();
				} else {
					console.log('Incremental download', MB_connection.vmVersion, MB_connection.boardType);
					await this.codeManager.deleteChunksOnlyOnBoard(); // uses the CRCs boardHasSameProject just read
				}
				MB_editor.showDownloadProgress(2, 0);
				await this.codeManager.stopAndSyncScripts(true);
				MB_connection.sendMsg('systemResetMsg'); // start the board clean with the code it now holds
			}
		} catch (e) {
			this.reportError(e);
		} finally {
			endTurn();
		}
	}

	async takeBoardTurn() {
		// Wait for the open, connect, New or import already erasing or downloading
		// to the board, then answer the function that ends this caller's turn.
		const previous = this.boardTurn;
		let endTurn;
		this.boardTurn = new Promise((resolve) => { endTurn = resolve; });
		await previous;
		return endTurn;
	}

	async withBoardTurn(action) {
		// Run action in a turn of its own, as above, and answer what it answers.
		const endTurn = await this.takeBoardTurn();
		try {
			return await action();
		} finally {
			endTurn();
		}
	}

	async openFromBoard() {
		// GP's openFromBoard (MicroBlocksEditor.gp:296): clear the project, then
		// wait for the NEXT board to connect. A board that is already connected
		// is not read; justConnected does the reading, on the next connect.
		if (!(await this.canReplaceCurrentProject())) return;
		await this.withBoardTurn(() => this.clearProject().catch((e) => this.reportUncaught(e))); // as in newProject
		this.updateLibraryList(); // no libraries left, so cat;Control
		this.readFromBoard = true;
		this.inform('Connect board to proceed.');
	}

	async openProjectFromBoard() {
		// Read what the board is holding and show it, the way openProject shows
		// a project read from a file. readCodeFromBoard is MB_connection's, not
		// this class's.

		// GP asks here too (MicroBlocksRuntime.gp:539), for the user who wrote
		// something between arming the read and connecting the board.
		if (!(await this.canReplaceCurrentProject())) return;

		// The chrome's spinner, with what GP's MicroBlocksSpinner shows while it reads.
		fireIDEEvent('spinner.show', { title: localized('Reading project from board...'),
			subtitle: localized('Do not switch browser tabs!'), note: localized('(press ESC to cancel)'), percent: 0 });
		let project;
		try {
			project = await MB_connection.readCodeFromBoard();
		} finally {
			fireIDEEvent('spinner.hide');
		}
		if (project == null) return;
		// Loaded the way a file is: a block takes its label from the editor's project,
		// so the blocks are built once this project is the editor's.
		this.project = new MB_Project();
		this.project.loadFromString(project.codeString());
		// The decompiled project marks the implementation libraries; its text does not.
		this.implementationLibs.clear();
		for (const lib of project.libraries.values()) {
			if (lib.isImplementationLib()) this.implementationLibs.add(lib.moduleName);
		}
		this.markImplementationLibs();
		this.watchProjectVariables();
		this.removeAllScripts();
		this.project.main.scripts.forEach(
			(entry) => this.addBlockToScriptsAt(entry[2], entry[0], entry[1]));
		// The decompiler places each script at random, so lay them out and keep
		// that layout as the state undo returns to. Script ids are minted from
		// positions, so they are minted again from the new ones.
		this.scriptsPane().cleanUp();
		this.scriptsPane().children.forEach((m) => { delete m.mbScriptId; });
		this.updateProject();
		this.codeManager = new MB_CodeManager(this.project);
		this.projectName = null;
		this.updateProjectProperties();
		MB_connection.setCodeManager(this.codeManager);
		this.updateLibraryList(); // its libraries, variables and functions reach the palette
		console.log('Read from board:', this.project.main.scripts.length, 'scripts,',
			this.project.allFunctions().length, 'functions');
		// Keep the decompiled project as the state redo can return to.
		this.storeUndoState();
		// The board still holds this project, so leaving the page loses nothing.
		this.unsavedEdits = false;
	}

	// Placeholder functions for UI actopms

	inform(msg, title) {
		// Shown by the chrome's window.inform dialog, which answers into MB.apiResponses[id].
		console.log(msg);
		this.informCount = (this.informCount || 0) + 1;
		fireIDEEvent('window.inform', { title: title || null, text: String(msg), id: 'inform' + this.informCount });
	}

	showResult(chunkID, value, isError) {
		// Show a value the board reported next to the block that reported it,
		// or take the last one away when there is nothing to show. GP does both
		// in this one method (MicroBlocksRuntime.gp:2730).
		const block = this.codeManager ? this.codeManager.blockForChunkID(chunkID) : null;
		if (!(block instanceof BlockMorph)) {
			console.log(value); // a chunk this editor does not know
			return;
		}
		this.showResultOn(block, value, isError);
		this.exportResultImage(block, value, isError);
	}

	showResultOn(block, value, isError) {
		this.removeResultBubble(block);
		if ((value == null) || ('' === value)) return;
		if (this.shiftDown) this.copyToClipboard(String(value));

		const world = block.world();
		if (!world) return;
		const bubble = new MB_ResultBubbleMorph(value, isError);
		world.add(bubble);
		bubble.step = () => this.followBlock(bubble, block);
		this.placeResultBubble(bubble, block);
		this.resultBubbles.set(block, bubble);
	}

	followBlock(bubble, block) {
		// Each frame: go when the block is deleted, move when it moves or scrolls.
		// A removed morph keeps its parent, so the block is gone when any link lets go.
		let m = block;
		while (m.parent && m.parent.children.includes(m)) m = m.parent;
		if (!(m instanceof WorldMorph) && !(m instanceof HandMorph)) {
			this.removeResultBubble(block);
			return;
		}
		if (!block.bounds.eq(bubble.blockBounds)) this.placeResultBubble(bubble, block);
	}

	placeResultBubble(bubble, block) {
		// Tail over the block's top right corner, or its top left when the bubble
		// does not fit on the right. A hat's bubble comes down to its middle.
		const world = block.world();
		const overlap = 5;
		const bottom = (block instanceof HatBlockMorph) ? block.center().y : block.top() + overlap;
		const right = (world.right() - block.right()) > bubble.width();
		if (right !== bubble.isPointingRight) {
			bubble.isPointingRight = right;
			bubble.rerender();
		}
		const left = right ? block.right() - overlap : block.left() + overlap - bubble.width();
		bubble.setPosition(new Point(left, bottom - bubble.height()));
		// Keep 3 screen pixels clear of the world's edges.
		bubble.keepWithin(world.bounds.insetBy(3 / ZOOM));
		bubble.blockBounds = block.bounds;
	}

	removeResultBubbles() {
		for (const block of [...this.resultBubbles.keys()]) this.removeResultBubble(block);
	}

	removeResultBubble(aBlock) {
		const bubble = this.resultBubbles.get(aBlock);
		if (bubble == null) return;
		bubble.destroy();
		this.resultBubbles.delete(aBlock);
	}

	showError(blockMorph, errorString) {
		// Put the message on the block in a red bubble, the channel a runtime
		// error from the board already uses. A block that is not on screen gets
		// nothing, the corner showChunkError leaves silent for the same reason.
		if (!(blockMorph instanceof BlockMorph)) {
			console.log('Error:', errorString); // for debugging
			return;
		}
		this.showResultOn(blockMorph, errorString, true);
	}

	showChunkError(chunkID, errorString, location) {
		// Report a runtime error from the board. location is the VM's four
		// location bytes, which name the callee for a fault inside a called
		// function. The balloon goes on the block errorDecoder names when that
		// block is on screen, and otherwise on the chunk that started the task.
		const decoder = this.errorDecoder;
		const raw = (location == null) ? null : Array.from(location);
		const site = (typeof decoder === 'function') ? decoder(raw, chunkID) : null;
		const block = (site && (site.kind === 'block') && this.codeManager)
			? this.codeManager.blockForSite(site.chunkID, site.nodeId) : null;
		this.notifyChunkError({ chunkID: chunkID, errorString: errorString,
			location: raw, decoded: site });
		if ((block instanceof BlockMorph) && block.world()) {
			this.showResultOn(block, errorString, true);
			if (this.codeManager) this.exportResultImage(this.codeManager.blockForChunkID(chunkID), errorString, true);
			return;
		}
		this.showResult(chunkID, errorString, true);
	}

	decodeErrorLocation(location, taskChunkID) {
		// The port's own errorDecoder. Plain data and no morph, so whatever
		// records it can serialise it; blockForSite turns it back into a block.
		const where = MB_connection.errorLocation(location);
		if (where == null) return null;
		const site = this.codeManager
			? this.codeManager.siteForChunkWord(where.chunkID, where.word) : null;
		return { taskChunkID: taskChunkID, chunkID: where.chunkID, word: where.word,
			kind: site ? site.kind : null, scriptId: site ? site.scriptId : null,
			nodeId: site ? site.nodeId : null };
	}

	onChunkError(fn) {
		// Call fn with each board error as plain data: the message's chunk id,
		// the error string, the raw location bytes and the decoder's answer or
		// null. blockForSite turns a decoded site back into its block.
		this.chunkErrorListeners.push(fn);
	}

	notifyChunkError(info) {
		for (const fn of this.chunkErrorListeners) fn(info);
	}

	addLoggedData(value) {
		// One sample from the `graph` block, passed on as read: several series
		// arrive as one string with spaces in it and the graph splits it.
		fireIDEEvent('graph.data', value);
	}

	clearLoggedData() {
		// From the `clear graph` block, which sends clearGraphMsg unprompted.
		fireIDEEvent('graph.clear');
	}

	showDownloadProgress(phase, percent) {
		// phase is 1, 2 or 3 and percent is a fraction, which is the shape the
		// progress ring reads. Callers already pass both that way.
		fireIDEEvent('ide.downloadProgress', [phase, percent]);
	}

	clearRunningHighlights() {
		// Called on disconnect. Everything the board put on the screen goes with
		// it, bubbles included -- GP clears them together too (:2717).
		this.removeResultBubbles();
		for (const block of this.stoppingHighlights.keys()) block.removeHighlight();
		this.stoppingHighlights = new Map();
		for (const block of this.runningChunks.keys()) block.removeHighlight();
		this.runningChunks = new Map();
	}
}

const SAY_TRUE_CHAR = '\u22A4'; // ⊤ true symbol (also called "top")
const SAY_FALSE_CHAR = '\u22A5'; // ⊥ false symbol (also called "bottom")

// A line cut into its parts: strings for the text between booleans and true/false for each
// boolean mark. 'x = \uE000 !' gives ['x = ', true, ' !'].
function splitBooleanMarks(line) {
	const parts = [];
	let run = '';
	for (const ch of line) {
		if ((ch === SAY_TRUE_CHAR) || (ch === SAY_FALSE_CHAR)) {
			if (run !== '') parts.push(run);
			run = '';
			parts.push(ch === SAY_TRUE_CHAR);
		} else {
			run += ch;
		}
	}
	if (run !== '') parts.push(run);
	return parts;
}

function hasBooleanMarks(s) {
	return (typeof s === 'string') && (s.includes(SAY_TRUE_CHAR) || s.includes(SAY_FALSE_CHAR));
}

// MB_ResultBubbleMorph: the bubble showing a value or an error from the board on its block

function MB_ResultBubbleMorph(value, isError, picturePx) {
	this.init(value, isError, picturePx);
}

MB_ResultBubbleMorph.prototype = Object.create(SpeechBubbleMorph.prototype);
MB_ResultBubbleMorph.prototype.constructor = MB_ResultBubbleMorph;
MB_ResultBubbleMorph.uber = SpeechBubbleMorph.prototype;

MB_ResultBubbleMorph.prototype.init = function (value, isError, picturePx) {
	// With picturePx, the bubble is drawn for a script picture at that many image pixels per block unit.
	this.picturePx = picturePx || 0;
	this.unit = picturePx || 1;
	this.isError = !!isError;
	const fill = isError ? new Color(255, 242, 242) : new Color(250, 250, 250);
	const border = isError ? new Color(178, 0, 0) : new Color(140, 140, 140);

	if ((value === SAY_TRUE_CHAR) || (value === SAY_FALSE_CHAR)) value = (value === SAY_TRUE_CHAR);
	if (typeof(value) == 'boolean') value = this.newBooleanMorph(value);
	MB_ResultBubbleMorph.uber.init.call(this, value, fill, 5, 2 * this.unit, border, 0, false, true);
};

MB_ResultBubbleMorph.prototype.newBooleanMorph = function (value) {
	const morph = new BooleanSlotMorph();
	if (this.picturePx) { // scale for export
		morph.setScale(this.picturePx);
		morph.pixelsPerUnit = 1;
		morph.fixLayout();
	}
	morph.setContents(value);
	return morph;
};

MB_ResultBubbleMorph.prototype.fixLayoutWithBooleans = function () {
	// Text with boolean marks in it: each line is a row of text runs and boolean morphs,
	// the rows are centred one under the other. Wrapping and the 30 line limit are
	// the same as for plain text, with a boolean counting as its morph's width.
	const u = this.unit;
	const ppu = this.picturePx ? 1 : undefined;
	const fontSize = 18 * u;
	const probe = new TextMorph('', fontSize, null, false, false, 'center', 0, 'Arial');
	probe.measureCtx.font = probe.font();
	const fontString = probe.font();
	const textWidth = (s) => probe.measureCtx.measureText(s).width;
	const boolWidth = this.newBooleanMorph(true).width();
	const measure = (s) => splitBooleanMarks(s).reduce(
		(w, part) => w + ((typeof part === 'boolean') ? boolWidth : textWidth(part)), 0);
	const { lineHeight, baseline } = resultTextMetrics(fontSize, ppu);

	const wrapWidth = this.picturePx ? 400 : (this.isError ? 300 : 350) / ZOOM;
	let lines = [];
	for (const paragraph of String(this.contents).split(/\r\n|\n\r|\r|\n/)) {
		lines = lines.concat(bubbleLines(paragraph, wrapWidth, measure));
	}
	if (lines.length > 30) lines = lines.slice(0, 30).concat(['...']);

	const textRun = (s) => { // a transparent morph that draws s on the shared baseline
		const run = new Morph();
		run.bounds.setExtent(new Point(textWidth(s), lineHeight));
		run.render = function (ctx) {
			ctx.font = fontString;
			ctx.textAlign = 'left';
			ctx.textBaseline = 'alphabetic';
			ctx.fillStyle = 'rgb(0, 0, 0)';
			ctx.fillText(s, 0, baseline);
		};
		return run;
	};
	const rows = lines.map((line) => {
		const items = splitBooleanMarks(line.trimEnd()).map(
			(part) => (typeof part === 'boolean') ? this.newBooleanMorph(part) : textRun(part));
		return {
			items,
			width: items.reduce((w, m) => w + m.width(), 0),
			height: Math.max(lineHeight, ...items.map((m) => m.height()))
		};
	});
	const contentW = Math.max(...rows.map((r) => r.width));
	const contentH = rows.reduce((h, r) => h + r.height, 0);

	const box = new Morph();
	box.alpha = 0; // only a holder for the rows
	box.bounds.setExtent(new Point(contentW, contentH));
	this.contentsMorph = box;
	this.add(box);
	this.bounds.setExtent(new Point(contentW + (22 * u), contentH + (21 * u))); // 7 of the height is the tail
	box.setPosition(this.position().add(new Point(11 * u, 7 * u)));

	let y = 0;
	for (const row of rows) {
		let x = (contentW - row.width) / 2;
		for (const m of row.items) {
			box.add(m);
			m.setPosition(box.position().add(new Point(x, y + ((row.height - m.height()) / 2))));
			x += m.width();
		}
		y += row.height;
	}
};

MB_ResultBubbleMorph.prototype.fixLayout = function () {
	// Wrap a value at 350 screen pixels and an error at 300, whatever the block size,
	// and show at most 30 lines. A picture's lines are cut at 400 image pixels.
	if (this.contentsMorph) this.contentsMorph.destroy();
	if (hasBooleanMarks(this.contents)) return this.fixLayoutWithBooleans();
	const u = this.unit;
	const ppu = this.picturePx ? 1 : undefined; // a picture's units are its pixels
	let lines = [];
	if (BooleanSlotMorph.prototype.isPrototypeOf(this.contents)) {
		this.contentsMorph = this.contents;
		this.add(this.contentsMorph);
		this.bounds.setExtent(
			new Point(
				this.contentsMorph.width() + (22 * u),
				this.contentsMorph.height() + (22 * u)) // 7 of the height is the tail
		);
		this.contentsMorph.setPosition(this.position().add(new Point(11 * u, 7 * u)));
	} else {
		const textMorph = (s, width) => new TextMorph(s, 18 * u, null, false, false, 'center', width, 'Arial');
		const probe = textMorph('', 0);
		probe.measureCtx.font = probe.font();
		const wrapWidth = this.picturePx ? 400 : (this.isError ? 300 : 350) / ZOOM;
		for (const paragraph of String(this.contents).split(/\r\n|\n\r|\r|\n/)) { // CR, LF, CR-LF and LF-CR each end a line
			lines = lines.concat(bubbleLines(paragraph, wrapWidth, (s) => probe.measureCtx.measureText(s).width));
		}
		if (lines.length > 30) lines = lines.slice(0, 30).concat(['...']);
		const text = textMorph(lines.join('\n'), 0);
		text.color = new Color(0, 0, 0);
		text.render = renderResultText;
		text.pixelsPerUnit = ppu;
		text.bounds.setHeight(text.lines.length * resultTextMetrics(text.fontSize, ppu).lineHeight);
		this.contentsMorph = text;
		this.add(text);
		// A TextMorph is one space wider than its widest line; the glyphs fill its left part.
		text.measureCtx.font = text.font();
		const width = Math.max(...text.lines.map((s) => text.measureCtx.measureText(s.trimEnd()).width));
		this.bounds.setExtent(new Point(width + (22 * u), text.height() + (21 * u))); // 7 of the height is the tail
		text.setPosition(this.position().add(new Point(11 * u, 7 * u)));
	}
};

// A paragraph cut into a bubble's lines: each runs on to the first space or
// punctuation mark past the width and keeps it, so a line can be wider than the
// width, a word is never cut, and an empty paragraph has no line.
function bubbleLines(paragraph, width, measure) {
	const lines = [];
	let start = 0;
	for (let i = 0; i < paragraph.length; i++) {
		const soFar = paragraph.slice(start, i + 1);
		if (' ,;:.'.includes(paragraph[i]) && (measure(soFar) > width)) {
			lines.push(soFar);
			start = i + 1;
		} else if (i === paragraph.length - 1) {
			lines.push(soFar);
		}
	}
	return lines;
}

// The result text's line height and baseline at ppu device pixels per unit, by
// default the world's: 0.95 and 0.3 of the font size in device pixels, each
// rounded down, and the font size less a tenth of it.
// Morphic's lines are 1.2 font sizes, with the glyphs on the bottom of each.
function resultTextMetrics(fontSize, ppu = 2 * ZOOM) {
	const px = Math.round(fontSize * ppu);
	return {
		lineHeight: (Math.floor(0.95 * px) + Math.floor(0.3 * px)) / ppu,
		baseline: (px - Math.floor(px / 10)) / ppu
	};
}

// TextMorph's centred lines, drawn on GP's metrics above.
function renderResultText(ctx) {
	const { lineHeight, baseline } = resultTextMetrics(this.fontSize, this.pixelsPerUnit);
	ctx.font = this.font();
	ctx.textAlign = 'left';
	ctx.textBaseline = 'alphabetic';
	ctx.fillStyle = this.getRenderColor().toString();
	this.lines.forEach((line, i) => {
		ctx.fillText(line, (this.width() - ctx.measureText(line).width) / 2, (i * lineHeight) + baseline);
	});
}

MB_ResultBubbleMorph.prototype.render = function (ctx) {
	// A rounded box inset 4 from the bounds, with an 8 high tail under one end.
	const u = this.unit;
	const l = 4 * u, t = 4 * u, r = this.width() - (4 * u), b = this.height() - (4 * u);
	const radius = 5 * u, tailH = 8 * u, tailW = 4 * u, indent = 8 * u;
	const base = b - tailH;
	ctx.beginPath();
	ctx.moveTo(l, base - radius);
	ctx.arcTo(l, t, l + radius, t, radius);
	ctx.arcTo(r, t, r, t + radius, radius);
	ctx.arcTo(r, base, r - radius, base, radius);
	if (this.isPointingRight) {
		ctx.lineTo(l + radius + indent + tailW, base);
		ctx.lineTo(l, b);
		ctx.lineTo(l + indent, base);
	} else {
		ctx.lineTo(r - indent, base);
		ctx.lineTo(r, b);
		ctx.lineTo(r - (indent + tailW + radius), base);
	}
	ctx.arcTo(l, base, l, base - radius, radius);
	ctx.closePath();
	ctx.fillStyle = this.color.toString();
	ctx.fill();
	ctx.lineWidth = this.border;
	ctx.lineJoin = 'round'; // blunt the tail's tip
	ctx.strokeStyle = this.borderColor.toString();
	ctx.stroke();
};

// Text being edited answers a right-click with its own menu, and editing goes on.
for (const textClass of [StringMorph, TextMorph]) {
	const notEditingMenu = textClass.prototype.contextMenu;
	textClass.prototype.contextMenu = function () {
		const cursor = this.world() && this.world().cursor;
		return (cursor && (cursor.target === this)) ? cursor.textMenu() : notEditingMenu.call(this);
	};
}

// A press on the caret is a press on the text under it, so it does not end the edit.
CursorMorph.prototype.topMorphAt = function () {
	return null;
};

CursorMorph.prototype.textMenu = function () {
	// Paste offers what the browser's clipboard holds, so text copied in another application
	// can be pasted too. The read is asynchronous and may ask for permission, so the menu
	// shows once it answers. Without readText, the read would take the keys from the text.
	const world = this.target.world();
	const read = (navigator.clipboard && navigator.clipboard.readText) ? readMBClipboard() : Promise.resolve();
	read.then(() => { if (world.cursor === this) chromeMenuFor(world, this.textMenuItems()); });
	return chromeDrawnMenu;
};

CursorMorph.prototype.textMenuItems = function () {
	const area = this.textarea,
		selected = () => area.value.slice(area.selectionStart, area.selectionEnd),
		insert = (s) => {
			area.focus(); // the chrome's menu took the keys
			area.setRangeText(s, area.selectionStart, area.selectionEnd, 'end');
			area.dispatchEvent(new Event('input'));
		},
		items = [];
	if (selected() !== '') {
		items.push(['cut', () => { setClipboard(selected()); insert(''); }]);
		items.push(['copy', () => { setClipboard(selected()); area.focus(); }]);
	}
	if (clipboardText() !== '') items.push(['paste', () => insert(clipboardText())]);
	if (items.length > 0) items.push('-');
	if (area.value !== this.originalContents) {
		items.push(['accept', () => this.accept()]);
		items.push(['revert', () => this.cancel()]);
	} else {
		items.push(['stop editing', () => this.target.world().stopEditing()]);
	}
	items.push(['select all', () => {
		area.focus();
		area.select();
		this.processKeyUp({});
	}]);
	return items;
};

// Global singleton instance
const MB_editor = new MB_Editor();

if ((typeof window !== 'undefined') && window.addEventListener) {
	window.addEventListener('error', (evt) => MB_editor.reportUncaught(evt.error, evt.filename));
	window.addEventListener('unhandledrejection', (evt) => MB_editor.reportUncaught(evt.reason));
	window.addEventListener('DOMContentLoaded', () => MB_editor.reportWaitingError());
}
