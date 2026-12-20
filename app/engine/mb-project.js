// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
//
// Copyright 2026 John Maloney and Bernat Romagosa

// mb-project.js - MicroBlocks project and library operations.
/*
	MB_Project

	A MicroBlocks project consists of a main MB_Module object containing the
	top-level scripts and function definitions and zero or more MB_Modules for
	the libraries it uses.
*/

/* global MB_editor, MB_Files, MB_Function, MB_Parser, MB_Specs, BlockMorph, HatBlockMorph,
	ReporterBlockMorph, localized,
	blockForBody, parsedSpecs, printString, recompileNeeded, scriptForFunction,
	specDefinitionString, specSlotInfo, stringArg */

// --- MB_Project class ---

class MB_Project {
	constructor() {
		this.main = new MB_Module('main');
		this.libraries = new Map(); // libName → MB_Module
		this.blockSpecs = new Map(); // opName → spec object
		this.varIndices = new Map(); // varName → index
		this.nextVarIndex = 0;
	}

	// Support

	choicesFor(selector) {
		if (this.main.choices.has(selector)) return this.main.choices.get(selector);
		for (const lib of this.libraries.values()) {
			if (lib.choices.has(selector)) return lib.choices.get(selector);
		}
		return null;
	}

	hasUserCode() {
		if (!this.main) return false;
		return (
			this.main.scripts.length > 0 ||
			this.main.functions.length > 0 ||
			this.main.variableNames.length > 0 ||
			this.libraries.size > 0
		);
	}

	// Block Specs and Categories

	recordBlockSpec(opName, spec) {
		this.blockSpecs.set(opName, spec);
	}

	deleteBlockSpecFor(functionName) {
		this.blockSpecs.delete(functionName);
	}

	categoryForSelector(selector) {
		for (const lib of this.libraries.values()) {
			if (lib.hasSpecFor(selector)) {
				return lib.moduleCategory;
			}
		}
		return 'other';
	}

	// Libraries

	libraryNamed(name) { return this.libraries.get(name) || null; }

	addLibrary(module) {
		let libName = module.moduleName;
		let oldLib = this.libraries.get(libName);
		if (oldLib) oldLib.updatingLibrary(module, this);
		this.libraries.delete(libName);
		// only one library that implements a given library can be in the project
		for (const lib of Array.from(this.libraries.values())) {
			if (module.replaces(lib)) this.removeLibraryNamed(lib.moduleName);
		}
		this.libraries.set(libName, module);

		// new library functions supersede earlier versions
		let newFunctionNames = new Set();
		for (const f of module.functions) newFunctionNames.add(f.functionName);
		this.main.removeSupercededFunctions(newFunctionNames);
		for (const lib of this.libraries.values()) {
			if (lib !== module) lib.removeSupercededFunctions(newFunctionNames);
		}

		// update block specs
		for (const [k, spec] of module.blockSpecs) {
			this.blockSpecs.set(k, spec);
		}
	}

	removeLibraryNamed(libName) {
		let lib = this.libraries.get(libName);
		if (!lib) return;
		this.libraries.delete(libName);
		for (const f of lib.functions) {
			this.blockSpecs.delete(f.functionName);
		}
	}

	replacementFor(libName) {
		// Return a library other than libName that implements libName, or null if there is none.
		if (libName.startsWith('_')) libName = libName.slice(1);
		for (const lib of this.libraries.values()) {
			if ((libName !== lib.moduleName) && lib.implementsLib(libName)) return lib;
		}
		return null;
	}

	categoryForOp(op) {
		if (op === '-') return null; // ignore dash used as a spacer in library block lists
		for (const lib of this.libraries.values()) {
			if (lib.blockList.includes(op)) return lib.moduleCategory;
		}
		return null;
	}

	async checkForNewerLibraryVersions(s, autoConfirm = false) {
		// Check for newer versions of libraries used in the project text s, and answer
		// the ones to load in their place, as loadFromString takes them. This project
		// is not changed. If true is passed to the optional autoConfirm parameter,
		// update old libraries without asking. Otherwise ask the user for confirmation.
		// A library that another library in the project implements is left as it is.

		let libs = new MB_Project(); // the project's libraries, as the updates so far leave them
		for (const modCmds of this.librariesIn(this.splitCmdListIntoModules(this.parseProject(s))).values()) {
			let lib = new MB_Module();
			lib.loadModuleNameAndCategory(modCmds);
			lib.loadVersion(modCmds);
			lib.loadImplements(modCmds);
			libs.libraries.set(lib.moduleName, lib);
		}
		let updates = new Map();
		for (const libName of Array.from(libs.libraries.keys())) {
			let lib = libs.libraryNamed(libName); // null if an earlier update replaced it
			if (!lib || libs.replacementFor(libName)) continue;
			let newCmds = await lib.getNewerVersion();
			if (!newCmds) continue;
			// localized() has no parameter substitution, so the name is filled in here.
			let question = localized('Found a newer version of %1.').replace('%1', libName) + '\n' +
				localized('Do you want me to update the one in the project?');
			if (autoConfirm || await MB_editor.confirm(question)) {
				updates.set(libName, newCmds);
				let newLib = new MB_Module(libName);
				newLib.loadImplements(newCmds);
				libs.addLibrary(newLib); // removes any library the new version replaces
			}
		}
		return updates;
	}

	librariesIn(cmdsByModule) {
		// The commands of each library in a project's modules, by name. Of a library
		// given twice, the last copy, the one loadFromString keeps.
		let libs = new Map();
		for (const modCmds of cmdsByModule.slice(1)) {
			let lib = new MB_Module();
			lib.loadModuleNameAndCategory(modCmds);
			libs.set(lib.moduleName, modCmds);
		}
		return libs;
	}

	updateLibrarySpecs(libCmdLists, libraryUpdates) {
		// Give the project the specs of each library being updated before any block is
		// built, so scripts show the new labels and a dropped block shows as obsolete.
		// Answer the ops each new version keeps only as obsolete, by library name.
		let obsoleteOps = new Map();
		for (const modCmds of libCmdLists) {
			let oldLib = new MB_Module();
			oldLib.loadModuleNameAndCategory(modCmds);
			let newCmds = libraryUpdates.get(oldLib.moduleName);
			if (!newCmds) continue;
			let newLib = new MB_Module();
			oldLib.loadSpecs(modCmds);
			newLib.loadSpecs(newCmds);
			oldLib.updatingLibrary(newLib, this); // newLib.blockList collects the obsolete ops
			obsoleteOps.set(oldLib.moduleName, newLib.blockList);
		}
		return obsoleteOps;
	}

	// Scripts

	allScripts() {
		return this.main.scripts.map(entry => entry[2]);
	}

	// Functions

	allFunctions() {
		let result = [...this.main.functions];
		for (const lib of this.libraries.values()) {
			result.push(...lib.functions);
		}
		return result;
	}

	functionsInSeveralLibraries() {
		// A line such as 'wifiConnect: External WiFi, WiFi' for each function that
		// more than one library defines. Only one of those definitions is used.
		const libsByName = new Map();
		for (const lib of this.libraries.values()) {
			for (const f of lib.functions) {
				if (!libsByName.has(f.functionName)) libsByName.set(f.functionName, []);
				libsByName.get(f.functionName).push(lib.moduleName);
			}
		}
		return [...libsByName.keys()].sort()
			.filter((name) => libsByName.get(name).length > 1)
			.map((name) => name + ': ' + libsByName.get(name).sort().join(', '));
	}

	functionNamed(name) {
		let f = this.main.functionNamed(name);
		if (f) return f;
		for (const lib of this.libraries.values()) {
			f = lib.functionNamed(name);
			if (f) return f;
		}
		return null;
	}

	libForFunction(func) {
		let funcName = func.functionName;
		for (const lib of this.libraries.values()) {
			if (lib.functionNamed(funcName)) return lib.moduleName;
		}
		return '';
	}

	metaInfoForFunction(func) {
		// Return a tab-delimited string: blockType TAB specString TAB slotTypes
		let funcName = func.functionName;
		let spec = this.blockSpecs.get(funcName);
		if (!spec) {
			// no spec for func so generate one (unusual case)
			let specString = funcName + func.argNames.map(() => ' _').join('');
			let slotTypes = func.argNames.map(() => 'auto').join(' ');
			spec = { blockType: ' ', opName: funcName, specString, slotTypes, defaults: [] };
		}
		return [spec.blockType, spec.specString, spec.slotTypes].join('\t');
	}

	// Variables

	allVariableNames() {
		// Return a sorted array of all global variable names (case-insensitive order).
		let result = new Set(this.main.variableNames);
		for (const lib of this.libraries.values()) {
			for (const v of lib.variableNames) result.add(v);
		}
		return Array.from(result).sort((a, b) =>
			a.toUpperCase() < b.toUpperCase() ? -1 : 1);
	}

	addVariable(newVar) {
		const existed = this.main.variableNames.includes(newVar);
		this.main.addVariable(newVar);
		if (!existed && this.onVariableChange) this.onVariableChange();
	}

	deleteVariable(varName) {
		this.main.deleteVariable(varName);
		for (const lib of this.libraries.values()) lib.deleteVariable(varName);
		if (this.onVariableChange) this.onVariableChange();
	}

	indexForVar(varName) {
		// Return a unique index for the given global variable.
		// Details: Assign indices sequentially without trying to recycle the indices
		// of variables that have been deleted. When we run out of indices, clear the
		// dictionary and recompile all scripts. (This is not common since most projects
		// will not run out of variable indices.)

		let result = this.varIndices.get(varName);
		if (result !== undefined) return result;
		if (this.nextVarIndex >= 128) {
			// Rare case: No more variable indices
			if (this.allVariableNames().length > 128) {
				// Very rare: Too many global variables. Assign 127 to remaining variables.
				// Code will run strangely but won't crash.
				return 127;
			}
			// There are enough indices for all globals (perhaps because variables have been deleted)
			// Recompile all scripts, to re-assign all global variable indices.
			this.varIndices = new Map();
			this.nextVarIndex = 0;
			recompileNeeded();
		}
		let varIndex = this.nextVarIndex++;
		this.varIndices.set(varName, varIndex);
		return varIndex;
	}

	// Broadcasts

	scriptsToScan() {
		// The script entries a whole-project scan reads. A definition hat is left
		// out: the body it holds is the function's, not a script's.
		return this.main.scripts.filter(e => !(e[2] && e[2].isFunctionDefinition()));
	}

	allBroadcasts() {
		let result = new Set();
		for (const entry of this.scriptsToScan()) {
			let block = entry[2];
			if (!block) continue; // a script entry is [x, y, BlockMorph|null]
			block.forAllBlocks( b => {
				if (b.selector === 'sendBroadcast' || b.selector === 'whenBroadcastReceived') {
					let inputs = b.inputs();
					if (inputs.length > 0) result.add(inputs[0].evaluate());
				}
			});
		}
		return Array.from(result).sort();
	}

	// Unused analysis

	unusedFunctions(paletteBlock) {
		// Return a list of functions that are not used by this project (directly or indirectly).
		// If the project contains a custom call block, trace the function call if the argument
		// to the call block is a string constant. Otherise, assume that any function could be
		// called so there are no unused functions.
		// The optional paletteBlock argument supports running blocks in the palette.

		// create dictionary with all functions
		let functionCalled = new Map();
		for (const f of this.allFunctions()) {
			functionCalled.set(f.functionName, false);
		}

		let scriptsToScan = this.scriptsToScan();
		if (paletteBlock) scriptsToScan.push([0, 0, paletteBlock]);

		// collect functions called by scripts
		let todo = [];
		for (const entry of scriptsToScan) {
			// an entry is a three-element list: [x, y, script]
			let block = entry[2];
			if (!block) continue; // a script entry is [x, y, BlockMorph|null]
			// allBlocks(), not forAllBlocks(): an untraceable call returns from
			// this method, which a callback cannot do.
			for (const b of block.allBlocks()) {
				let op = b.selector;
				if (['callCustomCommand', 'callCustomReporter', 'sendBroadcast'].includes(op)) {
					// if argument is a string the callee is known; otherwise any function could be called
					let inputs = b.inputs();
					let callArg = inputs.length > 0 ? inputs[0].evaluate() : null;
					if (typeof callArg === 'string') {
						op = callArg;
					} else {
						return []; // dynamic call — can't trace
					}
				}
				if (functionCalled.get(op) === false) {
					functionCalled.set(op, true);
					todo.push(op);
				}
			}
		}

		// the project's own functions are always downloaded, so whatever they call is reachable
		for (const f of this.main.functions) {
			if (functionCalled.get(f.functionName) === false) {
				functionCalled.set(f.functionName, true);
				todo.push(f.functionName);
			}
		}

		// mark all reachable functions
		while (todo.length > 0) {
			let f = this.functionNamed(todo.shift());
			if (!f || !f.cmdList) continue;
			for (const b of f.cmdList.allBlocks()) { // allBlocks(), as above
				let op = b.selector;
				if (['callCustomCommand', 'callCustomReporter', 'sendBroadcast'].includes(op)) {
					let inputs = b.inputs();
					let callArg = inputs.length > 0 ? inputs[0].evaluate() : null;
					if (typeof callArg === 'string') {
						op = callArg;
					} else {
						return [];
					}
				}
				if (functionCalled.get(op) === false) {
					functionCalled.set(op, true);
					todo.push(op);
				}
			}
		}

		// remove main user functions (so decompiler can recover them)
		for (const f of this.main.functions) {
			functionCalled.delete(f.functionName);
		}

		// generate and return a list of uncalled functions
		let result = [];
		for (const [k, called] of functionCalled) {
			if (!called) result.push(k);
		}
		return result;
	}

	unusedGlobals() {
		// Return global vars that are not referenced in any script or function.

		// a variable reporter holds its name as its label, not in an input
		const varNameOf = (b) => ('v' === b.selector) ? b.blockSpec : b.inputs()[0].evaluate();

		// make a list of global variables not owned by any library
		let unusedGlobals = new Set(this.main.variableNames);
		for (const lib of this.libraries.values()) {
			for (const v of lib.variableNames) unusedGlobals.delete(v);
		}

		// scan scripts
		for (const entry of this.scriptsToScan()) {
			// an entry is a three-element list: [x, y, script]
			if (!entry[2]) continue; // a script entry is [x, y, BlockMorph|null]
			entry[2].forAllBlocks( b => {
				if (['v', '=', '+='].includes(b.selector)) unusedGlobals.delete(varNameOf(b));
			});
		}

		// scan functions
		for (const f of this.allFunctions()) {
			let localAndArgs = new Set([...f.argNames, ...f.localVars]);
			if (!f.cmdList) continue;
			f.cmdList.forAllBlocks( b => {
				if (['v', '=', '+='].includes(b.selector)) {
					let varName = varNameOf(b);
					if (!localAndArgs.has(varName)) unusedGlobals.delete(varName);
				}
			});
		}

		return Array.from(unusedGlobals);
	}

	// Loading

	loadFromString(s, libraryUpdates = null) {
		// libraryUpdates, if given, maps a library's name to the commands of a newer
		// version to load in its place, as checkForNewerLibraryVersions answers them.
		this.main = new MB_Module('main');
		this.libraries = new Map();
		this.blockSpecs = new Map();
		this.varIndices = new Map();
		this.nextVarIndex = 0;

		let cmdList = this.parseProject(s);
		this.loadSpecs(cmdList);

		let cmdsByModule = this.splitCmdListIntoModules(cmdList);
		let obsoleteOps = libraryUpdates ? this.updateLibrarySpecs(this.librariesIn(cmdsByModule).values(), libraryUpdates) : new Map();
		let isFirst = true;
		// Add libraries first so we can set block category andcolors for main module scripts
		for (const modCmds of cmdsByModule.slice(1)) {
			let lib = new MB_Module();
			lib.loadModuleNameAndCategory(modCmds);
			if (obsoleteOps.has(lib.moduleName)) continue; // its newer version is added below
			lib.loadFromCmds(modCmds, this);
			this.libraries.set(lib.moduleName, lib);
		}
		if (cmdsByModule.length > 0) {
			// Load the main program, if any
			this.main.loadFromCmds(cmdsByModule[0], this);
		}

		for (const [libName, ops] of obsoleteOps) {
			let lib = new MB_Module(libName).loadFromCmds(libraryUpdates.get(libName), this);
			lib.blockList.push(...ops);
			this.addLibrary(lib);
		}

		this.updatePrimitives();
		this.fixFunctionLocals();
		this.buildDefinitionHats(); // last: the passes above read plain script entries
		this.updateCategories();
		return this;
	}

	static isProjectText(s) {
		// The parser read the whole text and found at least one of the commands a
		// project file is made of. Anything else would load as an empty project,
		// or as the part before the damage.
		const problems = [];
		const cmdList = MB_Parser.parse(s, '<string>', problems);
		const projectCmds = ['module', 'script', 'to', 'spec', 'variables'];
		return (problems.length === 0)
			&& cmdList.some((cmd) => Array.isArray(cmd) && projectCmds.includes(cmd[0]));
	}

	parseProject(s) {
		// The commands of a project file, without its projectName line.
		let cmdList = MB_Parser.parse(s);
		if (cmdList.length > 0 && Array.isArray(cmdList[0]) && cmdList[0][0] === 'projectName') {
			cmdList = cmdList.slice(1);
		}
		return cmdList;
	}

	addLibraryFromString(s, libName, fileName) {
		// Load a library from a string and return its module name.
		let cmdList = MB_Parser.parse(s);
		this.loadSpecs(cmdList);
		let cmdsByModule = this.splitCmdListIntoModules(cmdList);
		let moduleName = null;
		for (const modCmds of cmdsByModule) {
			let lib = new MB_Module();
			lib.loadFromCmds(modCmds, this);
			if ('main' === lib.moduleName) continue; // a project file's own scripts are not a library
			if (!lib.moduleName) lib.moduleName = libName;

			// set path based on fileName
			if (fileName) {
				if (fileName.startsWith('//Libraries/')) {
					lib.path = this.withoutExtension(fileName.slice('//Libraries/'.length));
				} else if (fileName.startsWith('http://') || fileName.startsWith('https://')) {
					lib.path = fileName;
				} else {
					lib.path = null;
				}
			}

			moduleName = lib.moduleName;
			if (this.libraries.has(moduleName)) {
				this.removeLibraryNamed(moduleName);
				// updating: don't import dependencies
			}
			lib.updatePrimitives(); // rename obsolete primitives, as loadFromString does
			// importDependencies would go here (requires scripter runtime)
			this.addLibrary(lib);
		}
		this.fixFunctionLocals();
		return moduleName;
	}

	withoutExtension(path) {
		let i = path.lastIndexOf('.');
		return i >= 0 ? path.slice(0, i) : path;
	}

	parsedSpecs(cmdList) {
		return parsedSpecs(cmdList);
	}

	loadSpecs(cmdList) {
		for (const [k, spec] of parsedSpecs(cmdList)) {
			this.blockSpecs.set(k, spec);
		}
	}

	splitCmdListIntoModules(cmdList) {
		// Split command list into one sub-list per module (each starts with 'module').
		let result = [];
		let m = [];
		for (const cmd of cmdList) {
			if (Array.isArray(cmd) && cmd[0] === 'module') {
				if (m.length > 0) result.push(m);
				m = [];
			}
			m.push(cmd);
		}
		result.push(m);
		return result;
	}

	// Saving

	codeString() {
		let sortedLibs = Array.from(this.libraries.values())
			.sort((a, b) => a.moduleName < b.moduleName ? -1 : 1);

		let result = [this.main.codeString(this)];
		for (const lib of sortedLibs) {
			result.push('\n');
			result.push(lib.codeString(this));
		}
		return result.join('');
	}

	// Post-load processing

	fixFunctionLocals() {
		// Remove project variables from the functions' local variables.
		const projectVars = new Set(this.allVariableNames());
		for (const f of this.allFunctions()) {
			f.localVars = f.localVars.filter((name) => !projectVars.has(name));
		}
	}

	buildDefinitionHats() {
		// Build the hat each parked `to <name> {}` entry stands for. Runs once
		// every module is read, since the function may belong to a library.
		let bodyTaken = new Set();
		for (const entry of this.main.scripts) {
			let block = entry[2];
			if (!block || block.selector !== 'to') continue;
			let nameSlot = block.inputs()[0];
			if (!nameSlot) continue; // a `to` with no name: keep it as it was read
			let func = this.functionNamed(nameSlot.evaluate());
			if (!func) continue; // a `to` naming no function: keep it as it was read
			// A morph has one parent, so only the first hat for a function is given
			// the function's own body; each later hat gets a copy of it.
			let body = (bodyTaken.has(func) && func.cmdList) ? func.cmdList.fullCopy() : null;
			bodyTaken.add(func);
			const hat = scriptForFunction(func, body, this);
			// The hat stands for the entry that was read, so it keeps that
			// entry's name rather than being minted a second one from a body
			// the file does not hold.
			hat.mbScriptId = block.mbScriptId;
			entry[2] = hat;
		}
	}

	updateCategories() {
		this.main.updateCategories();
		for (const lib of this.libraries.values()) lib.updateCategories();
	}

	updatePrimitives() {
		this.main.updatePrimitives();
		for (const lib of this.libraries.values()) lib.updatePrimitives();
	}

	// Save/load test

	saveLoadTest(fileName) {
		let s1 = this.codeString();
		let p2 = new MB_Project().loadFromString(s1);
		let s2 = p2.codeString();
		if (s1 != s2) {
			console.log('saveLoadTest failed:', fileName, s1.length, s2.length);
			return false;
		}
		return true;
	}

	// Stats

	stats() {
		return ('' + this.main.scripts.length + ' scripts, ' + this.allFunctions().length + ' functions');
	}

	// Equality

	equal(proj) {
		// XXX Is this used?
		// Could be useful for testing: e.g. comparing a save/read round trip

		if (!this.main.equal(proj.main)) return false;
		for (const lib of this.libraries.values()) {
			let otherLib = proj.libraryNamed(lib.moduleName);
			if (!otherLib || !lib.equal(otherLib)) {
				console.log('libs not equal:', lib.moduleName);
				return false;
			}
		}
		let sortedKeys = Array.from(this.blockSpecs.keys()).sort();
		let otherKeys = Array.from(proj.blockSpecs.keys()).sort();
		if (sortedKeys.join(',') !== otherKeys.join(',')) {
			console.log('spec keys mismatch');
			return false;
		}
		for (const k of sortedKeys) {
			let s1 = specDefinitionString(this.blockSpecs.get(k));
			let s2 = specDefinitionString(proj.blockSpecs.get(k));
			if (s1 !== s2) {
				console.log('spec mismatch', k);
				return false;
			}
		}
		return true;
	}
}

// --- MB_Module class ---

class MB_Module {
	constructor(name) {
		this.moduleName = name || null;
		this.moduleCategory = 'Library';
		this.dependencies = [];
		this.implementedLibs = []; // libraries this one can stand in for
		this.version = [1, 0];
		this.author = 'unknown';
		this.description = '';
		this.tags = [];
		this.path = null;
		this.choices = new Map(); // key → string[]
		this.variableNames = [];
		this.blockList = []; // list of opNames, '-', or 'advanced'
		this.blockSpecs = new Map(); // opName → spec object
		this.functions = []; // MB_Function[]
		this.scripts = []; // [x, y, BlockMorph|null][]
		this.translationSources = new Map(); // langCode → source
		this.isImplementation = false;
	}

	// Accessors

	isImplementationLib() { return this.isImplementation; }
	beImplementation() { this.isImplementation = true; }
	setModuleName(name) { this.moduleName = name; }
	setDescription(desc) { this.description = desc; }
	setAuthor(auth) { this.author = auth; }
	setCategory(cat) { this.moduleCategory = cat; }
	setVersion(versionArray) { this.version = [versionArray[0], versionArray[1]]; }
	setTags(tagList) { this.tags = Array.from(tagList); }
	setPath(aPath) { this.path = aPath; }
	setDependencies(deps) { this.dependencies = Array.from(deps); }
	setScripts(newScripts) { this.scripts = Array.from(newScripts); }
	hasSpecFor(selector) { return this.blockSpecs.has(selector); }

	implementsLib(libName) {
		// Return true if this library can stand in for the library with the given name.
		return (libName === this.moduleName) || this.implementedLibs.includes(libName);
	}

	replaces(otherLib) {
		// Return true if this library and otherLib implement the same library.
		if (otherLib.implementsLib(this.moduleName)) return true;
		return this.implementedLibs.some((libName) => otherLib.implementsLib(libName));
	}

	apiOpsOf(otherLib) {
		// Return the op of every function and block of otherLib. A block may call a primitive directly,
		// and a library that implements otherLib covers it with a function of the same name.
		const result = otherLib.functions.map((f) => f.functionName);
		for (const op of otherLib.blockList) {
			if (!['-', 'advanced'].includes(op) && !result.includes(op)) result.push(op);
		}
		return result;
	}

	missingFunctionsOf(otherLib) {
		// Return the ops of otherLib, including primitive blocks, that this library does not define as functions.
		return this.apiOpsOf(otherLib).filter((op) => !this.functionNamed(op));
	}

	mismatchedFunctionsOf(otherLib) {
		// Return a description of each op of otherLib that this library defines with a different block,
		// such as 'wifiConnect (inputs, label)'.
		const result = [];
		for (const op of this.apiOpsOf(otherLib)) {
			const myFunc = this.functionNamed(op);
			if (!myFunc) continue;
			const diffs = [];
			const otherFunc = otherLib.functionNamed(op);
			if (otherFunc && (myFunc.argNames.length !== otherFunc.argNames.length)) diffs.push('inputs');
			const mySpec = this.specParts(this.blockSpecs.get(op));
			const otherSpec = this.specParts(otherLib.blockSpecs.get(op));
			if (!mySpec || !otherSpec) {
				if (mySpec || otherSpec) diffs.push('block');
			} else {
				if (mySpec[0] !== otherSpec[0]) diffs.push('type');
				if (mySpec[1] !== otherSpec[1]) diffs.push('label');
				if (mySpec[2] !== otherSpec[2]) diffs.push('slots');
			}
			if (diffs.length > 0) result.push(op + ' (' + diffs.join(', ') + ')');
		}
		return result;
	}

	specParts(spec) {
		// Return the block type, label, and slot types of a block spec as its spec line writes them,
		// or null if spec is null.
		if (!spec) return null;
		return [spec.blockType || ' ', spec.specString || spec.opName, specSlotInfo(spec).map((slot) => slot[0]).join(' ')];
	}

	mintScriptId(x, y, bodyText, taken) {
		// A name for one top-level script, from its rounded position and body text
		// and nothing else, so the same file loaded twice mints the same names. Two
		// scripts that agree on both get an ordinal after the name.
		const src = Math.round(x) + ',' + Math.round(y) + '\n' + bodyText;
		let h = 0x811c9dc5;
		for (let i = 0; i < src.length; i++) {
			h = Math.imul(h ^ src.charCodeAt(i), 0x01000193);
		}
		const base = 'script:' + (h >>> 0).toString(16);
		if (taken == null) return base;
		let id = base, n = 0;
		while (taken.has(id)) id = base + '#' + (++n);
		return id;
	}

	assignScriptIds() {
		// Name every script that has no name yet. Minted in the order
		// scriptString writes them, sorted by (y, x) then load order, so an
		// ordinal does not depend on the order the file happened to list them.
		const taken = new Set();
		for (const e of this.scripts) {
			if (e[2] != null && e[2].mbScriptId) taken.add(e[2].mbScriptId);
		}
		const order = this.scripts.map((e, i) => [e, i]).sort((a, b) =>
			(a[0][1] - b[0][1]) || (a[0][0] - b[0][0]) || (a[1] - b[1]));
		for (const [entry] of order) {
			const block = entry[2];
			if (block == null || block.mbScriptId) continue;
			block.mbScriptId = this.mintScriptId(entry[0], entry[1], block.codeString(1), taken);
			taken.add(block.mbScriptId);
		}
	}

	toString() { return 'MB_Module(\'' + this.moduleName + '\')'; }

	dependencyName(dep) {
		let name = dep;
		let poundIdx = name.lastIndexOf('#');
		if (poundIdx >= 0) name = name.slice(0, poundIdx);
		let slashIdx = name.lastIndexOf('/');
		if (slashIdx >= 0) name = name.slice(slashIdx + 1);
		let dotIdx = name.lastIndexOf('.');
		if (dotIdx >= 0) name = name.slice(0, dotIdx);
		return name;
	}

	dependencyNames() {
		return this.dependencies.map(d => this.dependencyName(d));
	}

	// Functions

	functionNamed(name) {
		return this.functions.find(f => f.functionName === name) || null;
	}

	addFunction(f) {
		if (this.functions.includes(f)) return;
		this.functions = this.functions.filter(existing => existing.functionName !== f.functionName);
		this.functions.push(f);
		recompileNeeded();
	}

	removeFunction(f) {
		this.functions = this.functions.filter(existing => existing !== f);
		recompileNeeded();
	}

	removeSupercededFunctions(superceded) {
		// superceded is a Set of function names.
		const count = this.functions.length;
		this.functions = this.functions.filter(f => !superceded.has(f.functionName));
		if (this.functions.length !== count) recompileNeeded();
		this.blockList = this.blockList.filter(op => !superceded.has(op));
	}

	defineFunction(funcName, parameterNames, body) {
		// Define or replace a function in this module. body is a command block
		// or null; loadFunctions() builds an MB_Function the same way.
		let f = new MB_Function(funcName, [...parameterNames], body);
		this.functions = this.appendFunction(this.functions, f);
		return f;
	}

	appendFunction(functionsArray, f) {
		let idx = functionsArray.findIndex(existing => existing.functionName === f.functionName);
		if (idx >= 0) {
			console.log('Warning: Multiple definitions of', f.functionName);
			functionsArray[idx] = f;
			return functionsArray;
		}
		return [...functionsArray, f];
	}

	// Variables

	addVariable(newVar) {
		if (!this.variableNames.includes(newVar)) {
			this.variableNames.push(newVar);
		}
	}

	deleteVariable(varName) {
		this.variableNames = this.variableNames.filter(v => v !== varName);
	}

	removeAllVariables() {
		this.variableNames = [];
	}

	// Saving

	needsQuotes(s) {
		if (typeof s === 'number') return false;
		s = String(s);
		if (s === '') return true;
		if (s === 'true' || s === 'false') return true;
		if (/^\d/.test(s) || s[0] === '-') return true;
		if (!/^[a-zA-Z_]/.test(s)) return true;
		for (const ch of s) {
			if (!/[a-zA-Z0-9_]/.test(ch)) return true;
		}
		return false;
	}

	arrayToDeclaration(array, title) {
		let parts = [title];
		for (const item of array) {
			if (typeof item === 'number') {
				parts.push(String(item));
			} else {
				let s = String(item);
				if (this.needsQuotes(s)) s = "'" + s + "'";
				parts.push(s);
			}
		}
		// No space before the newline, so an editor that strips trailing
		// spaces leaves a saved file unchanged. The reader accepts either form.
		return parts.join(' ') + '\n';
	}

	codeString(owningProject, newLibName) {
		let result = [];

		let modName = (newLibName !== undefined) ? newLibName : (this.moduleName || '');
		if (this.needsQuotes(modName)) modName = "'" + modName + "'";
		result.push('module ' + modName);

		if (this.moduleCategory !== 'Library') {
			let modCat = this.moduleCategory;
			if (this.needsQuotes(modCat)) modCat = "'" + modCat + "'";
			result.push(' ' + modCat);
		}
		result.push('\n');

		let by = this.author;
		if (this.needsQuotes(by) || by.includes("'")) by = printString(by);
		result.push('author ' + by + '\n');

		result.push(this.arrayToDeclaration(this.version, 'version'));

		if (this.dependencies.length > 0) {
			result.push(this.arrayToDeclaration(this.dependencies, 'depends'));
		}

		if (this.implementedLibs.length > 0) {
			result.push(this.arrayToDeclaration(this.implementedLibs, 'implements'));
		}

		if (this.tags.length > 0) {
			result.push(this.arrayToDeclaration(this.tags, 'tags'));
		}

		for (const [key, vals] of this.choices) {
			result.push(this.arrayToDeclaration([key, ...vals], 'choices'));
		}

		result.push('description ' + printString(this.description) + '\n');

		if (this.variableNames.length > 0) {
			result.push(this.arrayToDeclaration(this.variableNames, 'variables'));
		}

		result.push('\n');

		let projectSpecs = owningProject ? owningProject.blockSpecs : new Map();
		let processed = new Set();

		for (const op of this.blockList) {
			if (op === '-') {
				result.push('  space\n');
			} else if (op === 'advanced') {
				result.push('  advanced\n');
			} else {
				let spec = projectSpecs.get(op);
				if (spec) {
					result.push('  ' + specDefinitionString(spec) + '\n');
					processed.add(op);
				}
			}
		}

		if (this.functions.length > 0) {
			let sortedFuncs = this.functions.slice()
				.sort((a, b) => a.functionName < b.functionName ? -1 : 1);

			// add specs for functions not yet in blockList
			for (const func of sortedFuncs) {
				let op = func.functionName;
				if (!processed.has(op)) {
					let spec = projectSpecs.get(op);
					if (spec) {
						result.push('  ' + specDefinitionString(spec) + '\n');
						processed.add(op);
					}
				}
			}
			result.push('\n');

			for (const func of sortedFuncs) {
				result.push(func.codeString() + '\n');
			}
		}

		if (newLibName === undefined) {
			result.push(this.scriptString());
		}

		return result.join('');
	}

	scriptString() {
		if (this.scripts.length === 0) return '';

		let sorted = this.scripts.slice().sort((e1, e2) => {
			if (e1[1] === e2[1]) return e1[0] < e2[0] ? -1 : 1;
			return e1[1] < e2[1] ? -1 : 1;
		});

		let result = [];
		for (const entry of sorted) {
			let x = Math.round(entry[0]);
			let y = Math.round(entry[1]);
			let block = entry[2];
			result.push('script ' + x + ' ' + y + ' ');
			// A reporter script is written '( ... )', a command list '{ ... }',
			// as GP's scriptString does (MicroBlocksProject.gp:938).
			if (block instanceof ReporterBlockMorph) {
				// codeString() already parenthesises a reporter, so do not add
				// a second pair here as GP's scriptString has to.
				// A variable is the exception: codeString() writes it bare.
				let text = (block.selector == 'v') ?
					('(v ' + quoteIfNeeded(block.blockSpec) + ')') : block.codeString();
				result.push(text + '\n');
			} else {
				result.push('{\n');
				// At its own column, as GP's prettyPrintList writes a script body.
				if (block) result.push(block.codeString(0));
				result.push('}\n');
			}
			result.push('\n');
		}
		return result.join('');
	}

	// Loading

	loadFromCmds(cmdList, owningProject) {
		this.loadModuleNameAndCategory(cmdList);
		this.loadVersion(cmdList);
		this.loadAuthor(cmdList);
		this.loadDependencies(cmdList);
		this.loadImplements(cmdList);
		this.loadTags(cmdList);
		this.loadDescription(cmdList);
		this.loadChoices(cmdList);
		this.loadVariables(cmdList);
		this.loadBlockList(cmdList);
		this.loadSpecs(cmdList, owningProject);
		this.loadFunctions(cmdList);
		this.loadScripts(cmdList);
		return this;
	}

	stringArgs(cmd) {
		return cmd.slice(1).map(stringArg);
	}

	loadModuleNameAndCategory(cmdList) {
		if (cmdList.length === 0) return;
		let cmd = cmdList[0];
		if (!Array.isArray(cmd) || cmd[0] !== 'module') return;
		this.moduleName = stringArg(cmd[1]);
		if (cmd.length > 2) {
			let cat = stringArg(cmd[2]);
			if (typeof cat === 'string' && cat.startsWith('cat;')) cat = cat.slice(4);
			this.moduleCategory = cat;
		}
	}

	loadVersion(cmdList) {
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd) || cmd[0] !== 'version') continue;
			this.version = [cmd[1], cmd[2]];
		}
	}

	loadAuthor(cmdList) {
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd) || cmd[0] !== 'author') continue;
			this.author = stringArg(cmd[1]);
		}
	}

	loadDependencies(cmdList) {
		let deps = [];
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd) || cmd[0] !== 'depends') continue;
			for (let i = 1; i < cmd.length; i++) {
				deps.push(String(stringArg(cmd[i])));
			}
		}
		this.dependencies = deps;
	}

	loadImplements(cmdList) {
		let libNames = [];
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd) || cmd[0] !== 'implements') continue;
			for (let i = 1; i < cmd.length; i++) {
				libNames.push(String(stringArg(cmd[i])));
			}
		}
		this.implementedLibs = libNames;
	}

	loadTags(cmdList) {
		let tags = [];
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd) || cmd[0] !== 'tags') continue;
			for (let i = 1; i < cmd.length; i++) {
				tags.push(String(stringArg(cmd[i])).toLowerCase());
			}
		}
		this.tags = tags;
	}

	loadDescription(cmdList) {
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd) || cmd[0] !== 'description') continue;
			this.description = String(stringArg(cmd[1]));
		}
	}

	loadChoices(cmdList) {
		this.choices = new Map();
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd) || cmd[0] !== 'choices') continue;
			if (cmd.length < 2) continue; // a name with no items is an empty menu
			let args = cmd.slice(1);
			for (let i = 0; i < args.length; i++) {
				args[i] = String(stringArg(args[i]));
			}
			this.choices.set(args[0], args.slice(1));
		}
	}

	loadVariables(cmdList) {
		let varNames = [];
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd)) continue;
			if (cmd[0] !== 'variables' && cmd[0] !== 'sharedVariables') continue;
			for (let i = 1; i < cmd.length; i++) {
				varNames.push(String(stringArg(cmd[i])));
			}
		}
		this.variableNames = varNames;
	}

	loadBlockList(cmdList) {
		this.blockList = [];
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd)) continue;
			if (cmd[0] === 'space') {
				this.blockList.push('-');
			} else if (cmd[0] === 'advanced') {
				this.blockList.push('advanced');
			} else if (cmd[0] === 'spec') {
				this.blockList.push(stringArg(cmd[2]));
			}
		}
	}

	loadSpecs(cmdList, owningProject) {
		this.blockSpecs = parsedSpecs(cmdList);
		if (owningProject) {
			for (const [k, spec] of this.blockSpecs) {
				owningProject.blockSpecs.set(k, spec);
			}
		}
	}

	loadFunctions(cmdList) {
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd) || cmd[0] !== 'to') continue;
			let funcName = stringArg(cmd[1]);
			// last arg is command list if it's an array of arrays (or empty array)
			let lastArg = cmd[cmd.length - 1];
			let hasCmdList = Array.isArray(lastArg) &&
				(lastArg.length === 0 || Array.isArray(lastArg[0]));
			let argEnd = hasCmdList ? cmd.length - 1 : cmd.length;
			let argNames = [];
			for (let i = 2; i < argEnd; i++) {
				argNames.push(String(stringArg(cmd[i])));
			}
			let cmdListMorph = null;
			if (hasCmdList && lastArg.length > 0) {
				cmdListMorph = MB_Parser.blockFor(lastArg);
			}
			let f = new MB_Function(funcName, argNames, cmdListMorph);
			this.functions = this.appendFunction(this.functions, f);
		}
		recompileNeeded();
	}

	loadScripts(cmdList) {
		this.scripts = [];
		for (const cmd of cmdList) {
			if (!Array.isArray(cmd) || cmd[0] !== 'script') continue;
			let x = cmd[1], y = cmd[2];
			let bodyArg = cmd[3];
			let block = null;
			if (Array.isArray(bodyArg) && bodyArg.length > 0) {
				// A single command here came from '( ... )', which is this file
				// format's way of saying the script is an expression.
				block = MB_Parser.blockFor(bodyArg, true);
			}
			this.scripts.push([x, y, block]);
		}
		this.assignScriptIds();
	}

	// Fix block categories after library load/change

	updateCategories() {
		for (const f of this.functions) {
			if (!f.cmdList) continue;
			f.cmdList.forAllBlocks( b => {
				b.setCategory(MB_Specs.categoryForSelector(b.selector));
			});
		}
		for (const entry of this.scripts) {
			let block = entry[2];
			if (!block) continue;
			block.forAllBlocks( b => {
				b.setCategory(MB_Specs.categoryForSelector(b.selector));
			});
		}
	}

	// Primitive updates

	updatePrimitives() {
		for (const f of this.functions) {
			if (!f.cmdList) continue;
			f.cmdList.forAllBlocks( b => {
				let newPrim = this.newPrimFor(b.selector);
				if (newPrim) b.selector = newPrim;
			});
		}
		for (const entry of this.scripts) {
			let block = entry[2];
			if (!block) continue;
			block.forAllBlocks( b => {
				let newPrim = this.newPrimFor(b.selector);
				if (newPrim) b.selector = newPrim;
			});
		}
	}

	newPrimFor(oldPrim) {
		const primMap = {
			'mbDisplay': '[display:mbDisplay]',
			'mbDisplayOff': '[display:mbDisplayOff]',
			'mbPlot': '[display:mbPlot]',
			'mbUnplot': '[display:mbUnplot]',
			'mbDrawShape': '[display:mbDrawShape]',
			'mbShapeForLetter': '[display:mbShapeForLetter]',
			'neoPixelSetPin': '[display:neoPixelSetPin]',
			'neoPixelSend': '[display:neoPixelSend]',
			'mbTiltX': '[sensors:tiltX]',
			'mbTiltY': '[sensors:tiltY]',
			'mbTiltZ': '[sensors:tiltZ]',
			'mbTemp': '[sensors:temperature]',
			'newArray': 'newList',
			'fillArray': 'fillList',
			'sendBroadcastSimple': 'sendBroadcast',
			'split': '[data:split]',
			'printIt': 'graphIt',
		};
		return primMap[oldPrim] || null;
	}

	async getNewerVersion() {
		// Return the commands of the shipped library with this module's name if its
		// version is newer, or null.
		if (this.moduleName === 'main') return null;
		let cmds = await this.embeddedLibraryCmds(this.moduleName);
		if (!cmds) return null;
		let candidate = new MB_Module();
		candidate.loadVersion(cmds);
		let v1 = this.version, v2 = candidate.version;
		if ((v2[0] > v1[0]) || ((v1[0] === v2[0]) && (v2[1] > v1[1]))) return cmds;
		return null;
	}

	async embeddedLibraryCmds(libName) {
		// Return the commands of the shipped library in a file named libName.ubl, in any folder, or null.
		let libFileName = libName + '.ubl';
		for (const filePath of MB_Files.allFilesIn('Libraries')) {
			if (filePath.slice(filePath.lastIndexOf('/') + 1) !== libFileName) continue;
			let data = await MB_Files.readFile(filePath);
			return (data === undefined) ? null : MB_Parser.parse(data);
		}
		return null;
	}

	updatingLibrary(newerModule, owningProject) {
		// Called when updating this module to a newer version.
		// Retain obsolete specs with 'obsolete' prepended to their labels.
		let newSpecs = newerModule.blockSpecs;
		let projectSpecs = owningProject ? owningProject.blockSpecs : new Map();
		for (const [op, oldSpec] of this.blockSpecs) {
			if (newSpecs.has(op)) {
				projectSpecs.set(op, newSpecs.get(op));
			} else {
				let obsoletedSpec = Object.assign({}, oldSpec, {
					specString: 'obsolete ' + oldSpec.specString,
				});
				projectSpecs.set(op, obsoletedSpec);
				newerModule.blockList.push(op);
			}
		}
	}

	// Equality

	equal(otherMod) {
		if (this.moduleName !== otherMod.moduleName) return false;
		if (this.variableNames.join(',') !== otherMod.variableNames.join(',')) return false;
		if (this.functions.length !== otherMod.functions.length) return false;
		if (this.scripts.length !== otherMod.scripts.length) return false;

		for (let i = 0; i < this.functions.length; i++) {
			if (!this.functionsEqual(this.functions[i], otherMod.functions[i])) {
				console.log('function mismatch:', this.functions[i].functionName);
				return false;
			}
		}

		let scriptSortFn = (e1, e2) =>
			e1[1] !== e2[1] ? e1[1] - e2[1] : e1[0] - e2[0];
		let s1 = this.scripts.slice().sort(scriptSortFn);
		let s2 = otherMod.scripts.slice().sort(scriptSortFn);
		for (let i = 0; i < s1.length; i++) {
			let e1 = s1[i], e2 = s2[i];
			let code1 = e1[2] ? e1[2].codeString(0) : '';
			let code2 = e2[2] ? e2[2].codeString(0) : '';
			if (e1[0] !== e2[0] || e1[1] !== e2[1] || code1 !== code2) {
				console.log('script mismatch', e1, e2);
				return false;
			}
		}
		return true;
	}

	functionsEqual(f1, f2) {
		if (f1.functionName !== f2.functionName) return false;
		if (f1.argNames.join(',') !== f2.argNames.join(',')) return false;
		let c1 = f1.cmdList ? f1.cmdList.codeString(1) : '';
		let c2 = f2.cmdList ? f2.cmdList.codeString(1) : '';
		return c1 === c2;
	}

	// Translation support (stubs)

	setTranslations(translationsDict) { this.translationSources = translationsDict; }
	getTranslationSources(langCode) { return this.translationSources.get(langCode); }
	hasTranslationFor(langCode) { return this.translationSources.has(langCode); }
}

// MB_LibraryEditor - the edits to one library's properties, kept apart from
// the library until save(). The library dialog shows and changes these.

class MB_LibraryEditor {
	constructor(lib) {
		this.library = lib;
		this.description = lib.description;
		this.dependencies = Array.from(lib.dependencies);
		this.category = lib.moduleCategory;
		this.versionText = 'v' + lib.version[0] + '.' + lib.version[1];
		this.authorText = MB_LibraryEditor.byLabel() + ' ' + lib.author;
	}

	static byLabel() {
		// 'by', as in "by Jane Doe"; the key carries a context prefix.

		const key = 'libdata;by';
		const s = localized(key);
		return (s === key) ? 'by' : s;
	}

	setDescription(s) { this.description = s; }
	setCategory(cat) { this.category = cat; }
	setVersionText(s) { this.versionText = s; }
	setAuthorText(s) { this.authorText = s; }

	shownName(dep) {
		// A dependency as the dialog shows it: no folder, extension or version, and no
		// leading underscore, which marks an implementation library.

		const name = this.library.dependencyName(dep);
		return name.startsWith('_') ? name.slice(1) : name;
	}

	dependencyNames() { return this.dependencies.map((dep) => this.shownName(dep)); }

	addDependency(pathOrName) {
		// Add a library name, path or URL as typed, unless one of that name is there.

		if (this.dependencyNames().includes(this.shownName(pathOrName))) return false;
		this.dependencies.push(pathOrName);
		return true;
	}

	removeDependency(name) {
		const i = this.dependencyNames().indexOf(name);
		if (i < 0) return false;
		this.dependencies.splice(i, 1);
		return true;
	}

	version() {
		// [major, minor] from the digits and dots of the version text; a missing part is 0.

		const parts = this.versionText.replace(/[^0-9.]/g, '').split('.');
		return [parseInt(parts[0]) || 0, parseInt(parts[1]) || 0];
	}

	author() {
		const s = this.authorText.trim(), by = MB_LibraryEditor.byLabel() + ' ';
		return (s.startsWith(by) ? s.slice(by.length) : s).trim();
	}

	save() {
		const lib = this.library;
		lib.setDescription(this.description);
		lib.setDependencies(this.dependencies);
		lib.setCategory(this.category);
		lib.setVersion(this.version());
		lib.setAuthor(this.author());
	}
}

// MB_ScriptExchange - export and import scripts between projects.
// Ported from MicroBlocksExchange.gp.
//
// GP passes Commands around; MB_Parser.parse() returns nested arrays and the
// scripts pane holds morphs, so the two sides of a script are read differently
// here: a morph by selector/argList on export, an array by [0] and slice(1) on
// import. See misc/tests/js/regression/script-exchange.test.mjs.

/* global varMustBeQuoted, fixEmbeddedQuotes, quoteIfNeeded */

class MB_ScriptExchange {
	constructor(mbProject) {
		this.mbProject = mbProject;
		this.functionsUsed = []; // sorted array of function names; populated by analyzeCalls
		this.libsUsed = [];      // sorted array of library names; populated by analyzeCalls
	}

	// --- Export ---

	exportScripts(scripter, blockList) {
		// Return a string representation of the given scripts (a list of BlockMorphs).
		this.mbProject = scripter.project();
		const result = [];

		this.analyzeCalls(blockList);
		result.push(this.libraryDependencies());
		result.push('\n');
		result.push(...this.functionDefinitions());

		const scale = scripter.blockScale(); // pane pixels per script-file unit
		const pane = scripter.scriptEditor();
		const origin = pane ? pane.topLeft() : new Point(0, 0);
		for (const block of blockList) {
			if (!(block instanceof BlockMorph)) continue;
			const x = Math.round((block.left() - origin.x) / scale);
			const y = Math.round((block.top() - origin.y) / scale);
			if (block.selector === 'to') {
				// A function-definition hat is saved as a stub 'to' with an empty
				// body; functionDefinitions() saves the definition itself.
				result.push('script ' + x + ' ' + y + ' {\n' +
					this.stubDefinitionText(block) + '}\n\n');
			} else {
				result.push(this.scriptText(block, x, y));
			}
		}
		return result.join('');
	}

	libraryDependencies() {
		// Return a 'depends' line listing library dependencies, or '' if none.
		if (this.libsUsed.length === 0) return '';
		return 'depends' + this.libsUsed.map(lib => " '" + lib + "'").join('') + '\n';
	}

	functionDefinitions() {
		// Return a list of strings containing the specs and definitions of all used functions.
		const result = [];
		for (const funcName of this.functionsUsed) {
			const spec = this.mbProject.blockSpecs.get(funcName);
			if (spec != null) result.push(specDefinitionString(spec) + '\n');
			const func = this.mbProject.functionNamed(funcName);
			if (func != null) result.push(func.codeString() + '\n');
		}
		return result;
	}

	stubDefinitionText(block) {
		// GP builds a 'to' Command with a nil body and prints it. The port has no
		// Command to build, and its 'to' block prints its name as 'v' and drops
		// its parameters, so the stub is written from the function itself.
		const funcName = block.argList()[0];
		const func = this.mbProject.functionNamed(funcName);
		const params = func ? func.argNames : [];
		return 'to ' + quoteIfNeeded(String(funcName)) +
			params.map(p => ' ' + quoteIfNeeded(String(p))).join('') + ' {}\n';
	}

	scriptText(cmdOrReporter, x, y, useSemicolons = false) {
		if (x == null) x = 10;
		if (y == null) y = 10;
		const nl = useSemicolons ? '' : '\n';
		const parts = ['script ' + x + ' ' + y + ' '];
		if (cmdOrReporter instanceof ReporterBlockMorph) {
			if (cmdOrReporter.selector === 'v') {
				// The name of a variable reporter is its blockSpec; argList() is empty.
				let varName = cmdOrReporter.blockSpec;
				if (varMustBeQuoted(varName)) varName = "'" + fixEmbeddedQuotes(varName) + "'";
				parts.push('(v ' + varName + ')');
			} else {
				// codeString() already parenthesises a reporter; GP's prettyPrint does not.
				parts.push(cmdOrReporter.codeString());
			}
			parts.push(nl);
		} else {
			parts.push('{' + nl);
			parts.push(cmdOrReporter.codeString());
			parts.push('}' + nl);
		}
		parts.push(nl);
		return parts.join('');
	}

	// --- Call analysis ---

	analyzeCalls(blockList) {
		// Collect all user-defined functions and libraries used by the given blocks.
		const functionsUsedSet = new Set();
		const libsUsedSet = new Set();

		for (const block of blockList) {
			if (block instanceof BlockMorph) {
				this.analyzeCallsInScript(block, functionsUsedSet, libsUsedSet);
			}
		}

		this.functionsUsed = [...functionsUsedSet].sort();
		this.libsUsed = [...libsUsedSet].sort();
	}

	analyzeCallsInScript(cmdOrReporter, functionsUsedSet, libsUsedSet) {
		// Recursively collect all function calls and library references.
		const main = this.mbProject.main;
		const todo = [cmdOrReporter];
		while (todo.length > 0) {
			todo.shift().forAllBlocks( b => {
				const op = b.selector;
				if (this.isFunctionCall(op)) {
					if (this.libraryDefines(main, op)) {
						if (!functionsUsedSet.has(op)) {
							functionsUsedSet.add(op);
							const func = main.functionNamed(op);
							if (func != null && func.cmdList != null) {
								todo.push(func.cmdList);
							}
						}
					} else {
						for (const lib of this.mbProject.libraries.values()) {
							if (this.libraryDefines(lib, op)) {
								libsUsedSet.add(lib.moduleName);
							}
						}
					}
				} else if (op === 'to') {
					functionsUsedSet.add(b.argList()[0]);
				}
			});
		}
	}

	isFunctionCall(funcName) {
		return (
			this.mbProject.functionNamed(funcName) != null ||
			(funcName.startsWith('[') && funcName.endsWith(']'))
		);
	}

	libraryDefines(lib, funcName) {
		if (lib.functionNamed(funcName) != null) return true;
		if (lib.blockSpecs && lib.blockSpecs.has(funcName)) return true;
		return false;
	}

	// --- Import ---

	async importScripts(scripter, scriptString, dstX, dstY) {
		this.mbProject = scripter.project();
		const scriptCmds = MB_Parser.parse(scriptString);
		if (scriptCmds == null) return;

		// Add block specs
		this.mbProject.loadSpecs(scriptCmds);

		// Add libraries and function definitions
		for (const entry of scriptCmds) {
			if (!Array.isArray(entry)) continue;
			const op = entry[0];
			const args = entry.slice(1);
			if (op === 'depends') {
				// One at a time: installing a library reads a file, and two reads in
				// flight together both see a project without the library they are
				// each about to add.
				for (const libName of args) {
					await scripter.installLibraryNamed(stringArg(libName));
				}
			} else if (op === 'to') {
				const funcName = stringArg(args[0]);
				const parameterNames = args.slice(1, args.length - 1).map(a => String(stringArg(a)));
				const body = blockForBody(args[args.length - 1]);
				this.addGlobalsFor(body, parameterNames);
				this.mbProject.main.defineFunction(funcName, parameterNames, body);
			}
		}

		// Find the origin of scripts to be pasted (top-left corner of the script group)
		let scriptsX = 10000;
		let scriptsY = 10000;
		for (const entry of scriptCmds) {
			if (!Array.isArray(entry)) continue;
			const args = entry.slice(1);
			if (entry[0] === 'script' && args.length === 3) {
				scriptsX = Math.min(scriptsX, args[0]);
				scriptsY = Math.min(scriptsY, args[1]);
			}
		}

		// Add scripts to the scripts pane
		const scriptsPane = scripter.scriptEditor();
		for (const entry of scriptCmds) {
			if (!Array.isArray(entry)) continue;
			let args = entry.slice(1);
			if (args.length === 4 && args[0] == null) {
				// Fix old Wiki scripts saved as "script nil x y { ...code... }"
				args = args.slice(1);
				args[0] = scriptsX;
				args[1] = scriptsY;
				console.log('fixed args:', args);
			}
			if (entry[0] === 'script' && args.length === 3) {
				let block = blockForBody(args[2], true);
				if (block == null) continue;
				this.addGlobalsFor(block);
				if (block.selector === 'to') {
					// A function's script is its definition hat, as a loaded project shows it.
					const nameSlot = block.inputs()[0];
					const func = nameSlot && this.mbProject.functionNamed(nameSlot.evaluate());
					if (func) block = scriptForFunction(func, null, this.mbProject);
				}
				block.fixBlockColor();
				const scale = scripter.blockScale(); // pane pixels per script-file unit
				const blockX = Math.round(dstX + scale * (args[0] - scriptsX));
				const blockY = Math.round(dstY + scale * (args[1] - scriptsY));
				block.setPosition(new Point(blockX, blockY));
				scriptsPane.add(block);
			}
		}
	}

	// --- Links ---

	static urlEncode(s) {
		// Percent-encode every UTF-8 byte except A-Z a-z 0-9 - _ . ~, in uppercase hex.
		return encodeURIComponent(s).replace(/[!'()*]/g,
			(c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
	}

	static urlDecode(s) {
		// Unlike decodeURIComponent, a malformed escape is kept as it is and + stays +.
		const bytes = [];
		const encoder = new TextEncoder();
		for (let i = 0; i < s.length; i++) {
			if (s[i] === '%' && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
				bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
				i += 2;
			} else {
				const cp = s.codePointAt(i);
				if (cp > 0xFFFF) i++;
				bytes.push(...encoder.encode(String.fromCodePoint(cp)));
			}
		}
		return new TextDecoder().decode(new Uint8Array(bytes));
	}

	static urlParameter(url, name) {
		// The raw value of name in the query or the fragment, or null. As in GP the
		// value runs to the next & or the end, so a project link keeps its own query.
		const m = url.match(new RegExp('[?#&]' + name + '=([^&]*)'));
		return m ? m[1] : null;
	}

	static fromURL(url) {
		// What a link carries. Scripts win over a project; a project link is left for the caller to fetch.
		const scripts = MB_ScriptExchange.urlParameter(url, 'scripts');
		if (scripts != null) return { kind: 'scripts', text: MB_ScriptExchange.urlDecode(scripts) };
		const proj = MB_ScriptExchange.urlParameter(url, 'project');
		if (proj == null) return null;
		if (proj.startsWith('http')) {
			// Named as GP's importFromURL names it: after the last / to before the last dot, or ''.
			const slash = proj.lastIndexOf('/');
			const dot = proj.lastIndexOf('.');
			const name = (dot > slash) ? proj.slice(slash + 1, dot) : '';
			return { kind: 'projectLink', url: proj, name };
		}
		const text = MB_ScriptExchange.urlDecode(proj);
		return { kind: 'project', text, name: MB_ScriptExchange.extractProjectName(text) };
	}

	static isCompleteProject(text) {
		// A project text cut short still parses, so being readable proves nothing.
		// What a whole one always does is end on a finished line and describe
		// something: a script, a function, a block or a variable.
		if (!text.endsWith('\n')) return false;
		try {
			const project = new MB_Project().loadFromString(text);
			return (project.main.scripts.length > 0) || (project.main.functions.length > 0)
				|| (project.blockSpecs.size > 0) || (project.main.variableNames.length > 0);
		} catch (error) {
			return false;
		}
	}

	static extractProjectName(projectString) {
		for (const line of projectString.split('\n')) {
			if (!line.startsWith('projectName')) continue;
			// A line cut short parses to something with no name in it.
			const cmd = (MB_Parser.parse(line) || [])[0];
			return (cmd && (cmd.length > 1)) ? String(stringArg(cmd[1])) : '';
		}
		return '';
	}

	addGlobalsFor(script, parameterNames) {
		// Add any new global variables referenced in script that aren't already declared.
		if (script == null) return;
		const globalVars = this.mbProject.allVariableNames();
		const varRefs = [];
		const localVars = parameterNames ? [...parameterNames] : [];
		script.forAllBlocks( b => {
			const op = b.selector;
			if (op === 'v') { varRefs.push(b.blockSpec); return; } // name is the spec
			const args = b.argList();
			if (args.length === 0) return;
			const varName = args[0];
			if (['=', '+='].includes(op)) varRefs.push(varName);
			if (['local', 'for'].includes(op)) localVars.push(varName);
		});
		for (const v of varRefs) {
			if (!globalVars.includes(v) && !localVars.includes(v)) {
				this.mbProject.main.addVariable(v);
			}
		}
	}
}

// MB_ScriptPicture - the script text a PNG file carries, in a tEXt chunk keyed
// 'script' holding UTF-8, which is what the MicroBlocks wiki's pictures use.

class MB_ScriptPicture {
	static addScriptText(pngBytes, text) {
		// Return a copy of pngBytes with a script chunk before its first IDAT chunk.
		const data = [...MB_ScriptPicture.latin1('script'), 0, ...new TextEncoder().encode(text)];
		const chunk = MB_ScriptPicture.chunkBytes('tEXt', data);
		let i = 8;
		while (i + 12 <= pngBytes.length) {
			const type = MB_ScriptPicture.chunkType(pngBytes, i);
			if (type === 'IDAT' || type === 'IEND') break;
			i += 12 + MB_ScriptPicture.uint32(pngBytes, i);
		}
		const result = new Uint8Array(pngBytes.length + chunk.length);
		result.set(pngBytes.subarray(0, i));
		result.set(chunk, i);
		result.set(pngBytes.subarray(i), i + chunk.length);
		return result;
	}

	static getScriptText(pngBytes) {
		// Return the script text in pngBytes, or null. Only a tEXt chunk with a valid
		// CRC counts, and a later script chunk replaces an earlier one.
		const signature = [137, 80, 78, 71, 13, 10, 26, 10];
		if (signature.some((b, i) => pngBytes[i] !== b)) return null;
		let result = null;
		let i = 8;
		while (i + 12 <= pngBytes.length) {
			const length = MB_ScriptPicture.uint32(pngBytes, i);
			const end = i + 8 + length;
			if (end + 4 > pngBytes.length) break;
			const typeAndData = pngBytes.subarray(i + 4, end);
			const crcOK = MB_ScriptPicture.crc32(typeAndData) === MB_ScriptPicture.uint32(pngBytes, end);
			if (crcOK && (MB_ScriptPicture.chunkType(pngBytes, i) === 'tEXt')) {
				const data = pngBytes.subarray(i + 8, end);
				const nul = data.indexOf(0);
				// The key must be exactly 'script', six bytes, so a longer one is never spread.
				if ((nul === 6) && (String.fromCharCode(...data.subarray(0, nul)) === 'script')) {
					let value = data.subarray(nul + 1);
					if (value.indexOf(0) >= 0) value = value.subarray(0, value.indexOf(0));
					result = new TextDecoder().decode(value);
				}
			}
			i = end + 4;
		}
		return result;
	}

	static chunkBytes(type, data) {
		const result = new Uint8Array(12 + data.length);
		const view = new DataView(result.buffer);
		view.setUint32(0, data.length);
		result.set(MB_ScriptPicture.latin1(type), 4);
		result.set(data, 8);
		view.setUint32(8 + data.length, MB_ScriptPicture.crc32(result.subarray(4, 8 + data.length)));
		return result;
	}

	static chunkType(bytes, i) { return String.fromCharCode(...bytes.subarray(i + 4, i + 8)); }

	static uint32(bytes, i) {
		return ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
	}

	static latin1(s) { return Array.from(s, (c) => c.charCodeAt(0)); }

	static crc32(bytes) {
		if (!MB_ScriptPicture.crcTable) {
			MB_ScriptPicture.crcTable = new Uint32Array(256);
			for (let n = 0; n < 256; n++) {
				let c = n;
				for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
				MB_ScriptPicture.crcTable[n] = c >>> 0;
			}
		}
		let crc = 0xFFFFFFFF;
		for (const b of bytes) crc = MB_ScriptPicture.crcTable[(crc ^ b) & 0xFF] ^ (crc >>> 8);
		return (crc ^ 0xFFFFFFFF) >>> 0;
	}
}
